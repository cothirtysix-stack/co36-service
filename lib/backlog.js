// Shipping exceptions (David, Nov 29: "the warehouse clicks print and everything prints; what doesn't print is USPS-only addresses
// (HI, AK, PR, PO box), no stock, no weight, or an address issue"). Sorts unshipped Shopify orders older than N days by why they're
// stuck, oldest first, so we clear them every day. Read-only.
import { shopify } from "./shopify.js";

const USPS_STATES = new Set(["HI", "AK", "PR", "GU", "VI", "AS", "MP", "AA", "AE", "AP"]);
const POBOX = /\b(p\.?\s*o\.?\s*box|post\s*office\s*box|pob\b|box\s*\d+|apo\b|fpo\b|dpo\b|psc\s*\d+)/i;

export async function backlog({ olderThanDays = 3, maxPages = 25, deadline = Date.now() + 45000 } = {}) {
  const before = new Date(Date.now() - olderThanDays * 864e5).toISOString().slice(0, 10);
  const out = []; let after = null;
  for (let page = 0; page < maxPages && Date.now() < deadline; page++) {
    const j = await shopify(`query($a:String,$q:String){ orders(first: 100, after: $a, query: $q, sortKey: CREATED_AT) { pageInfo { hasNextPage endCursor } nodes { name createdAt displayFulfillmentStatus
      shippingAddress { provinceCode countryCodeV2 address1 address2 zip }
      lineItems(first: 15) { nodes { title variantTitle unfulfilledQuantity requiresShipping variant { inventoryQuantity inventoryItem { measurement { weight { value } } } } } } } } }`,
      { a: after, q: `fulfillment_status:unfulfilled status:open created_at:<${before}` });
    const c = j.data?.orders; if (!c) break;
    for (const o of c.nodes) {
      const a = o.shippingAddress || {}, items = (o.lineItems?.nodes || []).filter(l => l.unfulfilledQuantity > 0 && l.requiresShipping !== false && !/protection|gift ?card/i.test(l.title));
      if (!items.length) continue;
      const reasons = [];
      if (a.countryCodeV2 && a.countryCodeV2 !== "US") reasons.push("international");
      if (USPS_STATES.has(a.provinceCode) || POBOX.test(`${a.address1 || ""} ${a.address2 || ""}`)) reasons.push("usps");
      // "Available 0" just means every unit is already reserved for orders like this one (Nov 29: Brown/L had 577 on hand, 577 reserved).
      // Only below zero (sold more than we have) is a real stock problem.
      const oos = items.filter(l => l.variant && (l.variant.inventoryQuantity ?? 0) < 0).map(l => `${l.title} ${l.variantTitle || ""}`.trim());
      if (oos.length) reasons.push("no_stock");
      const noWeight = items.filter(l => l.variant && !(+l.variant.inventoryItem?.measurement?.weight?.value > 0)).map(l => `${l.title} ${l.variantTitle || ""}`.trim());
      if (noWeight.length) reasons.push("no_weight");
      if (!a.address1 || !a.zip || (a.countryCodeV2 === "US" && !/^\d{5}(-\d{4})?$/.test(String(a.zip).trim()))) reasons.push("address");
      if (o.displayFulfillmentStatus === "ON_HOLD") reasons.push("on_hold");
      out.push({ order: o.name, placed: o.createdAt.slice(0, 10), days: Math.floor((Date.now() - Date.parse(o.createdAt)) / 864e5), reasons: reasons.length ? reasons : ["should_print"], oos, noWeight, state: a.provinceCode || "" });
    }
    if (!c.pageInfo.hasNextPage) break; after = c.pageInfo.endCursor;
  }
  const by = {}; for (const r of out) for (const x of r.reasons) by[x] = (by[x] || 0) + 1;
  const blockers = {}; for (const r of out) for (const x of r.oos) blockers[x] = (blockers[x] || 0) + 1;
  const weightless = {}; for (const r of out) for (const x of r.noWeight) weightless[x] = (weightless[x] || 0) + 1;
  return { olderThanDays, total: out.length, by, topBlockers: Object.entries(blockers).sort((a, b) => b[1] - a[1]).slice(0, 15), noWeightItems: Object.entries(weightless).sort((a, b) => b[1] - a[1]).slice(0, 15), orders: out };
}
