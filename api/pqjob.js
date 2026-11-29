// Nov 29 (David answered 9 product questions, then: "email everyone that you have an answer for").
// Own job, every minute: 1) rewrite one open product question with the new answers, 2) send rewritten answers Ella is sure about
// (known, no flags), email only, skipping anything a teammate answered, closed, or where we already wrote last.
import { init, getDoc, putDoc, db } from "../lib/server.js";
import { draftQuestion } from "../lib/questions.js";
import { loadTicket, isOp, isNoise, agentReplied } from "../lib/ella.js";

const CUT = Date.parse("2026-11-29T22:02:00Z");
const cap = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r("timeout"), ms))]);

export default async function handler(req, res) {
  const t0 = Date.now(), out = { stage: "start" };
  let replied = false; const reply = () => { if (!replied) { replied = true; res.json({ ok: true, ms: Date.now() - t0, ...out }); } };
  const guard = setTimeout(() => { out.timedOut = true; reply(); }, 52000);
  await init(); out.stage = "init";
  const send = req.query?.send === "1";
  if (!send && !(await getDoc("svc_meta", "pqRedo1129b"))) {
    const rows = await db()`select id, data from hub.docs where coll = 'svc_questions' and not deleted and data->>'doneAt' is null and data->>'sentAt' is null
      and (data->>'status' in ('draft', 'error') or (data->>'status' = 'drafting' and coalesce((data->>'lastAt')::bigint,0) < ${Date.now() - 15 * 6e4}))
      and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} and coalesce((data->>'draftedAt')::bigint,0) < ${CUT} and coalesce((data->>'pqRedo')::bigint,0) < ${Date.now() - 5 * 6e4} order by seq desc limit 1 offset ${Number(req.query?.w || 0)}`;
    out.stage = "rows " + rows.length;
    if (!rows.length && !Number(req.query?.w || 0)) await putDoc("svc_meta", "pqRedo1129b", { at: Date.now() });
    for (const { id } of rows) await putDoc("svc_questions", id, { pqRedo: Date.now() }, true);
    out.stage = "drafting";
    out.redo = await cap(Promise.all(rows.map(({ id, data: q }) => draftQuestion(id, { who: q.customer, mail: q.email, subject: q.subject, message: q.message || "", history: q.history || [] }).then(() => "ok").catch(e => String(e.message || e)))), 48000);
    out.redoLeft = rows.length;
  }
  if (send) {
    const rows = await db()`select id, data from hub.docs where coll = 'svc_questions' and not deleted and data->>'status' = 'draft' and data->>'confidence' = 'known'
      and data->>'doneAt' is null and data->>'sentAt' is null and data->>'sendTried1129' is null
      and coalesce((data->>'pqRedo')::bigint,0) >= ${CUT} and coalesce((data->>'draftedAt')::bigint,0) >= ${CUT}
      and coalesce((data->>'lastAt')::bigint,0) > ${Date.now() - 7 * 864e5} order by seq desc limit 3`;
    let sent = 0;
    for (const { id, data: q } of rows) {
      if (Date.now() - t0 > 40000) break;
      await putDoc("svc_questions", id, { sendTried1129: Date.now() }, true);
      if ((q.flags || []).length || !q.draft || !q.ticketId) continue;
      const t = q.number ? await cap(loadTicket(q.number).catch(() => null), 8000) : null; if (!t || t === "timeout") continue;
      const real = (t.comments || []).filter(c => !isNoise(c)), last = real[real.length - 1];
      if (agentReplied(t.comments)) { await putDoc("svc_questions", id, { doneAt: Date.now(), doneBy: "team (answered in Richpanel)" }, true); continue; }
      if (!/email|gmail/i.test(String(t.via?.channel || ""))) continue;
      if (String(t.status).toUpperCase() === "CLOSED" || (last && isOp(last))) { await putDoc("svc_questions", id, { doneAt: Date.now(), doneBy: "closed or already answered" }, true); continue; }
      const x = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(q.ticketId)}`, { method: "PUT", signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" },
        body: JSON.stringify({ ticket: { status: "CLOSED", comment: { body: q.draft, sender_type: "operator", public: true, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) }).catch(() => ({ ok: false, status: "timeout" }));
      await putDoc("svc_questions", id, x.ok ? { status: "sent", sentAt: Date.now(), sentText: q.draft, doneAt: Date.now(), doneBy: "Ella (David said send, Nov 29)" } : { sendError: `Richpanel ${x.status}` }, true);
      if (x.ok) sent++;
    }
    out.sent = sent;
  }
  out.stage = "done";
  await cap(putDoc("svc_meta", send ? "pqjobSend" : "pqjobLast", { at: Date.now(), ms: Date.now() - t0, ...out }).catch(() => {}), 5000);
  clearTimeout(guard); reply();
}
