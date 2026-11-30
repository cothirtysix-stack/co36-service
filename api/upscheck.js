// Every 2 minutes (vercel.json). Nov 29, David: Shopify shows ~1,400 UPS labels as "never scanned", but many were delivered
// (Shopify never got the UPS updates). Ask UPS about each one; delivered orders get the tag "Delivered (UPS checked)".
// No fulfillment events, so customers are NOT emailed (David: "without notifying customer").
import { init, getDoc, putDoc } from "../lib/server.js";
import { shopify } from "../lib/shopify.js";
import { track } from "../lib/ups.js";
export const TAG = "Delivered (UPS checked)";

export default async function handler(req, res) {
  if (!process.env.UPS_CLIENT_ID) return res.json({ ok: true, skipped: "no UPS keys" });
  const t0 = Date.now(); await init();
  const latest = await getDoc("svc_fix", "latest");
  const todo = (latest?.problems || []).filter(p => p.tracking && /^1Z/i.test(p.tracking) && ["notscanned", "stuck", "late"].includes(p.type));
  const state = (await getDoc("svc_meta", "upsCheck")) || { done: {} }, done = state.done || {};
  const next = todo.filter(p => !done[p.tracking] || (!done[p.tracking].delivered && Date.now() - done[p.tracking].at > 20 * 3600e3)).slice(0, 160);
  let delivered = 0, errors = 0;
  for (let i = 0; i < next.length && Date.now() - t0 < 40000; i += 8) {
    await Promise.all(next.slice(i, i + 8).map(async p => {
      const r = await track(p.tracking);
      if (r.error) { errors++; done[p.tracking] = { at: Date.now(), error: r.error }; return; }
      done[p.tracking] = { at: Date.now(), delivered: r.delivered, when: r.at, status: r.status, order: p.order };
      if (r.delivered && p.orderId) {
        const j = await shopify(`mutation($id:ID!,$t:[String!]!){ tagsAdd(id:$id, tags:$t){ userErrors { message } } }`, { id: p.orderId, t: [TAG] }).catch(() => null);
        if (!j?.data?.tagsAdd?.userErrors?.length) delivered++;
      }
    }));
  }
  const vals = Object.values(done);
  await putDoc("svc_meta", "upsCheck", { done, at: Date.now(), checked: vals.length, delivered: vals.filter(v => v.delivered).length, errors: vals.filter(v => v.error).length, left: todo.filter(p => !done[p.tracking]).length });
  res.json({ ok: true, checked: next.length, delivered, errors });
}
