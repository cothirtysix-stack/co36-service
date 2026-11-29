// Inbox by reason (David, Nov 19), its own minute job so it never slows Ella's returns.
// 1) Loads the last 30 days of conversations once, newest first, walking down from the newest number we've seen
//    (only numbers that exist: no probing ahead, Nov 4). 2) Drafts Ella's training answer for cards still waiting.
// Nothing here sends anything to a customer.
import { db, init, getDoc, putDoc } from "../lib/server.js";
import { recordTicket, draftTopic } from "../lib/topics.js";
import { findTrends } from "../lib/trends.js";
import { colorVotes } from "../lib/colorvotes.js";
import { verifySaves, resetSaves1123 } from "../lib/saves.js";
import { catalog } from "../lib/questions.js";

async function ticket(n) {
  const r = await fetch(`https://api.richpanel.com/v1/tickets/number/${n}`, { headers: { "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" }, signal: AbortSignal.timeout(12000) });
  if (r.status === 404 || r.status === 400) return { gone: true }; // Nov 20: one number answered 400 and stopped the load for hours
  if (!r.ok) return { stop: r.status };
  return { t: (await r.json()).ticket };
}

export default async function handler(req, res) {
  if (process.env.TOPICS_OFF === "1") return res.json({ ok: true, paused: true });
  const t0 = Date.now(), left = () => 50000 - (Date.now() - t0), out = { loaded: 0, drafted: 0 };
  await init();
  // Even minutes write drafts (one round, up to ~45s), odd minutes load conversations: each run stays well under Vercel's 60s.
  const draftMinute = new Date().getUTCMinutes() % 2 === 0 || req.query?.do === "drafts";
  // Save-offer test round 2 (David, Nov 23: "a/b test the way you ask them ... 1 way will be the winner"): A and C off (0 saves),
  // B and D stay, three new ones without the "sending it back is fine too" exit line.
  if (!(await getDoc("svc_meta", "offerRound2"))) {
    await putDoc("svc_experiments", "seed11190", { on: false, offAt: Date.now(), offWhy: "round 2: 0 saves" }, true);
    await putDoc("svc_experiments", "seed11192", { on: false, offAt: Date.now(), offWhy: "round 2: 0 saves" }, true);
    const V = [["E · Set aside (no exit)", "I've set aside the XL in Black, Gray and White for you. Reply yes and your prepaid label is on its way, and the new ones ship the day yours are scanned."],
      ["F · Faster + other color (no exit)", "A swap is quicker than a refund. Want the XL instead, or a different color? Moss and Navy are in stock in your size. Reply yes and your label goes out today."],
      ["G · Faster than a refund (no exit)", "Want to try the M instead? A swap is quicker than a refund: reply yes and the new one ships the day yours is scanned."]];
    for (const [i, [name, text]] of V.entries()) await putDoc("svc_experiments", `r2-${i}`, { name, text, on: true, noExit: true, context: "save", createdAt: Date.now() + i, by: "Ella (round 2)", sent: 0, exchanges: 0, credits: 0 });
    await putDoc("svc_meta", "offerRound2", { at: Date.now() });
  }
  // Drafts that failed on the spend limit go back in line (they were marked "already retried" during the outage).
  if (!(await getDoc("svc_meta", "creditRequeue1126"))) {
    await db()`update hub.docs set data = data || '{"retry2At": null}'::jsonb, seq = nextval('hub.docs_seq') where coll = 'svc_returns' and not deleted
      and data->>'status' = 'error' and data->>'error' ~* 'usage limit|credit balance' and data->>'sentAt' is null`;
    await putDoc("svc_meta", "creditRequeue1126", { at: Date.now() });
  }
  // Nov 26 (David: "only you should answer returns now, make the logistics run smooth"): tickets held to the team only because the
  // order wasn't found, or held with no problem at all, go back to Ella. She re-reads the ticket and writes a fresh reply; the sender
  // still skips any the team already answered or that were closed.
  if (!(await getDoc("svc_meta", "requeueHeld1126"))) {
    const n = await db()`update hub.docs set data = data || jsonb_build_object('status', 'error', 'error', 'requeued Nov 26', 'retry2At', null, 'handedAt', null), seq = nextval('hub.docs_seq')
      where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft' and data->>'sarahAt' is null and data->>'sentAt' is null
      and data->>'handedAt' is not null and coalesce(data->'flags', '[]'::jsonb) <@ '["no_order"]'::jsonb
      and coalesce(data->>'problem', 'none') = 'none' and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 14 * 864e5} returning id`;
    await putDoc("svc_meta", "requeueHeld1126", { at: Date.now(), n: n.length });
    out.requeued = n.length;
  }
  // Nov 26: Ella now sees the whole store's stock. Refresh the stock list now (it had hidden colors), then send the tickets held only
  // for "not sure of stock" back to her, last 14 days.
  if (!(await getDoc("svc_meta", "requeueStock1126"))) {
    await putDoc("svc_meta", "catalog", { at: 0 }, true);
    const n = await db()`update hub.docs set data = data || jsonb_build_object('status', 'error', 'error', 'requeued Nov 26 stock', 'retry2At', null, 'handedAt', null, 'flags', '[]'::jsonb), seq = nextval('hub.docs_seq')
      where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft' and data->>'sarahAt' is null and data->>'sentAt' is null
      and coalesce(data->'flags', '[]'::jsonb) <@ '["stock_unknown", "no_order"]'::jsonb and data->'flags' ? 'stock_unknown'
      and coalesce(data->>'problem', 'none') = 'none' and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 14 * 864e5} returning id`;
    await putDoc("svc_meta", "requeueStock1126", { at: Date.now(), n: n.length });
    out.requeuedStock = n.length;
  }
  // Nov 26: exchanges that failed on the Black Friday price math (fixed Nov 19) get one more try: fresh reply, fresh exchange.
  if (!(await getDoc("svc_meta", "requeueExFail1126"))) {
    const n = await db()`update hub.docs set data = (data || jsonb_build_object('status', 'error', 'error', 'requeued Nov 26 exchange', 'retry2At', null, 'handedAt', null,
        'exchangeTriedAt', null, 'exchangeError', null, 'flags', '[]'::jsonb)), seq = nextval('hub.docs_seq')
      where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'sentAt' is null and data->>'sarahAt' is null and data->>'exchangeMade' is null
      and data->>'exchangeError' ~* 'prices have changed|price difference' and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 14 * 864e5} returning id`;
    await putDoc("svc_meta", "requeueExFail1126", { at: Date.now(), n: n.length });
    out.requeuedEx = n.length;
  }
  // David, Nov 26: "can you give Michelle access to it" (the Shopping page). Adds the page to Michelle's account once.
  if (!(await getDoc("svc_meta", "michelleShopping1126"))) {
    const rows = await db()`select id, data from hub.docs where coll = 'svc_users' and not deleted and (id ilike 'michelle%' or data->>'name' ilike 'michelle%')`;
    for (const { id, data: u } of rows) if (!(u.pages || []).includes("shopping")) await putDoc("svc_users", id, { pages: [...(u.pages || []), "shopping"] }, true);
    await putDoc("svc_meta", "michelleShopping1126", { at: Date.now(), users: rows.length });
    out.michelle = rows.length;
  }
  // Nov 26: Ella learned fabric, care, size charts, tall, new colors and packs. Waiting product questions from the last 7 days get a fresh
  // draft (3 per run, loading minutes). Drafts only, nothing is sent.
  if (false && !draftMinute && left() > 45000 && !(await getDoc("svc_meta", "pqRedo1126c"))) { // off Nov 29: never finished, replaced by pqRedo1129
    const { draftQuestion } = await import("../lib/questions.js");
    const rows = await db()`select id, data from hub.docs where coll = 'svc_questions' and not deleted and data->>'status' = 'draft' and data->>'doneAt' is null and data->>'sentAt' is null
      and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} and coalesce((data->>'draftedAt')::bigint,0) < ${Date.parse("2026-11-27T03:45:00Z")} and coalesce((data->>'pqRedo')::bigint,0) < ${Date.parse("2026-11-27T03:45:00Z")} order by seq desc limit 2`;
    if (!rows.length) await putDoc("svc_meta", "pqRedo1126c", { at: Date.now() });
    await Promise.all(rows.map(async ({ id, data: q }) => { await putDoc("svc_questions", id, { pqRedo: Date.now() }, true);
      await draftQuestion(id, { who: q.customer, mail: q.email, subject: q.subject, message: q.message || "", history: q.history || [] }).catch(() => {}); }));
    out.pqRedo = rows.length;
  }
  // Nov 29: David answered 9 open product questions (restock = Notify me, mix in Build Your Bundle, 3XL, long sleeve, size chart, no codes...).
  // Rewrite every open product question from the last 7 days once with the new answers, incl. ones stuck "drafting" 15+ min. Nothing is sent.
  if (!draftMinute) await putDoc("svc_meta", "topicsStage", { at: Date.now(), s: "before-redo", left: left() }).catch(() => {});
  if (!draftMinute && left() > 40000 && !(await getDoc("svc_meta", "pqRedo1129"))) {
    await putDoc("svc_meta", "topicsStage", { at: Date.now(), s: "redo-in", left: left() }).catch(() => {});
    const { draftQuestion } = await import("../lib/questions.js");
    const cut = Date.parse("2026-11-29T22:02:00Z");
    const rows = await db()`select id, data from hub.docs where coll = 'svc_questions' and not deleted and data->>'doneAt' is null and data->>'sentAt' is null
      and (data->>'status' = 'draft' or (data->>'status' = 'drafting' and coalesce((data->>'lastAt')::bigint,0) < ${Date.now() - 15 * 6e4}))
      and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} and coalesce((data->>'pqRedo')::bigint,0) < ${cut} order by seq desc limit 2`;
    await putDoc("svc_meta", "topicsStage", { at: Date.now(), s: "redo-rows", n: rows.length, left: left() }).catch(() => {});
    if (!rows.length) await putDoc("svc_meta", "pqRedo1129", { at: Date.now() });
    const cap = ms => new Promise(r => setTimeout(r, ms));
    await Promise.race([cap(30000), Promise.all(rows.map(async ({ id, data: q }) => { await putDoc("svc_questions", id, { pqRedo: Date.now() }, true);
      await draftQuestion(id, { who: q.customer, mail: q.email, subject: q.subject, message: q.message || "", history: q.history || [] }).catch(() => {}); }))]);
    await putDoc("svc_meta", "pqRedo1129run", { at: Date.now(), rows: rows.length }, true);
    out.pqRedo1129 = rows.length;
  }
  // Nov 29, David: "email everyone that you have an answer for". One-time: send the answers rewritten with his Nov 29 answers that
  // Ella is sure about (known, no flags). Email only; skips anything a teammate answered, closed, or where we already wrote last.
  if (left() > 25000 && !(await getDoc("svc_meta", "pqSend1129"))) {
    const { loadTicket, isOp, isNoise, agentReplied } = await import("../lib/ella.js");
    const cut = Date.parse("2026-11-29T22:02:00Z");
    const rows = await db()`select id, data from hub.docs where coll = 'svc_questions' and not deleted and data->>'status' = 'draft' and data->>'confidence' = 'known'
      and data->>'doneAt' is null and data->>'sentAt' is null and data->>'sendTried1129' is null and coalesce((data->>'pqRedo')::bigint,0) >= ${cut} and coalesce((data->>'draftedAt')::bigint,0) >= ${cut}
      and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} order by seq desc limit 4`;
    const redoDone = await getDoc("svc_meta", "pqRedo1129");
    if (!rows.length && redoDone && Date.now() - (redoDone.at || 0) > 5 * 6e4) await putDoc("svc_meta", "pqSend1129", { at: Date.now() });
    let sent1129 = 0;
    for (const { id, data: q } of rows) {
      if (left() < 12000) break;
      await putDoc("svc_questions", id, { sendTried1129: Date.now() }, true);
      if ((q.flags || []).length || !q.draft || !q.ticketId) continue;
      const t = q.number ? await Promise.race([loadTicket(q.number).catch(() => null), new Promise(r => setTimeout(() => r(null), 8000))]) : null; if (!t) continue;
      const real = (t.comments || []).filter(c => !isNoise(c)), last = real[real.length - 1];
      if (agentReplied(t.comments)) { await putDoc("svc_questions", id, { doneAt: Date.now(), doneBy: "team (answered in Richpanel)" }, true); continue; }
      if (!/email|gmail/i.test(String(t.via?.channel || ""))) continue;
      if (String(t.status).toUpperCase() === "CLOSED" || (last && isOp(last))) { await putDoc("svc_questions", id, { doneAt: Date.now(), doneBy: "closed or already answered" }, true); continue; }
      const x = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(q.ticketId)}`, { method: "PUT",
        headers: { "content-type": "application/json", "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" },
        body: JSON.stringify({ ticket: { status: "CLOSED", comment: { body: q.draft, sender_type: "operator", public: true, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) });
      await putDoc("svc_questions", id, x.ok ? { status: "sent", sentAt: Date.now(), sentText: q.draft, doneAt: Date.now(), doneBy: "Ella (David said send, Nov 29)" } : { sendError: `Richpanel ${x.status}` }, true);
      if (x.ok) sent1129++;
    }
    out.sent1129 = sent1129;
  }
  if (!(await getDoc("svc_meta", "catalogLinks1127"))) { await putDoc("svc_meta", "catalog", { at: 0 }, true); await putDoc("svc_meta", "catalogLinks1127", { at: Date.now() }); }
  // Catch-up after the Nov 26 AI-limit outage: emails whose read failed get sent through the webhook again (10 per run).
  if (false && !draftMinute && !(await getDoc("svc_meta", "outage1126done2"))) { // stopped Nov 26: suspected of hanging the job
    const rows = await db()`select id from hub.docs where coll = 'svc_seen' and not deleted and data->>'read' = 'failed' and coalesce((data->>'at')::bigint,0) > ${Date.now() - 4 * 864e5} and data->>'rerunAt' is null order by id desc limit 10`;
    if (!rows.length) await putDoc("svc_meta", "outage1126done2", { at: Date.now() });
    // 5 at a time in parallel (one by one took ~25s each).
    for (let i = 0; i < rows.length && left() > 30000; i += 5) await Promise.all(rows.slice(i, i + 5).map(async ({ id }) => {
      const number = id.replace(/^n/, ""); if (!/^\d+$/.test(number)) { await putDoc("svc_seen", id, { rerunAt: Date.now() }, true); return; }
      await putDoc("svc_seen", id, { last: null, rerunAt: Date.now() }, true);
      const r = await fetch(`https://${req.headers.host}/api/inbound`, { method: "POST", headers: { "content-type": "application/json", "x-co36-key": process.env.SERVICE_INBOUND_KEY || "" },
        body: JSON.stringify({ ticketConversationNumber: number }), signal: AbortSignal.timeout(25000) }).catch(() => null);
      out.rerun = (out.rerun || 0) + 1; if (r && !r.ok) out.rerunErr = r.status;
    }));
  }
  // Nov 26 (David: "work on getting people to exchange rather than refund"): test making the offer in the very first reply.
  if (!(await getDoc("svc_meta", "offerRound3"))) {
    await putDoc("svc_experiments", "r3-0", { name: "H · Offer in first reply (no exit)", text: "No worries, I can help. Did they run big or small? I can send you the next size up or down right away, it's quicker than a refund. Just reply with the size and your label is on its way.",
      on: true, noExit: true, firstReply: true, context: "save", createdAt: Date.now(), by: "Ella (round 3)", sent: 0, exchanges: 0, credits: 0 });
    await putDoc("svc_meta", "offerRound3", { at: Date.now() });
  }
  // Ella's errored/requeued drafts get rewritten here too, 4 at a time, every minute (Nov 26).
  // Only on loading minutes (the other minutes write Inbox drafts / common problems), so one run never does both.
  // (Rewrites moved to their own job, api/redraft.js, Nov 26.) Keep Ella's store-stock list fresh here (hourly), off her drafting path.
  if (!draftMinute) { const c = await getDoc("svc_meta", "catalog"); if (!(c?.at > Date.now() - 3600e3)) out.catalog = await catalog().then(t => t.length).catch(e => String(e.message || e).slice(0, 80)); }
  // Saves: only real exchanges count (Nov 23). One-time reset of the old word-based saves, then a check every loading minute.
  if (!(await getDoc("svc_meta", "resetSaves1123b"))) { await resetSaves1123(); await putDoc("svc_meta", "resetSaves1123b", { at: Date.now() }); }
  if (!draftMinute) out.saves = await verifySaves(10).catch(e => String(e.message || e).slice(0, 100));
  // 1) Backfill, 4 at a time.
  let m = await getDoc("svc_meta", "topicsBackfill");
  // ver 2 (Nov 20): "Other" split into more reasons, so the 30 days are read again from the newest.
  if (!m || m.ver !== 2) { const nw = await getDoc("svc_meta", "newest"); m = { ver: 2, next: Number(nw?.number) || 0, done: !nw?.number, startedAt: Date.now(), n: 0, old: 0 }; }
  while (!draftMinute && !m.done && m.next > 0 && left() > 36000) {
    const nums = [0, 1, 2, 3, 4, 5, 6, 7].map(i => m.next - i).filter(n => n > 0);
    const got = await Promise.all(nums.map(n => ticket(n).catch(e => ({ stop: String(e.message || e).slice(0, 60) }))));
    const stop = got.find(g => g.stop); if (stop) { m.lastStop = { at: Date.now(), why: String(stop.stop) }; break; }
    const res2 = await Promise.all(got.map((g, i) => g.t ? recordTicket(nums[i], g.t).catch(e => "error " + String(e.message || e).slice(0, 60)) : "gone"));
    m.n += nums.length; out.loaded += nums.length;
    m.old = res2.every(r => r === "old") ? (m.old || 0) + 1 : 0;
    if (m.old >= 2) m.done = true; // 16 in a row older than 31 days
    m.next -= nums.length; m.at = Date.now();
    await putDoc("svc_meta", "topicsBackfill", m); // save every round so a timeout loses nothing
  }
  await putDoc("svc_meta", "topicsBackfill", m);
  // 2) Drafts: newest waiting first, 3 at a time. A draft stuck "drafting" for 5+ min goes back in line; errors retry up to 3 times.
  // Common problems: every ~30 minutes this takes the drafting slot.
  const tr = draftMinute ? await getDoc("svc_meta", "trends") : null;
  // Color requests: once a day (Nov 26), in a drafting minute.
  const cv = draftMinute ? await getDoc("svc_meta", "colorVotes") : null;
  if (draftMinute && !(cv?.at > Date.now() - 864e5) && left() > 45000) { out.colors = await colorVotes().then(v => v.length).catch(e => String(e.message || e).slice(0, 100)); }
  else if (draftMinute && !(tr?.at > Date.now() - 3 * 3600e3)) { const tr2 = await findTrends(t0 + 50000).catch(e => ({ error: String(e.message || e).slice(0, 160) })); out.trends = tr2.issues ? tr2.issues.length : tr2.error;
    if (tr2.error) await putDoc("svc_meta", "trendsError", { at: Date.now(), error: tr2.error }); }
  else if (draftMinute && new Date().getUTCMinutes() % 10 === 0 && process.env.TOPICS_DRAFTS !== "off") {
    const rows = await db()`select id from hub.docs where coll = 'svc_topics' and not deleted and data->>'lane' = 'topics' and coalesce((data->>'tries')::int, 0) < 3 and coalesce((data->>'lastAt')::bigint, 0) > ${Date.now() - 864e5}
      and (data->>'status' = 'queued' or data->>'status' = 'error' or (data->>'status' = 'drafting' and coalesce((data->>'draftStartedAt')::bigint, 0) < ${Date.now() - 5 * 60e3}))
      order by coalesce((data->>'lastAt')::bigint, 0) desc limit 1`;
    const end = t0 + 50000; await Promise.all(rows.map(r => draftTopic(r.id, "", end).catch(() => {})));
    out.drafted += rows.length;
  }
  res.json({ ok: true, ...out, backfill: { next: m.next, done: m.done, n: m.n } });
}
