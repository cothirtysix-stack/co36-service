// Saved = real exchanges only (David, Nov 23: "did you add these to the columns?" — 3 of Ella's 5 "saves" were customers who
// only mentioned an exchange, or said no). A refund → exchange switch counts once Shopify has the exchange order
// (EXC-<order>-R1, made by the returns portal), created after they first asked for the refund.
import { db, init, putDoc } from "./server.js";
import { shopify } from "./shopify.js";
import { countSave } from "./offertest.js";

export async function verifySaves(limit = 8) {
  await init();
  const rows = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and data->>'saveClaimAt' is not null and data->>'savedAt' is null
    and (data->>'saveClaimAt')::bigint > ${Date.now() - 21 * 864e5} and coalesce((data->>'saveCheckAt')::bigint, 0) < ${Date.now() - 2 * 3600e3}
    order by (data->>'saveClaimAt')::bigint desc limit ${limit}`;
  let found = 0;
  for (const { id, data: r } of rows) {
    const nums = [...new Set([...(r.orders || []), r.exchange?.order, ...(String(r.message || "").match(/\b1\d{5}\b/g) || [])].filter(Boolean).map(n => String(n).replace(/\D/g, "")).filter(n => n.length >= 5))].slice(0, 3);
    if (!nums.length) { await putDoc("svc_returns", id, { saveCheckAt: Date.now() }, true); continue; }
    const j = await shopify(`query($q:String){ orders(first: 5, query: $q){ nodes { name createdAt } } }`, { q: nums.map(n => `name:EXC-${n}*`).join(" OR ") }).catch(() => null);
    const start = Number(r.receivedAt) || Number(r.saveClaimAt) - 7 * 864e5;
    // Dec 15: Shopify's name search also returns unrelated orders (11 different customers were "saved" by EXC-172800-R1) — the name must match their order.
    const hit = (j?.data?.orders?.nodes || []).find(o => nums.some(n => String(o.name).startsWith(`EXC-${n}-`)) && Date.parse(o.createdAt) > start - 864e5);
    if (!hit) { await putDoc("svc_returns", id, { saveCheckAt: Date.now() }, true); continue; }
    await putDoc("svc_returns", id, { savedAt: Date.parse(hit.createdAt), savedVerified: hit.name }, true); found++;
    if (r.offerVariant && !r.offerSaved) { await countSave(r.offerVariant); await putDoc("svc_returns", id, { offerSaved: Date.now() }, true); }
  }
  return { checked: rows.length, found };
}

// One time: the old "saves" (counted on words) go back to being claims until Shopify shows the exchange; A/B counts start over.
export async function resetSaves1123() {
  await init();
  await db()`update hub.docs set data = (data || jsonb_build_object('saveClaimAt', (data->>'savedAt')::bigint)) - 'savedAt' - 'offerSaved', seq = nextval('hub.docs_seq')
    where coll = 'svc_returns' and not deleted and data->>'savedAt' ~ '^[0-9]+$' and data->>'savedVerified' is null and data->>'exchangeMade' is null`;
  await db()`update hub.docs set data = data || '{"exchanges":0}'::jsonb, seq = nextval('hub.docs_seq') where coll = 'svc_experiments' and not deleted`;
}

// Dec 15: saves made by Ella's own exchange (cron) or the rescue sends set savedAt directly and never reached countSave above,
// so every offer version showed 0 exchanges. Each topics tick, credit any saved return whose offer was sent but not yet counted.
export async function creditOfferSaves(limit = 50) {
  await init();
  const rows = await db()`select id, data->>'offerVariant' v from hub.docs where coll = 'svc_returns' and not deleted and data->>'savedAt' is not null
    and data->>'offerVariant' is not null and data->>'offerSaved' is null limit ${limit}`;
  for (const { id, v } of rows) { await putDoc("svc_returns", id, { offerSaved: Date.now() }, true); await countSave(v); }
  return rows.length;
}

// Dec 15: undo the wrong matches above (savedVerified is an exchange for a different order) so they go back to claims.
export async function fixWrongSaves() {
  await init();
  const rows = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and data->>'savedVerified' like 'EXC-%'`;
  let n = 0;
  for (const { id, data: r } of rows) {
    const nums = [...(r.orders || []), r.exchange?.order, ...(String(r.message || "").match(/\b1\d{5}\b/g) || [])].filter(Boolean).map(x => String(x).replace(/\D/g, ""));
    if (nums.some(x => String(r.savedVerified).startsWith(`EXC-${x}-`))) continue;
    await putDoc("svc_returns", id, { savedAt: null, savedVerified: null, offerSaved: null, saveClaimAt: r.saveClaimAt || r.savedAt, saveCheckAt: null }, true); n++;
  }
  return n;
}
