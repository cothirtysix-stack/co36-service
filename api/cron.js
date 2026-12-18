// Runs every minute (vercel.json). Sends Ella's due, safe return/exchange replies while autopilot is on.
import { db, init, getDoc, putDoc } from "../lib/server.js";
import { AUTOPILOT } from "../lib/autopilot.js";
import { loadTicket, isOp, isNoise, draftFor, agentReplied } from "../lib/ella.js";
import { pollAfterQc, notifyRefunds, scanQcThreads } from "../lib/afterqc.js";
import { buildLessons } from "../lib/learn.js";
import { createExchange } from "../lib/portal.js";
import { swapGuard } from "../lib/swaps.js";
import { unclaimTimedOut } from "../lib/redraft.js";
import { watchdog } from "../lib/watchdog.js";
import { read as readMood } from "../lib/mood.js";
import { countSent } from "../lib/offertest.js";
import * as moodLib from "../lib/mood.js";

const SAFE_INTENTS = ["return", "exchange"];
const delayMs = (id, s = {}) => { // stable wait per conversation (Settings page, default 8–12 min), so it doesn't look automatic
  const lo = +s.minDelay || AUTOPILOT.minDelayMin, hi = Math.max(lo, +s.maxDelay || AUTOPILOT.maxDelayMin);
  let h = 0; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (lo + (h % (hi - lo + 1))) * 6e4;
};

// Shadow mode: copy each new draft into the Richpanel conversation as a PRIVATE note (customers never see notes),
// so the team and Claude can compare Ella with Sarah.
async function postNotes() {
  await init();
  const rows = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'draft' and (data->>'notedAt') is null and data->>'ticketId' is not null order by seq desc limit 10`;
  for (const { id, data: r } of rows) {
    const body = `ELLA'S DRAFT · NOT SENT (private note, customer can't see this)\nPlan: ${r.plan || "-"}${(r.flags || []).length ? `\nFlags: ${r.flags.join(", ")}` : ""}\n\n${r.draft}`;
    const x = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(r.ticketId)}`, { method: "PUT",
      headers: { "content-type": "application/json", "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" },
      body: JSON.stringify({ ticket: { comment: { body, sender_type: "operator", public: false, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) });
    await putDoc("svc_returns", id, x.ok ? { notedAt: Date.now() } : { noteError: `Richpanel ${x.status}`, notedAt: Date.now() }, true);
  }
}

// Held drafts go to a person (David, Oct 28: "assign the ticket to Michelle"): assign the Richpanel conversation,
// reopen it, and leave a private note with why it's held, what Ella suggests, and her draft to send or edit.
const HANDOFF_TO = () => process.env.SERVICE_HANDOFF_TO || "d50e81de-edcc-49f3-bbb9-bbe4b6dc3fe6"; // Michelle Aguinalde
const WHY = { needs_human: "needs a person (our mistake, a refund they insist on, or an upset customer)", out_of_stock: "what they want is sold out",
  past_window: "past the 40-day return window", asked_if_bot: "they asked if they're talking to a real person", vip: "VIP customer (5+ orders or $500+), a person should reply",
  stock_unknown: "Ella couldn't tell when a sold-out item is coming back: check stock and answer",
  restock_soon: "what they want is due back within 2 weeks: decide whether to wait or offer another color", exchange_failed: "Ella couldn't set up the exchange in the portal",
  write_failed: "Ella couldn't write a reply for this one: please answer the customer" };
