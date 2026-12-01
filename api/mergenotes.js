// Dec 1 2026 (David: "add a note to order B in Shopify that it shipped with order A").
// Order B's items were moved into order A in SellerCloud and B was cancelled there only (DO NOT send to Shopify).
// In Shopify, each B stays Paid; this adds a staff note + tag. Never cancels, refunds or emails. Idempotent, resumable.
import { readFileSync } from "fs";
import { init, getDoc, putDoc } from "../lib/server.js";
import { shopify } from "../lib/shopify.js";
const MAP = JSON.parse(readFileSync(new URL("../lib/merged1201.json", import.meta.url)));

export default async function handler(req, res) {
  const t0 = Date.now(); await init();
  const st = (await getDoc("svc_meta", "mergeNotes1201")) || { done: [], problems: [] };
  const todo = Object.keys(MAP).filter(b => !st.done.includes(b) && !st.problems.some(p => p.b === b));
  for (let i = 0; i < todo.length && Date.now() - t0 < 45000; i += 20) {
    const batch = todo.slice(i, i + 20);
    const q = await shopify(`query($q:String!){ orders(first: 25, query: $q) { nodes { id name note cancelledAt displayFinancialStatus tags } } }`, { q: batch.map(b => "name:#" + b).join(" OR ") });
    const nodes = q.data?.orders?.nodes || [];
    for (const b of batch) {
      const o = nodes.find(n => n.name === "#" + b);
      if (!o) { st.problems.push({ b, why: "not found" }); continue; }
      if (o.cancelledAt || !/PAID/.test(o.displayFinancialStatus)) { st.problems.push({ b, why: `status ${o.displayFinancialStatus} cancelled=${!!o.cancelledAt}` }); continue; }
      const a = MAP[b], line = `Shipped together with order #${a} in one box (merged in SellerCloud Dec 1). Same tracking as #${a}.`;
      const note = o.note && o.note.trim() && !o.note.includes(line) ? `${o.note}\n${line}` : line;
      const r = await shopify(`mutation($id:ID!,$note:String!,$t:[String!]!){ orderUpdate(input:{id:$id, note:$note}){ userErrors{message} } tagsAdd(id:$id, tags:$t){ userErrors{message} } }`, { id: o.id, note, t: [`shipped-with-${a}`] });
      const errs = [...(r.data?.orderUpdate?.userErrors || []), ...(r.data?.tagsAdd?.userErrors || [])];
      if (errs.length || r.errors) st.problems.push({ b, why: JSON.stringify(errs.length ? errs : r.errors).slice(0, 120) }); else st.done.push(b);
    }
    await putDoc("svc_meta", "mergeNotes1201", st);
  }
  await putDoc("svc_meta", "mergeNotes1201", st);
  res.json({ ok: true, total: Object.keys(MAP).length, done: st.done.length, problems: st.problems, left: Object.keys(MAP).length - st.done.length - st.problems.length });
}
