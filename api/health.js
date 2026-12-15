// Connection check: says which services work. Never returns key values.
import { db, init, SB_URL, SB_ANON, getDoc } from "../lib/server.js";
import { shopify } from "../lib/shopify.js";
import { AUTOPILOT } from "../lib/autopilot.js";
import { findOrders } from "../lib/ella.js";
import { refundsCsv } from "./service.js";

const NEED_SCOPES = ["read_orders", "read_fulfillments", "read_customers", "write_orders", "write_draft_orders", "write_gift_cards"];
const run = async fn => { try { return await Promise.race([fn(), new Promise((_, no) => setTimeout(() => no(new Error("timed out after 8s")), 8000))]); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 160) }; } };

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  const [supabase, shop, richpanel, returns] = await Promise.all([
    run(async () => { if (!SB_URL() || !SB_ANON()) return { ok: false, error: "Supabase URL or key missing" }; await db()`select 1`; return { ok: true }; }),
    run(async () => {
      const j = await shopify(`{ shop { name } currentAppInstallation { accessScopes { handle } } }`);
      if (j.errors) return { ok: false, error: JSON.stringify(j.errors).slice(0, 160) };
      const have = (j.data.currentAppInstallation?.accessScopes || []).map(s => s.handle);
      // write_* includes the matching read_*
      const missing = NEED_SCOPES.filter(s => !have.includes(s) && !have.includes(s.replace(/^read_/, "write_")));
      return { ok: true, store: j.data.shop.name, missing };
    }),
    run(async () => {
      if (!process.env.RICHPANEL_API_KEY) return { ok: false, error: "RICHPANEL_API_KEY missing" };
      const r = await fetch("https://api.richpanel.com/v1/teams", { headers: { "x-richpanel-key": process.env.RICHPANEL_API_KEY } });
      if (r.ok) return { ok: true };
      // Why it failed, without showing the key: Richpanel's own message, the key's length, stray spaces/line breaks.
      const k = process.env.RICHPANEL_API_KEY, said = (await r.text()).slice(0, 200);
      const trimmed = k.trim() !== k ? (await fetch("https://api.richpanel.com/v1/teams", { headers: { "x-richpanel-key": k.trim() } })).status : null;
      return { ok: false, error: `Richpanel said ${r.status}`, said, keyLength: k.length, extraSpaces: k.trim() !== k, statusIfTrimmed: trimmed };
    }),
    run(async () => {
      if (!process.env.RICHPANEL_RETURNS_API_KEY) return { ok: false, error: "RICHPANEL_RETURNS_API_KEY missing" };
      const r = await fetch("https://returns-api.richpanel.com/graphql", { method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.RICHPANEL_RETURNS_API_KEY },
        body: JSON.stringify({ query: "query { getReturnsStatusCounts { OPEN MANUAL_REVIEW } }" }) });
      const j = await r.json().catch(() => ({}));
      const c = j.data?.getReturnsStatusCounts;
      return c ? { ok: true, open: c.OPEN, manualReview: c.MANUAL_REVIEW } : { ok: false, error: `Returns said ${r.status}: ${JSON.stringify(j.errors || j).slice(0, 120)}` };
    })
  ]);
  const inbox = await run(async () => { const [r] = await db()`select count(*)::int as n, max((data->>'lastAt')::bigint) as last from hub.docs where coll = 'svc_inbox' and not deleted`;
    const meta = await db()`select data from hub.docs where coll = 'svc_meta' and id = 'inbound'`;
    return { ok: true, received: meta[0]?.data || null, kept: r.n, lastAt: r.last ? new Date(Number(r.last)).toISOString() : null }; });
  const scan = await run(async () => { const rows = await db()`select id, data from hub.docs where coll = 'svc_fix' and not deleted`;
    const by = Object.fromEntries(rows.map(r => [r.id, r.data]));
    return { ok: true, scan: by.scan || null, latest: by.latest ? { at: by.latest.at, problems: by.latest.problems?.length, notShipped: by.latest.notShipped?.count, waiting: (() => { const w = by.latest.waiting; if (!w) return null; const c = {}; let hold = 0;
      for (const x of w) { (x.w || []).forEach(k => c[k] = (c[k] || 0) + 1); if ((x.w || []).includes("hold")) hold++; } return { total: w.length, hold, why: c, oldest: w[0]?.t || null }; })() } : null }; });
  const returns_lane = await run(async () => { const rows = await db()`select data->>'status' as st, count(*)::int as n, max((data->>'receivedAt')::bigint) as last from hub.docs where coll = 'svc_returns' and not deleted group by 1`;
    const [nt] = await db()`select count(*) filter (where data->>'notedAt' is not null and data->>'noteError' is null)::int as noted, count(*) filter (where data->>'noteError' is not null)::int as failed, max(data->>'noteError') as err,
      count(*) filter (where data->>'number' is not null)::int as withNumber from hub.docs where coll = 'svc_returns' and not deleted`;
    // Sent per day (New York time), split: replies to customer emails vs after-return follow-ups, and who sent.
    const perDay = await db()`select to_char(to_timestamp((data->>'sentAt')::bigint / 1000) at time zone 'America/New_York', 'YYYY-MM-DD') as d,
      case when id like 'qc-%' then 'followup' else 'reply' end as k, coalesce(data->>'sentBy', '?') as by, count(*)::int as n
      from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'sent' and data->>'sentAt' is not null group by 1,2,3 order by 1`;
    // Why today's drafts didn't go out (counts only).
    const why = await db()`select case when id like 'qc-%' then 'after-return follow-up (switched off)'
        when data->>'handedAt' is not null then 'held → Michelle: ' || coalesce(data->'flags'->>0, 'vip') || coalesce(' / ' || nullif(data->>'problem', 'none'), '') || case when data->>'exchange' is not null and data->>'exchange' <> 'null' then ' / exchange' else '' end
        when data->>'sarahAt' is not null then 'someone else answered: ' || coalesce(data->>'answeredBy', data->>'autoSkipped', '?')
        when jsonb_array_length(coalesce(data->'flags', '[]'::jsonb)) > 0 then 'flagged, not handed: ' || (data->'flags'->>0)
        when data->>'intent' not in ('return', 'exchange') then 'intent: ' || coalesce(data->>'intent', '?')
        when data->>'vip' = 'true' then 'vip'
        when data->>'exchange' is not null and data->>'exchange' <> 'null' then 'exchange ready (exchanges paused)'
        else 'clean draft (should send)' end as reason, count(*)::int as n
      from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' in ('draft', 'drafting', 'error')
      and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 36 * 3600e3} group by 1 order by 2 desc`;
    // The ones that should have gone out (clean drafts, errors, stuck drafting): numbers + status + why, no customer text.
    const stuck = await db()`select substr(id, 2) as no, data->>'status' as st, data->>'channel' as ch, left(coalesce(data->>'error', data->>'sendError', data->>'autoError', ''), 140) as err, data->>'ticketId' is not null as has_tid, data->>'exchangeTriedAt' as ex_tried, jsonb_array_length(coalesce(data->'flags', '[]'::jsonb)) as nflags, coalesce(data->>'draft', '') like '%{{LABEL_LINK}}%' as label_tag, round((${Date.now()} - coalesce((data->>'lastAt')::bigint, 0)) / 60000.0)::int as last_min, data->>'chases' as chases,
        round((${Date.now()} - coalesce((data->>'receivedAt')::bigint, 0)) / 60000.0)::int as age_min, data->>'sendAt' as send_at, data->>'releasedAt' as rel, data->>'redo5' as redo5, data->>'caughtBy' as by, data->>'intent' as intent, (data->>'exchange' is not null and data->>'exchange' <> 'null') as exch, data->>'draft' is not null as has_draft, data->>'problem' as problem,
        data->>'claimTries' as claims, coalesce(data->>'swapLockHits', data->>'exchLockHits') as lock_hits, round((${Date.now()} - coalesce((data->>'retry2At')::bigint, 0)) / 60000.0)::int as retry2_min, data->>'loadFails' as load_fails, round((coalesce((data->>'retryNotBefore')::bigint, 0) - ${Date.now()}) / 60000.0)::int as wait_min
      from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' in ('draft', 'drafting', 'error')
      and data->>'handedAt' is null and data->>'sarahAt' is null and jsonb_array_length(coalesce(data->'flags', '[]'::jsonb)) = 0
      and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 36 * 3600e3} order by 1 desc limit 60`;
    // Error rows the minute job would pick for a rewrite right now (same filter as api/cron.js), oldest-first view.
    const errQueue = await db()`select substr(id, 2) as no, left(coalesce(data->>'error', ''), 50) as err, round((${Date.now()} - coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0)) / 3600000.0)::int as age_h
      from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'error' and data->>'retry2At' is null
      and coalesce((data->>'retryNotBefore')::bigint, 0) < ${Date.now()} and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) >= ${Date.now() - 15 * 864e5} limit 40`.catch(() => []);
    // Exchanges Ella set up in the portal (items and result only).
    const exchanges = await db()`select substr(id, 2) as no, data->>'status' as st, data->'exchangeMade'->'items' as items, data->'exchangeMade'->>'name' as ret,
        data->>'exchangeError' as err, data->>'exchangeTriedAt' as tried, data->'exchange'->>'order' as ord, data->'exchange'->'swaps' as swaps, data->'exchangeMade'->>'returnId' as rid from hub.docs where coll = 'svc_returns' and not deleted and data->>'exchangeTriedAt' is not null
        order by (data->>'exchangeTriedAt')::bigint desc limit 15`;
    // Coverage: every conversation the safety net judged a return/exchange ask must have an outcome in the hub.
    const cov = await db()`select count(*)::int as asks, count(r.id)::int as handled,
        count(*) filter (where r.id is null)::int as missing, array_agg(substr(s.id, 2)) filter (where r.id is null) as missing_nos,
        count(*) filter (where r.data->>'status' = 'sent')::int as sent, count(*) filter (where r.data->>'handedAt' is not null)::int as to_michelle,
        count(*) filter (where r.data->>'sarahAt' is not null)::int as team_answered
      from hub.docs s left join hub.docs r on r.coll = 'svc_returns' and r.id = s.id and not r.deleted
      where s.coll = 'svc_seen' and not s.deleted and s.data->>'checkedYes' = 'true' and s.seq > 0`;
    // The sender's own list (same filter as api/cron.js, which reads only the first 80): how long it is, where each stuck one sits.
    const queue = await db()`select substr(id, 2) as no, rn::int, (data->>'autoError') as auto_err, round((${Date.now()} - coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0)) / 60000.0)::int as last_min, data->>'number' is not null as has_no, data->>'ticketId' is not null as has_tid, data->>'channel' as ch, data->'flags' as flags, data->>'intent' as intent from (select id, data, row_number() over (order by (id like 'qc-%') desc, seq desc) as rn
      from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'draft'
      and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) >= ${Date.parse(AUTOPILOT.since || 0) || 0} and data->>'handedAt' is null and data->>'sarahAt' is null
      and (data->>'intent' in ('return', 'exchange') or id like 'qc-%') and coalesce(data->>'redo5', '') = '' and data->>'releasedAt' is null
      and coalesce(data->>'draft', '') <> '' and coalesce(data->>'channel', '') !~* '(comment|facebook|instagram|social)'
      and not (id like 'qc-%' and (data->>'refundNotifiedAt' is not null
        or ${Date.now()} - coalesce(nullif((data->>'draftedAt')::bigint, 0), (data->>'lastAt')::bigint, 0) > ${12 * 3600e3}))
      and not coalesce(data->'flags', '[]'::jsonb) @> '["backfill_hold"]'::jsonb) q
      where rn <= 80 or id = any(${stuck.map(x => 'n' + x.no)}) order by rn`;
    const sendQueue = { inFirst80: queue.filter(x => x.rn <= 80).length, stuckAt: queue.filter(x => stuck.some(s => s.no === x.no)).map(x => ({ no: x.no, rn: x.rn })),
      first80: queue.filter(x => x.rn <= 80).map(x => `${x.no} ${x.last_min}m${x.has_no ? '' : ' NO-NUM'}${x.has_tid ? '' : ' NO-TID'}${x.ch && x.ch !== 'email' ? ' ch:' + x.ch : ''}${x.auto_err ? ' ERR:' + x.auto_err : ''}${(x.flags || []).length ? ' [' + x.flags.join(',') + ']' : ''}`) };
    return { ok: true, sendQueue, coverage: cov[0], why, stuck, errQueue, exchanges, perDay, notes: nt, byStatus: Object.fromEntries(rows.map(r => [r.st, r.n])), lastAt: rows.reduce((m, r) => Math.max(m, Number(r.last) || 0), 0) || null }; });
  const afterqc = await run(async () => { const [r] = await db()`select data from hub.docs where coll = 'svc_meta' and id = 'afterqc'`;
    const [n] = await db()`select count(*)::int as c from hub.docs where coll = 'svc_returns' and id like 'qc-%' and not deleted`; const k = await db()`select data->>'kind' as kind, data->>'status' as status, (data->>'ticketId' is not null) as thread, (data->>'refundNotifiedAt' is not null) as told, coalesce(data->>'refundNoted', '') as noted, count(*)::int as c from hub.docs where coll = 'svc_returns' and id like 'qc-%' and not deleted group by 1,2,3,4,5`;
    const [q] = await db()`select data from hub.docs where coll = 'svc_meta' and id = 'qcscan'`; const [e4] = await db()`select data from hub.docs where coll = 'svc_meta' and id = 'inbound400'`;
    const [t] = await db()`select count(*)::int as c from hub.docs where coll = 'svc_qcthread' and not deleted`;
    const via = await db()`select coalesce(data->>'thread', 'none') as via, count(*)::int as c from hub.docs where coll = 'svc_returns' and id like 'qc-%' and not deleted group by 1`;
    const miss = await db()`select d.data->'orders'->>0 as o, d.data->>'refundNotifiedAt' as at, exists(select 1 from hub.docs x where x.coll = 'svc_qcthread' and x.id = replace(d.data->'orders'->>0, '#', '')) as has
      from hub.docs d where d.coll = 'svc_returns' and d.id like 'qc-%' and not d.deleted and d.data->>'ticketId' is null and d.data->>'status' = 'draft'`;
    return { last: r?.data || null, docs: n.c, kinds: k, via: Object.fromEntries(via.map(v => [v.via, v.c])), scan: q?.data || null, inbound400: e4?.data || null, threads: t.c, missing: miss.map(m => ({ order: String(m.o || "").slice(0, 3) + "…", has: m.has, at: m.at })) }; });
  const ap = await run(async () => { const r = await db()`select data from hub.docs where coll = 'svc_meta' and id = 'autopilot'`;
    return { ok: true, on: AUTOPILOT.on, until: AUTOPILOT.until, pausedOnBoard: !!r[0]?.data?.off, afterQcAuto: !!r[0]?.data?.afterQcAuto, setBy: r[0]?.data?.by ? "someone" : null, setAt: r[0]?.data?.at || null, live: AUTOPILOT.on && Date.now() < Date.parse(AUTOPILOT.until) && !r[0]?.data?.off }; });
  // Ella's order lookup on a known recent order (result: found or the error, no customer data).
  const lookup = await run(async () => { const o = await findOrders("order 134648", null); return { ok: o.length > 0, found: o.length, hasItems: !!o[0]?.lineItems?.nodes?.length }; });
  // Richpanel Returns field names (schema only, no customer data) — used to map the Returns board.
  const returnsSchema = req.query?.schema ? await run(async () => {
    const q = async t => { const r = await fetch("https://returns-api.richpanel.com/graphql", { method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.RICHPANEL_RETURNS_API_KEY || "" },
      body: JSON.stringify({ query: `query($t:String!){ __type(name:$t){ name fields { name type { name kind ofType { name kind ofType { name kind } } } } enumValues { name } } }`, variables: { t } }) });
      const j = await r.json().catch(() => ({})); const T = j.data?.__type; if (!T) return j.errors ? JSON.stringify(j.errors).slice(0, 120) : null;
      return T.enumValues ? T.enumValues.map(e => e.name) : T.fields.map(f => `${f.name}:${f.type.name || f.type.ofType?.name || f.type.ofType?.ofType?.name}`); };
    const names = String(req.query.schema).split(",").slice(0, 8);
    return Object.fromEntries(await Promise.all(names.map(async n => [n, await q(n)])));
  }) : undefined;
  // Which return fields exist (introspection is off): try each one, report ok / error text only.
  const returnsProbe = req.query?.probe ? await run(async () => {
    const fields = String(req.query.probe).split(",").slice(0, 25).filter(f => /^[A-Za-z_][\w{} ]*$/.test(f));
    const out = {};
    await Promise.all(fields.map(async f => { const r = await fetch("https://returns-api.richpanel.com/graphql", { method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.RICHPANEL_RETURNS_API_KEY || "" },
      body: JSON.stringify({ query: `query{ getAllReturns(query:{ limit: 1 }){ returns { ${f} } } }` }) });
      const j = await r.json().catch(() => ({})); out[f] = j.errors ? String(j.errors[0]?.message || "error").slice(0, 140) : "ok"; }));
    return out;
  }) : undefined;
  // ?conv=12345 → what the hub did with one conversation (statuses and flags only, no message text).
  const conv = /^\d{3,7}$/.test(String(req.query?.conv || "")) ? await run(async () => {
    const id = "n" + req.query.conv, g = async c => (await db()`select data from hub.docs where coll = ${c} and id = ${id}`)[0]?.data || null;
    const r = await g("svc_returns"), seen = await g("svc_seen"), inb = await g("svc_inbox");
    return { returns: r && { status: r.status, intent: r.intent, flags: r.flags, error: r.error, sarahAt: !!r.sarahAt, answeredBy: r.answeredBy, sentBy: r.sentBy, receivedAt: r.receivedAt, notedAt: r.notedAt, autoSkipped: r.autoSkipped, autoError: r.autoError, handedAt: r.handedAt, handedOk: r.handedOk, lastAt: r.lastAt }, seen: !!seen, read: seen?.read || null, inbox: inb && { mood: inb.mood } };
  }) : undefined;
  // ?pg=1 → read-only: what the database is busy with right now (query shapes only, no values).
  // ?pq=1 → product questions last 7 days: counts only (how many Ella is sure about, by topic and flag).
  const pq = req.query?.pq ? await run(async () => { await init();
    return await db()`select coalesce(data->>'topic','?') topic, coalesce(data->>'confidence','?') conf, coalesce(data->'flags'->>0,'') flag, coalesce(data->>'status','?') st, count(*)::int n
      from hub.docs where coll = 'svc_questions' and not deleted and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} group by 1,2,3,4 order by 5 desc limit 30`; }) : undefined;
  // ?pqthemes=1 → the most common product questions (last 30 days), grouped by Ella into generic themes with counts. No names or messages leave.
  const pqthemes = req.query?.pqthemes ? await (async () => { await init();
    const rows = await db()`select coalesce(data->>'topic','other') t, left(regexp_replace(data->>'message', '\s+', ' ', 'g'), 260) m from hub.docs where coll = 'svc_questions' and not deleted
      and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 30 * 864e5} and not (coalesce(data->'flags','[]'::jsonb) ? 'not_a_question') order by seq desc limit 350`;
    const list = rows.map((r, i) => `${i + 1}. [${r.t}] ${r.m}`).join("\n");
    const r = await fetch("https://api.anthropic.com/v1/messages", { signal: AbortSignal.timeout(45000), method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5", max_tokens: 8000, messages: [{ role: "user", content: `These are product questions customers emailed a men's clothing brand (CO36) in the last 30 days, one per line with [topic]. Group them into the 15 most common questions. For each, write the question in plain generic words (no names, emails, order numbers or personal details) and count how many lines ask it. One line per question, most common first, exactly: COUNT | QUESTION | TOPIC\n\n${list}` }] }) });
    const j = await r.json().catch(() => ({})); const t = (j.content || []).map(b => b.text || "").join("");
    return { total: rows.length, themes: t.split("\n").map(l => l.replace(/^\s*\|?\s*/, "").replace(/\*\*/g, "")).filter(l => /^\d+\s*\|/.test(l)).map(l => { const p = l.split("|").map(x => x.trim()); return { n: +p[0], q: p[1], topic: p[2] }; }), raw: t.slice(0, 300), apiError: j.error?.message || (r.ok ? null : r.status), stop: j.stop_reason, kinds: (j.content || []).map(b => b.type) };
  })().catch(e => ({ error: String(e.message || e).slice(0, 120) })) : undefined;
  // ?teamfirst=1 → when teammates answered return/exchange tickets before Ella (last 3 days, by NY day; counts only).
  const teamfirst = req.query?.teamfirst ? await run(async () => { await init();
    return await db()`select to_char(to_timestamp((data->>'sarahAt')::bigint / 1000) at time zone 'America/New_York', 'Mon DD') d, count(*)::int n,
      count(*) filter (where data->>'handedAt' is null)::int before_ella
      from hub.docs where coll = 'svc_returns' and not deleted and data->>'answeredBy' = 'team' and data->>'sarahAt' ~ '^[0-9]+$'
      and (data->>'sarahAt')::bigint > ${Date.now() - 3 * 864e5} group by 1 order by 1`; }) : undefined;
  // ?teamwho=1 → who on the team answered return/exchange tickets before Ella today (NY), counted by teammate (staff names only).
  const teamwho = req.query?.teamwho ? await (async () => { await init(); const { loadTicket, isNoise } = await import("../lib/ella.js");
    const NAMES = { "60ba3a8a": "Julia", "4c5c99e7": "Lucy", "d50e81de": "Michelle", "e7adc3d0": "Ashley", "931970e5": "Emma", "f0035478": "Anne", "7ba38484": "Sarah (Richpanel AI)", "d9173f60": "Ella" };
    const startNY = Date.parse(new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10) + "T05:00:00Z");
    const rows = await db()`select id, data->>'number' n from hub.docs where coll = 'svc_returns' and not deleted and data->>'answeredBy' = 'team' and data->>'handedAt' is null
      and data->>'sarahAt' ~ '^[0-9]+$' and (data->>'sarahAt')::bigint > ${startNY} order by (data->>'sarahAt')::bigint desc limit 80`;
    const who = {}, t0 = Date.now();
    for (let i = 0; i < rows.length && Date.now() - t0 < 40000; i += 10) await Promise.all(rows.slice(i, i + 10).map(async r => {
      const t = r.n ? await loadTicket(r.n).catch(() => null) : null; if (!t) { who["?"] = (who["?"] || 0) + 1; return; }
      const ops = (t.comments || []).filter(c => (c.is_operator ?? c.isOperator) && !isNoise(c)), c = ops[ops.length - 1];
      const id = String(c?.author_id || c?.authorId || "").slice(0, 8);
      const sig = String(c?.plain_body || c?.body || "").replace(/<[^>]+>/g, " ").trim().split(/\n/).map(x => x.trim()).filter(Boolean).pop() || "";
      const name = NAMES[id] || (sig.length < 25 ? sig : "") || "unknown";
      who[name] = (who[name] || 0) + 1; }));
    return { tickets: rows.length, who };
  })().catch(e => ({ error: String(e.message || e).slice(0, 120) })) : undefined;
  // ?splits=1 → unshipped orders split for the same customer + address (order numbers only).
  const splitsRes = req.query?.splits ? await (async () => { const { splitOrders } = await import("../lib/splits.js"); return await splitOrders({ days: +req.query.splits > 1 ? +req.query.splits : 14, deadline: Date.now() + 48000 }); })().catch(e => ({ error: String(e.message || e).slice(0, 150) })) : undefined;
  // ?backlog=N → unshipped orders older than N days sorted by why they didn't print (order numbers + reasons only).
  const backlogRes = req.query?.backlog ? await (async () => { const { backlog } = await import("../lib/backlog.js"); return await backlog({ olderThanDays: Math.max(1, +req.query.backlog || 3), deadline: Date.now() + 48000 }); })().catch(e => ({ error: String(e.message || e).slice(0, 150) })) : undefined;
  // ?month=2026-11 → customer emails by reason in a month (counts only, from the Inbox stats).
  const month = req.query?.month && /^\d{4}-\d{2}$/.test(req.query.month) ? await run(async () => { await init();
    return await db()`select data->>'t' t, count(*)::int n, min(data->>'d') first, max(data->>'d') last from hub.docs where coll = 'svc_tstat' and not deleted
      and data->>'d' like ${req.query.month + '-%'} group by 1 order by 2 desc`; }) : undefined;
  const lessons = req.query?.lessons ? await run(async () => { const t = Date.now(); const { lessonsForPrompt } = await import("../lib/learn.js"); const x = await lessonsForPrompt(); return { ms: Date.now() - t, chars: x.length }; }) : undefined;
  const bigModel = req.query?.big ? await (async () => { const t = Date.now();
    try { const r = await fetch("https://api.anthropic.com/v1/messages", { signal: AbortSignal.timeout(25000), method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: req.query.big === "sonnet" ? "claude-sonnet-5-5" : req.query.big === "haiku" ? "claude-haiku-5-5" : (process.env.ANTHROPIC_MODEL || "claude-opus-5-5"), max_tokens: 400, messages: [{ role: "user", content: "Write a 100-word friendly customer service email about a size exchange." }] }) });
      const j = await r.json(); return { status: r.status, ms: Date.now() - t, out: j.usage?.output_tokens, stop: j.stop_reason }; } catch (e) { return { ms: Date.now() - t, error: String(e.message || e).slice(0, 100) }; } })() : undefined;
  const pgset = req.query?.pg ? await run(async () => (await db()`select current_setting('lock_timeout') lt, current_setting('statement_timeout') st`)[0]) : undefined;
  const pg = req.query?.pg ? await run(async () => (await db()`select pid, state, wait_event_type, wait_event, extract(epoch from now() - query_start)::int secs, left(regexp_replace(query, '\s+', ' ', 'g'), 90) q
    from pg_stat_activity where usename = current_user and pid <> pg_backend_pid() and state <> 'idle' order by query_start limit 15`)) : undefined;
  // ?model=1 → one tiny call to the main drafting model, with how long it took.
  const model = req.query?.model ? await run(async () => { const t = Date.now();
    const r = await fetch("https://api.anthropic.com/v1/messages", { signal: AbortSignal.timeout(40000), method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5", max_tokens: 20, messages: [{ role: "user", content: "Say ok" }] }) });
    const j = await r.json().catch(() => ({})); return { status: r.status, ms: Date.now() - t, error: j.error?.message?.slice(0, 200) || null }; }) : undefined;
  // ?reader=1 → one tiny call to the fast model the inbox reader uses, error text only.
  const reader = req.query?.reader ? await run(async () => {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_FAST_MODEL || "claude-haiku-5-5", max_tokens: 20, messages: [{ role: "user", content: "Say ok" }] }) });
    const j = await r.json().catch(() => ({})); return { status: r.status, model: process.env.ANTHROPIC_FAST_MODEL || "claude-haiku-5-5", error: j.error?.message?.slice(0, 200) || null, text: (j.content || []).map(b => b.text).join("").slice(0, 40) };
  }) : undefined;
  // ?refunds=1 → counts only (no names): scanned refunds Richpanel hasn't processed, checked against Shopify.
  const refunds = req.query?.refunds ? await refundsCsv().then(r => ({ total: r.total, owed: r.owed, owedAmount: r.owedAmount, alreadyRefundedInShopify: r.already, partly: r.partly,
    owedByAge: r.csv.split("\n").slice(1).filter(l => l.includes("OWED")).reduce((b, l) => { const d = +JSON.parse("[" + l + "]")[5] || 0; b[d < 7 ? "under 1 week" : d < 14 ? "1-2 weeks" : d < 28 ? "2-4 weeks" : "over 4 weeks"]++; return b; }, { "under 1 week": 0, "1-2 weeks": 0, "2-4 weeks": 0, "over 4 weeks": 0 }) }))
    .catch(e => ({ error: String(e.message || e).slice(0, 200) })) : undefined;
  const happyList = await run(async () => (await db()`select count(*) filter (where data->>'mood' = 'happy')::int as happy, count(*) filter (where data->>'mood' = 'happy' and coalesce((data->>'moodCheck')::int, 0) < 2)::int as unchecked, count(*) filter (where data->>'mood' = 'upset')::int as upset, count(*) filter (where data->>'mood' = 'happy' and data->>'email' is not null and coalesce(data->>'subject','') || coalesce(data->>'summary','') || coalesce(data->>'quote','') ~* 'judge\.?me|left .*star review|left the following') ::int as happy_judgeme, count(*) filter (where data->>'mood' = 'happy' and data->>'email' is not null and coalesce(data->>'channel','') ~* 'instagram|facebook|social|comment|messenger')::int as happy_social, count(*) filter (where data->>'mood' = 'happy' and data->>'email' is not null)::int as happy_with_email, count(*) filter (where data->>'mood' = 'upset' and data->>'summary' is null)::int as upset_unread
    from hub.docs where coll = 'svc_inbox' and not deleted and data->>'handledAt' is null and data->>'closedAt' is null`)[0]);
  const watch = await getDoc("svc_meta", "watchdog").catch(() => null), happyRecheck = await getDoc("svc_meta", "happyRecheck").catch(() => null);
  // Inbox by reason (Nov 19): how far the 30-day load is, and the cards by status.
  const topics = await (async () => { const bf = await getDoc("svc_meta", "topicsBackfill"); await init();
    const st = await db()`select coalesce(data->>'lane', '?') lane, coalesce(data->>'status', '?') status, count(*)::int c from hub.docs where coll = 'svc_topics' and not deleted group by 1, 2`;
    const tp = await db()`select data->>'t' t, count(*)::int c from hub.docs where coll = 'svc_tstat' and not deleted group by 1 order by 2 desc`;
    const err = await db()`select data->>'error' e from hub.docs where coll = 'svc_topics' and not deleted and data->>'status' = 'error' limit 2`;
    const tr = await getDoc("svc_meta", "trends");
    return { trends: (tr?.issues || []).map(i => ({ title: i.title, count: i.count, topic: i.topic, detail: i.detail, convs: (i.ids || []).map(x => String(x).replace(/^n/, "")) })), backfill: bf && { next: bf.next, done: bf.done, n: bf.n, at: bf.at, lastStop: bf.lastStop }, cards: st, topics: tp, errors: err.map(r => r.e) }; })().catch(e => ({ error: String(e.message || e).slice(0, 120) }));
  // ?saves=1 → the save-offer test: per version sends/exchanges, plus saves in the last 7 days (counts only).
  const iso = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : (v ?? null); };
  const saves = req.query?.saves ? await run(async () => { await init(); const wk = Date.now() - 7 * 864e5;
    const exps = (await db()`select data->>'name' n, data->>'on' on_, coalesce((data->>'sent')::int,0) s, coalesce((data->>'exchanges')::int,0) x from hub.docs where coll = 'svc_experiments' and not deleted order by id`);
    const [c] = await db()`select count(*) filter (where data->>'offerVariant' is not null)::int offered, count(*) filter (where (data->>'offerCounted')::boolean)::int offer_sent,
      count(*) filter (where data->>'savedAt' is not null and (data->>'savedAt')::bigint > ${wk})::int saved_7d,
      count(*) filter (where data->>'wantedRefund' is not null and coalesce((data->>'receivedAt')::bigint,0) > ${wk})::int wanted_refund_7d,
      count(*) filter (where data->>'status' = 'sent' and coalesce((data->>'sentAt')::bigint,0) > ${wk} and data->>'intent' = 'return')::int ella_return_replies_7d,
      count(*) filter (where data->>'status' = 'sent' and coalesce((data->>'sentAt')::bigint,0) > ${wk} and data->>'intent' = 'exchange')::int ella_exchange_replies_7d,
      count(*) filter (where data->>'exchangeMade' is not null and coalesce((data->>'sentAt')::bigint,0) > ${wk})::int exchanges_made_7d
      from hub.docs where coll = 'svc_returns' and not deleted`;
    const ella = await db()`select id, data->>'offerSaved' os, data->>'savedAt' sa, (data->>'savedAfterQc') qc, data->>'sarahAt' team from hub.docs where coll = 'svc_returns' and not deleted and data->>'offerSaved' is not null`;
    const days = await db()`select to_char(to_timestamp((data->>'savedAt')::bigint / 1000) at time zone 'America/New_York', 'Mon DD') d, count(*)::int n,
      count(*) filter (where data->>'sarahAt' is null)::int ella_only from hub.docs where coll = 'svc_returns' and not deleted and data->>'savedAt' ~ '^[0-9]+$' and (data->>'savedAt')::bigint > ${wk} group by 1 order by 1`;
    return { versions: exps, ...c, ellaSaves: ella.map(r => ({ id: r.id, offerSaved: iso(r.os), savedAt: iso(r.sa), afterQc: r.qc, team: !!r.team })), byDay: days }; }) : undefined;
  // ?safe=1 → what the Returns page "Send all safe drafts" button would send (counts only).
  const safe = req.query?.safe ? await run(async () => { await init();
    return await db()`select coalesce(data->>'intent','?') intent, coalesce(data->>'stage','') stage,
      case when coalesce((data->>'receivedAt')::bigint,0) > ${Date.now() - 864e5} then '<1d' when coalesce((data->>'receivedAt')::bigint,0) > ${Date.now() - 7 * 864e5} then '1-7d' else '7d+' end age,
      (data->>'handedAt' is not null) handed, count(*)::int n
      from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'draft' and data->>'sarahAt' is null
      and coalesce(jsonb_array_length(data->'flags'), 0) = 0 and coalesce(data->>'draft','') <> '' group by 1,2,3,4 order by n desc`; }) : undefined;
  // ?waiting=1 → customers waiting on us right now (counts by lane and age, no names).
  const waiting = req.query?.waiting ? await run(async () => { await init(); const now = Date.now();
    const age = f => `case when ${f} > ${now - 864e5} then '<1d' when ${f} > ${now - 3 * 864e5} then '1-3d' when ${f} > ${now - 7 * 864e5} then '3-7d' else '7d+' end`;
    const held = await db().unsafe(`select ${age("coalesce((data->>'lastAt')::bigint,(data->>'receivedAt')::bigint,0)")} a, coalesce((data->'flags'->>0),'none') f, count(*)::int n
      from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'draft' and data->>'sarahAt' is null and data->>'handedAt' is not null
      and coalesce((data->>'lastAt')::bigint,(data->>'receivedAt')::bigint,0) > ${now - 30 * 864e5} group by 1,2 order by 3 desc`);
    const other = await db().unsafe(`select ${age("coalesce((data->>'lastAt')::bigint,0)")} a, data->>'topic' t, count(*)::int n from hub.docs where coll = 'svc_topics' and not deleted
      and (data->>'waiting')::boolean is true and data->>'doneAt' is null and coalesce(data->>'lane','') <> 'returns' and coalesce((data->>'lastAt')::bigint,0) > ${now - 30 * 864e5} group by 1,2 order by 3 desc`);
    return { held, other }; }) : undefined;
  // ?outage=1 → what failed while the AI limit was hit (counts only).
  const outage = req.query?.outage ? await run(async () => { await init(); const since = Date.now() - 3 * 864e5;
    const [a] = await db()`select count(*) filter (where data->>'read' = 'failed')::int failed_reads, count(*)::int seen from hub.docs where coll = 'svc_seen' and not deleted and coalesce((data->>'at')::bigint,0) > ${since}`;
    const r = await db()`select data->>'status' st, count(*)::int n from hub.docs where coll = 'svc_returns' and not deleted and coalesce((data->>'lastAt')::bigint,(data->>'receivedAt')::bigint,0) > ${since} group by 1 order by 2 desc`;
    const e = await db()`select left(data->>'error', 80) e, count(*)::int n from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'error' and coalesce((data->>'lastAt')::bigint,0) > ${since} group by 1 order by 2 desc limit 5`;
    const st = await db()`select id, data->>'retry2At' r2, data->>'retryNotBefore' nb, data->>'loadFails' lf, data->>'handedAt' h, data->>'sarahAt' sa, data->>'lastAt' la from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'error' and coalesce((data->>'lastAt')::bigint,0) > ${since} limit 20`;
    return { ...a, returns: r, errors: e, stuck: st }; }) : undefined;
  // ?stockq=1 → recent drafts held as stock_unknown: what Ella planned (no customer text).
  const stockq = req.query?.stockq ? await run(async () => { await init();
    return await db()`select id, left(data->>'plan', 140) plan, data->'orders' orders from hub.docs where coll = 'svc_returns' and not deleted and data->'flags' ? 'stock_unknown'
      and data->>'sentAt' is null and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} order by (data->>'lastAt')::bigint desc limit 15`; }) : undefined;
  // ?exfail=1 → why Ella's exchanges failed in the portal (last 14 days).
  const exfail = req.query?.exfail ? await run(async () => { await init();
    return await db()`select left(data->>'exchangeError', 110) why, count(*)::int n, max(id) eg from hub.docs where coll = 'svc_returns' and not deleted and data->>'exchangeError' is not null
      and coalesce((data->>'exchangeTriedAt')::bigint,0) > ${Date.now() - 14 * 864e5} group by 1 order by 2 desc limit 12`; }) : undefined;
  const upsc = req.query?.ups ? await getDoc("svc_meta", "upsCheck").then(d => d && { at: d.at, checked: d.checked, delivered: d.delivered, errors: d.errors, left: d.left, keys: !!process.env.UPS_CLIENT_ID, sampleError: Object.values(d.done || {}).find(x => x.error)?.error || null, statuses: Object.entries(Object.values(d.done || {}).filter(x => !x.delivered && !x.error).reduce((m, x) => (m[x.status || '?'] = (m[x.status || '?'] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1]).slice(0, 15) }).catch(() => null) : undefined;
  if (req.query?.ups) return res.json({ ups: upsc || { keys: !!process.env.UPS_CLIENT_ID } });
  const meta = req.query?.meta && ["cronSteps", "redraftStage", "redraftLast", "michelleShopping1126", "colorVotes", "warehouseDays", "pqRedo1129run", "pqRedo1129", "pqSend1129", "pqRedo1126c", "topicsStage", "pqjobLast", "pqjobSend", "requeueSwap1206"].includes(req.query.meta) ? await getDoc("svc_meta", req.query.meta).catch(() => null) : undefined;
  res.json({ splits: splitsRes, backlog: backlogRes, teamwho, teamfirst, pqthemes, pq, month, lessons, bigModel, pgset, meta, exfail, stockq, outage, waiting, safe, saves, pg, model, topics, refunds, happyList, happyRecheck, watchdog: watch ? { at: watch.at, problems: (watch.problems || []).map(p => p.key), lastEmail: watch.lastEmail } : null, reader, conv, returnsProbe, returnsSchema, ellaLookup: lookup, autopilot: ap, afterqc, returns_lane, scan, inbox, supabase, shopify: shop, richpanel, returns, claude: { ok: !!process.env.ANTHROPIC_API_KEY }, inboundKey: { ok: !!process.env.SERVICE_INBOUND_KEY } });
}