// The Home "ask for Trustpilot" list must only hold real praise. Re-read each open "happy" conversation's latest customer
// message once with the stricter reader (Nov 10: "Please remove the free pants" and "if you didn't send it, cancel" were "happy").
async function recheckHappy() {
  // One time (Nov 10): the first pass set everyone it couldn't read to "neutral"; put those back on the list to re-check properly.
  const meta = (await getDoc("svc_meta", "happyRecheck")) || {};
  if (!meta.restored) {
    await db()`update hub.docs set data = data || '{"mood":"happy","moodCheck":0}'::jsonb, seq = nextval('hub.docs_seq') where coll = 'svc_inbox' and not deleted
      and data->>'mood' = 'neutral' and data->>'moodCheck' = '2' and data->>'moodWhy' is null and data->>'handledAt' is null and data->>'closedAt' is null`;
    await putDoc("svc_meta", "happyRecheck", { restored: Date.now() }, true);
  }
  // Second pass (Nov 10): the ones the first pass couldn't read stayed "happy"; read them again now that the reader is fixed.
  if (!meta.retried) {
    await db()`update hub.docs set data = data || '{"moodCheck":0,"moodTries":0}'::jsonb, seq = nextval('hub.docs_seq') where coll = 'svc_inbox' and not deleted
      and data->>'mood' = 'happy' and data->>'moodWhy' like 'couldn''t re-read%' and data->>'handledAt' is null and data->>'closedAt' is null`;
    await putDoc("svc_meta", "happyRecheck", { retried: Date.now() }, true);
  }
  const rows = await db()`select id, data from hub.docs where coll = 'svc_inbox' and not deleted and data->>'mood' = 'happy'
    and data->>'handledAt' is null and data->>'closedAt' is null and coalesce((data->>'moodCheck')::int, 0) < 2 order by seq desc limit 6`;
  let kept = 0, moved = 0, failed = 0;
  for (const { id, data: r } of rows) {
    const t = r.number ? await loadTicket(r.number).catch(() => null) : null;
    const last = (t?.comments || []).filter(c => !isNoise(c) && !isOp(c)).pop();
    const text = String(last?.plain_body || last?.body || r.quote || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
    const m = text ? await readMood(text, r.subject).catch(() => null) : null;
    // Couldn't read it: leave it as it is and try again later (3 tries), never drop someone silently.
    if (!m?.mood) { failed++; const n = (r.moodTries || 0) + 1, why = text ? moodLib.lastWhy || "no answer" : "no message text found";
      await putDoc("svc_inbox", id, n >= 3 ? { moodCheck: 2, moodWhy: `couldn't re-read: ${why}`, moodTries: n } : { moodTries: n, moodErr: why }, true);
      await putDoc("svc_meta", "happyRecheck", { lastFail: why.slice(0, 200) }, true); continue; }
    const mood = m.mood === "happy" ? "happy" : m.mood === "upset" ? "upset" : "neutral"; mood === "happy" ? kept++ : moved++;
    await putDoc("svc_inbox", id, { moodCheck: 2, mood, moodWhy: `re-read: ${m.mood}`, ...(m.quote ? { quote: m.quote } : {}), ...(m.summary ? { summary: m.summary } : {}) }, true);
  }
  if (rows.length) await putDoc("svc_meta", "happyRecheck", { at: Date.now(), kept: (meta.kept || 0) + kept, moved: (meta.moved || 0) + moved, failed: (meta.failed || 0) + failed }, true);
}

// Product questions Ella is sure about (David, Nov 15): sent after the usual wait, then left as complete on the Training page.
// Same guards as returns: email only, skip if anyone on the team already wrote, skip if closed or our message is last.
async function sendQuestions(off) {
  if (!AUTOPILOT.questionsSend || off?.off) return;
  const rows = await db()`select id, data from hub.docs where coll = 'svc_questions' and not deleted and data->>'status' = 'draft'
    and data->>'confidence' = 'known' and data->>'doneAt' is null and data->>'sentAt' is null order by seq desc limit 6`;
  for (const { id, data: q } of rows) {
    if ((q.flags || []).length || !q.draft || !q.ticketId) continue;
    if (Date.now() < (q.lastAt || 0) + delayMs(id, off || {})) continue;
    const t = q.number ? await loadTicket(q.number) : null; if (!t) continue;
    const real = (t.comments || []).filter(c => !isNoise(c)), last = real[real.length - 1];
    if (agentReplied(t.comments)) { await putDoc("svc_questions", id, { doneAt: Date.now(), doneBy: "team (answered in Richpanel)" }, true); continue; }
    if (t.via?.channel && !/email|gmail/i.test(String(t.via.channel))) { await putDoc("svc_questions", id, { confidence: "new", skipped: "not email" }, true); continue; }
    if (String(t.status).toUpperCase() === "CLOSED" || (last && isOp(last))) { await putDoc("svc_questions", id, { doneAt: Date.now(), doneBy: "closed or already answered" }, true); continue; }
    const x = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(q.ticketId)}`, { method: "PUT",
      headers: { "content-type": "application/json", "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" },
      body: JSON.stringify({ ticket: { status: "CLOSED", comment: { body: q.draft, sender_type: "operator", public: true, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) });
    await putDoc("svc_questions", id, x.ok ? { status: "sent", sentAt: Date.now(), sentText: q.draft, doneAt: Date.now(), doneBy: "Ella (sent)" } : { sendError: `Richpanel ${x.status}` }, true);
  }
}

async function handOff(since) {
  const rows = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and (id like 'n%' or id like 'qc-%') and data->>'status' = 'draft'
    and data->>'handedAt' is null and data->>'sarahAt' is null
    and (jsonb_array_length(coalesce(data->'flags', '[]'::jsonb)) > 0 or data->>'intent' = 'question') order by seq desc limit 8`;
  for (const { id, data: r } of rows) {
    const why = (r.flags || []).filter(f => WHY[f]).map(f => WHY[f]);
    // Questions (not a return/exchange) aren't sent automatically; give fresh ones to Michelle instead of letting them sit (Nov 5).
    if (!why.length && r.intent === "question" && id.startsWith("n") && (r.lastAt || r.receivedAt || 0) > Date.now() - 48 * 3600e3) why.push("a question Ella doesn't answer on her own yet (her draft is below)");
    if (!why.length || !r.ticketId) continue; // not held: autopilot answers it
    const tk = r.number ? await loadTicket(r.number).catch(() => null) : null;
    if (tk && agentReplied(tk.comments)) { await putDoc("svc_returns", id, { handedAt: Date.now(), sarahAt: Date.now(), answeredBy: "team", autoSkipped: "an agent already wrote to this customer" }, true); continue; }
    // Email only, notes included (David, Nov 4: a FOR MICHELLE note landed on an Instagram DM). Unknown channel = don't touch.
    const ch = String(tk?.via?.channel || tk?.channel || tk?.source || r.channel || "");
    if (!tk || !/email|gmail/i.test(ch) || /comment|facebook|instagram|social|dm|messenger|whatsapp|sms/i.test(ch)) { await putDoc("svc_returns", id, { handedAt: Date.now(), sarahAt: Date.now(), channel: ch || null, autoSkipped: "not email" }, true); continue; }
    const body = `FOR MICHELLE · ${r.chasedAt ? `the customer wrote again${r.chases > 1 ? ` (${r.chases} times)` : ""}, still waiting for us` : "Ella held this one"}\nWhy: ${why.join("; ")}${r.exchangeError ? ` (${r.exchangeError})` : ""}.\nElla suggests: ${r.plan || "-"}\n\nHer draft (edit and send, or reply your own way):\n${r.draft || "-"}`;
    const x = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(r.ticketId)}`, { method: "PUT",
      headers: { "content-type": "application/json", "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" },
      body: JSON.stringify({ ticket: { status: "OPEN", assignee_id: HANDOFF_TO(), comment: { body, sender_type: "operator", public: false, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) });
    await putDoc("svc_returns", id, { handedAt: Date.now(), handedTo: "Michelle", handedOk: x.ok }, true);
  }
}

// Runs every minute with a 60s limit. Sending Ella's due replies comes FIRST (Oct 28: the extra jobs ran first and the
// function timed out before anything was sent); everything else only runs while there's time left.
export default async function handler(req, res) {
  const t0 = Date.now(), left = () => 50000 - (Date.now() - t0);
  await init();
  await putDoc("svc_meta", "cronbeat", { at: Date.now() }).catch(() => {}); // the watchdog checks this is recent
  const off = await getDoc("svc_meta", "autopilot");
  const live = AUTOPILOT.on && Date.now() < Date.parse(AUTOPILOT.until) && !off?.off;
  const since = Date.parse(AUTOPILOT.since || 0) || 0;
  const sent = [], held = [];
  if (live) {
  // Release: a held draft whose current version has no blocking flag is a normal answer → send it (e.g. Jordyn #37998).
  if (false) await db()`update hub.docs set data = data || jsonb_build_object('handedAt', null, 'releasedAt', ${Date.now()}::bigint), seq = nextval('hub.docs_seq')
    where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft' and data->>'handedAt' is not null
    and data->>'sarahAt' is null and coalesce(jsonb_array_length(data->'flags'), 0) = 0 and data->>'releasedAt' is null
    and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 72 * 3600e3}`;
  const rows = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'draft'
    and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) >= ${Date.parse(AUTOPILOT.since || 0) || 0} and data->>'handedAt' is null and data->>'sarahAt' is null
    -- Only drafts that can actually go out (Nov 19: held drafts filled all 40 slots, so the after-scan swap offers never got a turn).
    and (data->>'intent' in ('return', 'exchange') or id like 'qc-%') and coalesce(data->>'redo5', '') = '' and data->>'releasedAt' is null
    -- Nov 30: 66 old after-scan follow-ups (always held below: older than 12h or refund already handed over) filled the first 80
    -- slots, so clean replies like #55872 sat 22h. Leave out rows the loop below would hold anyway.
    and coalesce(data->>'draft', '') <> '' and coalesce(data->>'channel', '') !~* '(comment|facebook|instagram|social)'
    and not (id like 'qc-%' and (data->>'refundNotifiedAt' is not null
      or ${Date.now()} - coalesce(nullif((data->>'draftedAt')::bigint, 0), (data->>'lastAt')::bigint, 0) > ${12 * 3600e3}))
    -- Dec 14: the after-scan backfill drafts (held until David says send) filled all 80 slots; Ella sent 21 all day.
    and not coalesce(data->'flags', '[]'::jsonb) @> '["backfill_hold"]'::jsonb
    order by (id like 'qc-%') desc, seq desc limit 80`;
  for (const { id, data: r } of rows) {
    if (left() < 8000) break;
    // "no_order" is safe: that reply just asks for the order number.
    const blocking = (r.flags || []).filter(f => f !== "no_order");
    const safe = SAFE_INTENTS.includes(r.intent) || (r.intent === "after_qc" && AUTOPILOT.afterQcSend && off?.afterQcAuto && r.v3); // v3 = written with their history
    if (!safe || blocking.length || r.sarahAt || !r.draft) { held.push(id); continue; }
    if (r.redo5 || r.releasedAt) { held.push(id); continue; } // Oct 30: released batch paused until reviewed
    // After-scan emails (on since Nov 13): only fresh scans whose refund hasn't been handed to the team yet, never the old backlog.
    if (r.intent === "after_qc" && (r.refundNotifiedAt || Date.now() - (r.draftedAt || r.lastAt || 0) > 12 * 3600e3)) { held.push(id); continue; }
    if (r.channel && /comment|facebook|instagram|social/i.test(r.channel)) { held.push(id); continue; }
    // Follow-ups after a return is checked in go right away (nobody is waiting, and the team may refund soon).
    if (r.intent !== "after_qc" && Date.now() < (r.lastAt || r.receivedAt || 0) + delayMs(id, off || {})) continue;
    // Last check right before sending: still open, and the newest message is still the customer's.
    const t = r.number ? await loadTicket(r.number) : null, real = (t?.comments || []).filter(c => !isNoise(c)), last = real[real.length - 1];
    // After-QC follow-ups are ours to start, so "our message is last" is expected there; only a newer customer message stops them.
    // For after-QC, stop if a teammate wrote to the customer after Ella drafted (e.g. "we've processed the refund").
    const newer = last && isOp(last) && Date.parse(last.created_at || last.createdAt || 0) > (r.draftedAt || 0);
    // After-scan emails (Dec 14, David): only a teammate message written AFTER the return was scanned means "someone has it".
    // The label email the team sent weeks earlier used to block 12 of 13 drafts, so nobody was asked about another size.
    // Returns/exchanges are Ella's (David, Dec 14: "take back over Olivia, Lucy and Sara and own it"): a teammate who wrote
    // earlier in the thread no longer locks her out. Only a teammate answer to the customer's NEWEST message stops her.
    const custTimes = (t?.comments || []).filter(c => !isOp(c) && !isNoise(c)).map(c => Date.parse(c.created_at || c.createdAt || 0));
    const since = r.intent === "after_qc" ? (r.qcAt || r.draftedAt || 0) : Math.max(custTimes.length ? Math.max(...custTimes) : 0, +r.ownAt || 0); // ownAt (Dec 14, David: "take care of all of this"): team replies before Ella took the case over don't block her
    const teamMsgs = since ? (t?.comments || []).filter(c => Date.parse(c.created_at || c.createdAt || 0) > since) : t?.comments;
    if (t && agentReplied(teamMsgs)) { await putDoc("svc_returns", id, { sarahAt: Date.now(), answeredBy: "team", autoSkipped: "an agent already wrote to this customer" }, true); continue; }
    // Email only: never post publicly on Instagram/Facebook comments (Oct 30).
    if (t && t.via?.channel && !/email|gmail/i.test(String(t.via.channel))) { await putDoc("svc_returns", id, { channel: String(t.via.channel), sarahAt: Date.now(), autoSkipped: "not email" }, true); continue; }
    if (t && /comment|facebook|instagram/i.test(String(t.channel || t.source || ""))) { await putDoc("svc_returns", id, { channel: String(t.channel || t.source), sarahAt: Date.now(), autoSkipped: "not email" }, true); continue; }
    const ownedLast = r.ownAt && last && Date.parse(last.created_at || last.createdAt || 0) < +r.ownAt; // team wrote last, but before Ella took it over
    const stale = r.intent === "after_qc" ? !t || newer : !t || (String(t.status).toUpperCase() === "CLOSED" && !r.ownAt) || (last && isOp(last) && !ownedLast);
    if (stale) {
      await putDoc("svc_returns", id, { sarahAt: Date.now(), autoSkipped: "someone already replied or it was closed" }, true); continue;
    }
    // SWAP-FIRST LOCK (David, Dec 6: "DO NOT SEND THE LABEL OR LINK UNTIL THEY REPLY"): a return reply may carry the
    // return portal link only if CO36 already offered a swap earlier in this thread. Otherwise it's sent back to Ella
    // to rewrite as the swap offer. Exchanges the customer said yes to (r.exchange) are allowed through.
    if (r.intent !== "after_qc" && !r.exchange && /return\.richpanel\.com|\{\{LABEL_LINK\}\}/i.test(r.draft || "")) {
      const offered = real.some(c => isOp(c) && /size up|size down|try a (different|new)|would you be willing|swap|exchange|logistics/i.test(String(c.plain_body || c.body || "")));
      // 2ND REQUEST = LABEL NOW (David, Dec 18: Vincent #179345 / Celso #128975 asked twice, Ella asked a question again and no label went out):
      // if the customer has written 2+ times in this thread, or says it's a repeat ask, the link may go out without an offer first.
      const custMsgs = real.filter(c => !isOp(c)), repeatAsk = custMsgs.length >= 2 || custMsgs.some(c => /second time|2nd time|third time|3rd time|again|still (haven'?t|have not|waiting|no)|never (got|received)|didn.?t (get|receive)|did not (get|receive)|asked (before|twice|already)|follow(ed)?[- ]?up/i.test(String(c.plain_body || c.body || "")));
      if (!offered && !repeatAsk) {
        const hits = (+r.swapLockHits || 0) + 1; // rewrite up to twice; after that a person writes it (never silently stuck)
        await putDoc("svc_returns", id, hits <= 2 ? { status: "error", error: "swap-first lock: link before offer", swapLockAt: Date.now(), swapLockHits: hits, retry2At: null, handedAt: null }
          : { swapLockAt: Date.now(), swapLockHits: hits, flags: [...new Set([...(r.flags || []), "needs_human"])] }, true);
        held.push(id); continue;
      }
    }
    // ONE-OFFER LOCK (Dec 15, Doug #167024: asked for a label 5 times, Ella offered a swap 3 times): once CO36 offered a swap
    // or sent the return link earlier in this thread, a new reply may not offer a swap again. It goes back to Ella to send the
    // return steps with a sincere apology. Exchanges the customer already chose (r.exchange) pass.
    if (r.intent !== "after_qc" && !r.exchange && !/return\.richpanel\.com|\{\{LABEL_LINK\}\}/i.test(r.draft || "")
      && /would you be willing|size (up|down)|try (a|the) (size|different|new|next)|run big or small|ran big or small|just reply yes|reply with the size/i.test(r.draft || "")) {
      const before = real.some(c => isOp(c) && /return\.richpanel\.com|size up|size down|would you be willing|just reply yes|run big or small|try a (size|different|new)/i.test(String(c.plain_body || c.body || "")));
      if (before) {
        const hits = (+r.oneOfferHits || 0) + 1;
        await putDoc("svc_returns", id, hits <= 2 ? { status: "error", error: "one-offer lock: swap offered again", oneOfferAt: Date.now(), oneOfferHits: hits, retry2At: null, handedAt: null }
          : { oneOfferAt: Date.now(), oneOfferHits: hits, flags: [...new Set([...(r.flags || []), "needs_human"])] }, true);
        held.push(id); continue;
      }
    }
    // EXCHANGE LOCK (David, Dec 7): when the customer wants an exchange, Ella sets it up herself and sends the label —
    // never the self-serve portal link. If the size/color isn't clear yet, she asks for it instead.
    if (!r.exchange && (r.intent === "exchange" || r.saveClaimAt) && /return\.richpanel\.com/i.test(r.draft || "")) {
      const hits = (+r.exchLockHits || 0) + 1;
      await putDoc("svc_returns", id, hits <= 2 ? { status: "error", error: "exchange lock: portal link instead of setting up the exchange", exchLockAt: Date.now(), exchLockHits: hits, retry2At: null, handedAt: null }
        : { exchLockAt: Date.now(), exchLockHits: hits, flags: [...new Set([...(r.flags || []), "needs_human"])] }, true);
      held.push(id); continue;
    }
    // Exchanges: Ella sets it up in the returns portal (like the team), then the reply carries the label link.
    let body = r.draft;
    if (r.exchange || /\{\{LABEL_LINK\}\}/.test(body)) {
      let ex = r.exchangeMade || null;
      if (!ex && r.exchange && (r.flags || []).includes("restock_soon")) { held.push(id); continue; }
      if (!ex && r.exchange && !AUTOPILOT.exchangesOn) { held.push(id); continue; } // paused Nov 1: wrong item picked on Vito #135643
      if (!ex && r.exchange && !r.exchangeTriedAt) {
        await putDoc("svc_returns", id, { exchangeTriedAt: Date.now() }, true); // never twice
        ex = await createExchange({ orderNumber: r.exchange.order, zip: r.exchange.zip, swaps: r.exchange.swaps, reason: r.exchange.reason }).catch(e => ({ ok: false, why: String(e.message || e).slice(0, 200) }));
        await putDoc("svc_returns", id, ex.ok ? { exchangeMade: { returnId: ex.returnId, url: ex.statusPageUrl, items: ex.items }, ...((r.wantedRefund || r.intent === "return") && !r.savedAt ? { savedAt: Date.now(), savedVerified: "Ella created it" } : {}) } : { exchangeError: ex.why || "failed", flags: [...new Set([...(r.flags || []), "exchange_failed"])] }, true);
        // Sold out between the draft and the send (Dec 14): don't park it for Michelle; Ella rewrites once with live stock
        // (the sold-out rule offers the gift card +10% or another color).
        if (!ex.ok && ex.outOfStock && !r.oosRedraft) { await putDoc("svc_returns", id, { status: "error", error: "sold out since the draft: redraft", oosRedraft: Date.now(), exchangeTriedAt: null, exchangeError: null, exchange: null, flags: (r.flags || []).filter(f => f !== "exchange_failed"), retry2At: null, handedAt: null }, true); held.push(id); continue; }
        if (!ex.ok) { held.push(id); continue; }
        ex = { returnId: ex.returnId, url: ex.statusPageUrl };
      }
      // Tried before and it failed, but a redraft cleared the flags (Nov 24, #51810 sat 28h): put it back with Michelle.
      if (!ex?.url && r.exchangeTriedAt && !(r.flags || []).includes("exchange_failed"))
        await putDoc("svc_returns", id, { flags: [...new Set([...(r.flags || []), "exchange_failed"])], exchangeError: r.exchangeError || "the exchange didn't go through earlier" }, true);
      if (!ex?.url) { held.push(id); continue; }
      body = body.replace(/\{\{LABEL_LINK\}\}/g, ex.url);
    }
    const r2 = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(r.ticketId)}`, { method: "PUT",
      headers: { "content-type": "application/json", "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" },
      body: JSON.stringify({ ticket: { comment: { body, sender_type: "operator", public: true, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) });
    if (!r2.ok) { await putDoc("svc_returns", id, { autoError: `Richpanel ${r2.status}` }, true); continue; }
    await putDoc("svc_returns", id, { status: "sent", sentAt: Date.now(), sentBy: "Ella (autopilot)", sentText: body, edited: false }, true);
    if (r.offerVariant && !r.offerCounted) { await countSent(r.offerVariant); await putDoc("svc_returns", id, { offerCounted: true }, true); }
    await putDoc("svc_cases", `auto-${id}-${Date.now().toString(36)}`, { at: Date.now(), by: "Ella (autopilot)", source: "returns", ref: id, customer: r.customer || r.email, email: r.email,
      order: (r.orders || [])[0], product: (r.items || [])[0], type: r.intent, what: r.intent === "exchange" ? "Exchange request" : "Return request", did: `Ella: ${r.plan || "replied"}`, message: r.draft });
    sent.push(id);
  }
  }
  // Then the rest, each only if there's time.
  // Timing trail (Dec 15): how long each step took and which were skipped for lack of time (health?meta=cronSteps). Diagnostic only.
  const trail = [{ s: "send", sec: Math.round((Date.now() - t0) / 1000) }]; let stepNo = 0;
  const step = async (ms, fn) => {
    const s = ++stepNo, a = Date.now(), ran = left() > ms; let err = null;
    if (ran) await fn().catch(e => { err = String(e?.message || e).slice(0, 120); });
    trail.push({ s, ran, sec: Math.round((Date.now() - a) / 1000), ...(err ? { err } : {}) });
    if (ran) await putDoc("svc_meta", "cronSteps", { at: Date.now(), t0, trail }).catch(() => {});
  };
  if (live) await step(12000, () => sendQuestions(off));
  await step(15000, () => recheckHappy()); // Nov 10: re-read the "happy" list with the stricter rule before anyone is asked for a review
  await step(8000, () => watchdog()); // every 10 min: emails Michelle + David if Ella is broken
  await step(12000, () => scanQcThreads()); // the safety net: every new conversation is checked
  await step(15000, () => handOff(since));
  // (Shadow-mode "ELLA'S DRAFT" notes are off: clean drafts are sent, held ones get the single FOR MICHELLE note.)
  await step(15000, () => notifyRefunds(off || {}));
  await step(45000, () => swapGuard()); // Dec 14: said yes to a swap 24h ago, no exchange order yet → Ella drafts the follow-up
  if (live) await step(25000, async () => {
  // Repair (Oct 27): Sarah's private hand-off notes were mistaken for replies, so some drafts were marked "Sarah answered".
  // Re-check those against the real thread: if the customer is still the last to speak, put them back in line.
  const fix = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and data->>'status' = 'draft' and data->>'sarahAt' is not null
    and data->>'repairedAt' is null and coalesce((data->>'lastAt')::bigint, 0) >= ${since} limit 5`;
  for (const { id, data: r } of fix) {
    const t = r.number ? await loadTicket(r.number) : null, real = (t?.comments || []).filter(c => !isNoise(c)), last = real[real.length - 1];
    await putDoc("svc_returns", id, last && !isOp(last) && String(t?.status).toUpperCase() !== "CLOSED" ? { sarahAt: null, answeredBy: null, repairedAt: Date.now() } : { repairedAt: Date.now() }, true);
  }
  // Redo (Oct 27 rules): replies held since go-live for "needs a person" / "sold out" get one fresh draft under the new
  // never-stall rules (real stock for pre-order items, believe "I received it", order found by email).
  const stuck = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft'
    and data->>'redraft2At' is null and data->>'sarahAt' is null and (data->'flags' ? 'needs_human' or data->'flags' ? 'out_of_stock')
    and coalesce((data->>'lastAt')::bigint, 0) >= ${since} limit 1`;
  // One time (Nov 19, David: "a/b test until you see what makes people willing to try another size, color or style"): first 4 save-offer versions.
  if (!(await getDoc("svc_meta", "offerSeed1119"))) {
    const V = [
      ["A · Specific swap", "Since the L ran big, I can send you the M in Black instead, it's in stock. Just reply yes and your label lands in your inbox right away."],
      ["B · Faster than a refund", "Want to try the M instead? A swap is quicker than a refund: reply yes and the new one ships the day yours is scanned."],
      ["C · Most guys", "Most guys who go one size down end up keeping it. Want me to swap you into the M in Black? Just reply yes."],
      ["D · Other color or style", "If it's the color that didn't work, Moss and Slate are in stock in your size. Want me to swap it? Just reply yes."]];
    for (const [i, [name, text]] of V.entries()) await putDoc("svc_experiments", `seed1119${i}`, { name, text, on: true, context: "save", createdAt: Date.now() + i, by: "Ella (first test)", sent: 0, exchanges: 0, credits: 0 });
    await putDoc("svc_meta", "offerSeed1119", { at: Date.now() });
  }
  // One time (Nov 19, David: "go and clear all those up"): everything sitting with Michelle from the last 14 days that has NO real
  // problem on our side (no wrong/damaged/missing item, nobody asked for a person, not past the window) goes back to Ella:
  // VIPs, no order found, stock and exchange holds. Redrafted from the live thread; the send checks still skip anyone the team answered.
  const rq2 = await getDoc("svc_meta", "requeue1119");
  if (!rq2) {
    const n = await db()`update hub.docs set data = data || jsonb_build_object('status', 'error', 'error', 'requeued Nov 19', 'retry2At', null, 'handedAt', null,
        'flags', '[]'::jsonb, 'exchangeTriedAt', null, 'exchangeError', null, 'vipOk', true, 'requeued', ${Date.now()}::bigint), seq = nextval('hub.docs_seq')
      where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft' and data->>'sarahAt' is null and data->>'sentAt' is null
      and data->>'handedAt' is not null and coalesce(data->>'problem', 'none') = 'none'
      and not (coalesce(data->'flags', '[]'::jsonb) ?| array['needs_human', 'asked_if_bot', 'past_window', 'restock_soon'])
      and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 14 * 864e5} returning id`;
    await putDoc("svc_meta", "requeue1119", { at: Date.now(), n: n.length });
  }
  // One time (Nov 18): tickets parked by the three bugs fixed today (stock "unknown" for colors they didn't buy, exchange asks read as
  // "a question", the portal's new discount-credit check) go back in line from the last 3 days. The usual send checks still apply
  // (skip if anyone on the team already wrote to them).
  const rq = await getDoc("svc_meta", "requeue1118");
  if (!rq) {
    const n = await db()`update hub.docs set data = data || jsonb_build_object('status', 'error', 'error', 'requeued Nov 18', 'retry2At', null, 'handedAt', null,
        'flags', '[]'::jsonb, 'exchangeTriedAt', null, 'exchangeError', null, 'requeued', ${Date.now()}::bigint), seq = nextval('hub.docs_seq')
      where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft' and data->>'sarahAt' is null and data->>'sentAt' is null
      and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 72 * 3600e3}
      and (data->'flags' ? 'stock_unknown' or data->'flags' ? 'exchange_failed' or data->>'intent' = 'question') returning id`;
    await putDoc("svc_meta", "requeue1118", { at: Date.now(), n: n.length });
  }
  // One time (Nov 19): requeued tickets whose retry lookup failed were stuck for good; give them their retry back.
  if (!(await getDoc("svc_meta", "unstick1119"))) {
    const n = await db()`update hub.docs set data = data || jsonb_build_object('retry2At', null), seq = nextval('hub.docs_seq')
      where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'error' and data->>'error' like 'requeued Nov%'
      and data->>'retry2At' is not null and data->>'sentAt' is null and data->>'sarahAt' is null and data->>'handedAt' is null returning id`;
    await putDoc("svc_meta", "unstick1119", { at: Date.now(), n: n.length });
  }
  await unclaimTimedOut().catch(() => {}); // Dec 13: rows claimed here then cut off by the 60s limit get their retry back (max 3)
  // Drafts that errored get retried once (retry2At: Nov 4, the writer had too little room and many came back empty; retry those once more).
  const errs = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'error'
    and data->>'retry2At' is null and coalesce((data->>'retryNotBefore')::bigint, 0) < ${Date.now()}
    and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) >= ${Math.max(since, Date.now() - 15 * 864e5)} limit 6`;
  for (const { id, data: r } of errs) {
    if (left() < 30000) break; // Nov 26: a rewrite takes 10-30s; never start one the job can't finish (the Inbox job also rewrites these)
    await putDoc("svc_returns", id, { retryAt: Date.now(), retry2At: Date.now() }, true);
    const t = r.number ? await loadTicket(r.number) : null;
    // Nov 19: when Richpanel didn't answer this one lookup the ticket was marked tried and never redrafted (7 sat ~20h).
    // Try again in 20 minutes, at most 3 more times. Only real, existing ticket numbers are looked up.
    if (!t) { const f = (+r.loadFails || 0) + 1; if (r.number && f <= 3) await putDoc("svc_returns", id, { retry2At: null, loadFails: f, retryNotBefore: Date.now() + 20 * 60e3 }, true); continue; }
    const comments = (t.comments || []).filter(c => !isNoise(c)), cust = comments.filter(c => !isOp(c)).pop();
    const lockNote = /exchange lock/.test(String(r.error || "")) ? "The customer wants an EXCHANGE. Do NOT send the return portal link or tell them to do it themselves. If you know exactly which size/color they want, fill in the exchange so we set it up for them and include {{LABEL_LINK}} for their prepaid label. If the size or color isn't clear, ask them which one (no link)."
      : /one-offer lock/.test(String(r.error || "")) ? "A swap was ALREADY offered (or the return link already sent) earlier in this thread. Do NOT offer a swap or ask about sizes again. Apologize sincerely for the wait and give the return steps now: https://cothirtysix.return.richpanel.com/ (order number + email, choose Return, prepaid label is emailed). If they say the page didn't work, say our team will email the label directly."
      : /swap-first lock/.test(String(r.error || "")) ? "Your last draft put the return link in before offering a swap. Rewrite it: apologize sincerely if they have asked before, then ONLY the swap offer (\"Would you be willing to try a size up? I'll take care of all the logistics.\"). NO return link, NO label, NO return steps in this reply." : "";
    await draftFor(id, { who: r.customer, mail: r.email, subject: r.subject, message: String(cust?.plain_body || cust?.body || r.message || ""), comments, tries: 1, note: lockNote });
    // Out of Claude credit (Nov 5: monthly spend limit hit): keep it in line so it's written as soon as the limit is raised.
    const now = await getDoc("svc_returns", id); if (now?.status === "error" && /usage limit|credit balance/i.test(String(now.error || ""))) await putDoc("svc_returns", id, { retry2At: null }, true);
  }
  // Nov 5 (David OK): Claude came back without an email (#41923, #35806). One more try with a reminder; if it still fails,
  // it goes to Michelle with a FOR MICHELLE note (handOff) instead of sitting in "error" where nobody sees it.
  const empty = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'error'
    and data->>'error' like 'Claude returned no reply%' and data->>'writeFailAt' is null and data->>'handedAt' is null and data->>'sarahAt' is null
    and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) >= ${Math.max(since, Date.now() - 72 * 3600e3)} limit 2`;
  for (const { id, data: r } of empty) {
    await putDoc("svc_returns", id, { writeFailAt: Date.now() }, true);
    const t = r.number ? await loadTicket(r.number) : null; if (!t) continue;
    const comments = (t.comments || []).filter(c => !isNoise(c)), cust = comments.filter(c => !isOp(c)).pop();
    await draftFor(id, { who: r.customer, mail: r.email, subject: r.subject, message: String(cust?.plain_body || cust?.body || r.message || ""), comments });
    const now = await getDoc("svc_returns", id);
    if (now?.status === "error" && /returned no reply/i.test(String(now.error || ""))) await putDoc("svc_returns", id, { status: "draft", draft: null, flags: [...new Set([...(now.flags || []), "write_failed"])] }, true);
  }
  // Nov 16: the inbound webhook writes the draft in the background; when that hits the 60s limit the row stays "drafting"
  // forever (#47692, #47947 waited 13–22h). Write those once more here; the normal send checks (team answered, email only,
  // closed) still apply before anything goes out.
  const half = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'drafting'
    -- Dec 3: one retry wasn't enough (#58935 sat 6h "drafting" after its single retry failed): up to 3 tries, 30 min apart.
    and coalesce((data->>'draftRetries')::int, 0) < 3 and coalesce((data->>'draftRetryAt')::bigint, 0) < ${Date.now() - 30 * 60e3}
    and data->>'handedAt' is null and data->>'sarahAt' is null
    and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) between ${Math.max(since, Date.now() - 72 * 3600e3)} and ${Date.now() - 15 * 60e3} limit 1`;
  for (const { id, data: r } of half) {
    await putDoc("svc_returns", id, { draftRetryAt: Date.now(), draftRetries: (Number(r.draftRetries) || 0) + 1 }, true);
    const t = r.number ? await loadTicket(r.number).catch(() => null) : null; if (!t) continue;
    const comments = (t.comments || []).filter(c => !isNoise(c)), cust = comments.filter(c => !isOp(c)).pop();
    await draftFor(id, { who: r.customer, mail: r.email, subject: r.subject, message: String(cust?.plain_body || cust?.body || r.message || ""), comments });
  }
  for (const { id, data: r } of stuck) {
    await putDoc("svc_returns", id, { redraft2At: Date.now() }, true);
    const t = r.number ? await loadTicket(r.number) : null; if (!t) continue;
    const comments = (t.comments || []).filter(c => !isNoise(c)), last = comments[comments.length - 1];
    if (!last || isOp(last) || String(t.status).toUpperCase() === "CLOSED") continue; // someone answered meanwhile
    const cust = comments.filter(c => !isOp(c)).pop();
    await draftFor(id, { who: r.customer, mail: r.email, subject: r.subject, message: String(cust?.plain_body || cust?.body || r.message || ""), comments });
    await putDoc("svc_returns", id, { lastAt: Date.now() - 6e5 }, true); // already waited long enough: send on the next pass if clean
  }
  });
  // Dec 15: after the rewrites, not before. This step took ~20s every minute, so no rewrite ever had the 30s it needs (30 sat up to 83h).
  await step(25000, async () => { const qc = await pollAfterQc(); if (qc.made) await putDoc("svc_meta", "afterqc", { ...qc, at: Date.now() }, true); });
  // Redo (Oct 29): replies held in the last 2 days get one fresh draft under the fixed rules (calm VIPs, normal refund
  // returns). If the new draft is a normal answer it's released and sent; real problems stay with Michelle.
  if (false) await step(25000, async () => { // paused Oct 30 2:50am: released non-return tickets
    const redo = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and data->>'status' = 'draft'
      and data->>'redo5At' is null and data->>'sarahAt' is null and (data->>'handedAt' is not null or jsonb_array_length(coalesce(data->'flags', '[]'::jsonb)) > 0)
      and coalesce((data->>'lastAt')::bigint, (data->>'receivedAt')::bigint, 0) > ${Date.now() - 48 * 3600e3} order by seq desc limit 4`;
    await Promise.all(redo.map(async ({ id, data: r }) => {
      await putDoc("svc_returns", id, { redo5At: Date.now() }, true);
      const t = r.number ? await loadTicket(r.number) : null; if (!t) return;
      const comments = (t.comments || []).filter(c => !isNoise(c)), last = comments[comments.length - 1];
      if (!last || isOp(last) || String(t.status).toUpperCase() === "CLOSED") return; // a teammate answered meanwhile
      const cust = comments.filter(c => !isOp(c)).pop();
      await draftFor(id, { who: r.customer, mail: r.email, subject: r.subject, message: String(cust?.plain_body || cust?.body || r.message || ""), comments });
      const d = await getDoc("svc_returns", id);
      // Oct 30 (David: "it should be sent, not a private note"): if the redo is a normal answer, release it to send now.
      const clean = !(d?.flags || []).filter(f => f !== "no_order").length;
      await putDoc("svc_returns", id, clean ? { redo5: true, handedAt: null, lastAt: Date.now() - 6e5 } : { redo5: true }, true);
    }));
  });
  if (new Date().getUTCMinutes() === 7) await step(30000, () => buildLessons()); // checks hourly, rebuilds once a day
  res.json({ ok: true, live, sent, held: held.length });
}
