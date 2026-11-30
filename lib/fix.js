// "Fix it before they know": find shipping problems in Shopify before the customer writes in.
// One Shopify bulk export of the last 30 days of orders, then a closer look at packages that have been moving too long.

const DAY = 864e5;
export const SKIP_TAGS = ["Pre order Mock", "original-merged", "sample-request"]; // left out of "not shipped": pre-orders wait on stock, merged originals never ship themselves, creator samples
const notPhysical = t => /gift ?card|package protection|e-gift/i.test(t || "");

export const bulkQuery = sinceIso => `{ orders(query: "created_at:>=${sinceIso} -status:cancelled") { edges { node {
  id name createdAt tags displayFulfillmentStatus displayFinancialStatus email customer { firstName lastName }
  shippingAddress { provinceCode countryCodeV2 address1 address2 zip }
  fulfillments { id createdAt inTransitAt deliveredAt displayStatus estimatedDeliveryAt trackingInfo { number company url } }
  lineItems { edges { node { title variantTitle quantity unfulfilledQuantity variant { inventoryQuantity inventoryItem { measurement { weight { value } } } } } } } } } } }`;

// Bulk JSONL: one line per order, then one line per line item carrying __parentId.
export function parseBulk(text) {
  const orders = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (o.__parentId) { const p = orders.get(o.__parentId); if (p) p.items.push({ title: o.title, variant: o.variantTitle, qty: o.quantity, open: o.unfulfilledQuantity,
      stock: o.variant ? o.variant.inventoryQuantity : null, weight: o.variant ? +(o.variant.inventoryItem?.measurement?.weight?.value || 0) : null }); }
    else orders.set(o.id, { ...o, items: [] });
  }
  return [...orders.values()];
}

const who = o => [o.customer?.firstName, o.customer?.lastName ? o.customer.lastName[0] + "." : ""].filter(Boolean).join(" ") || o.email || "Customer";
const product = o => { const it = o.items.filter(i => !notPhysical(i.title)); if (!it.length) return ""; const f = it[0];
  return [f.title, f.variant].filter(Boolean).join(" · ") + (it.length > 1 ? ` +${it.length - 1} more` : ""); };
const base = (o, f) => ({ order: o.name, orderId: o.id, customer: who(o), email: o.email || null, product: product(o),
  carrier: f?.trackingInfo?.[0]?.company || null, tracking: f?.trackingInfo?.[0]?.number || null, trackingUrl: f?.trackingInfo?.[0]?.url || null, ordered: o.createdAt });

// Every order not shipped yet, with the reason it may not print (David, Nov 29: what doesn't print is USPS-only addresses,
// no stock, no weight, or an address issue). Compact rows so ~4,000 orders fit in one doc.
const USPS_STATES = new Set(["HI", "AK", "PR", "GU", "VI", "AS", "MP", "AA", "AE", "AP"]);
const POBOX = /\b(p\.?\s*o\.?\s*box|post\s*office\s*box|pob\b|box\s*\d+|apo\b|fpo\b|dpo\b|psc\s*\d+)/i;
function whyNot(o, items) {
  const a = o.shippingAddress || {}, why = [];
  if (o.displayFulfillmentStatus === "ON_HOLD") why.push("hold");
  if (items.some(i => /^pre ?order/i.test(i.title || "")) || (o.tags || []).includes("Pre order Mock")) why.push("preorder");
  if (a.countryCodeV2 && a.countryCodeV2 !== "US") why.push("intl");
  if (USPS_STATES.has(a.provinceCode) || POBOX.test(`${a.address1 || ""} ${a.address2 || ""}`)) why.push("usps");
  if (!a.address1 || !a.zip || (a.countryCodeV2 === "US" && !/^\d{5}(-\d{4})?$/.test(String(a.zip).trim()))) why.push("address");
  if (items.some(i => i.stock != null && i.stock < 0)) why.push("stock");
  if (items.some(i => i.weight === 0)) why.push("weight");
  return why;
}

// First pass. Returns problems plus fulfillments that need their last carrier scan checked.
export function classify(orders, now = Date.now()) {
  const problems = [], needEvents = [], notShipped = { count: 0, byProduct: {}, oldest: [] }, onHold = { count: 0 }, waiting = [];
  for (const o of orders) {
    const tags = o.tags || [];
    if (!o.items.some(i => !notPhysical(i.title))) continue;
    const age = (now - Date.parse(o.createdAt)) / DAY;
    if (["UNFULFILLED", "PARTIALLY_FULFILLED", "ON_HOLD"].includes(o.displayFulfillmentStatus) && !["REFUNDED", "VOIDED"].includes(o.displayFinancialStatus)
      && !(tags.includes("original-merged") || tags.includes("sample-request"))) {
      const items = o.items.filter(i => !notPhysical(i.title) && (i.open == null || i.open > 0));
      if (items.length) waiting.push({ o: o.name, id: String(o.id).split("/").pop(), c: who(o), e: o.email || "", p: product({ items }), t: o.createdAt,
        s: (o.shippingAddress || {}).provinceCode || "", w: whyNot(o, items), pf: o.displayFulfillmentStatus === "PARTIALLY_FULFILLED" ? 1 : 0 });
    }
    if (o.displayFulfillmentStatus === "ON_HOLD") { onHold.count++; continue; }
    if (o.displayFulfillmentStatus === "UNFULFILLED") {
      if (age < 5 || tags.some(t => SKIP_TAGS.includes(t)) || o.items.some(i => /^pre ?order/i.test(i.title || ""))) continue;
      notShipped.count++;
      o.items.filter(i => !notPhysical(i.title)).forEach(i => { notShipped.byProduct[i.title] = (notShipped.byProduct[i.title] || 0) + (i.qty || 1); });
      notShipped.oldest.push({ ...base(o), days: Math.floor(age) });
      continue;
    }
    if (tags.includes("Delivered (UPS checked)")) continue; // UPS says delivered (api/upscheck.js), Shopify just never heard
    for (const f of o.fulfillments || []) {
      if (!f.trackingInfo?.length || f.displayStatus === "DELIVERED" || f.deliveredAt) continue;
      const made = Date.parse(f.createdAt), moved = f.inTransitAt ? Date.parse(f.inTransitAt) : null;
      const late = f.estimatedDeliveryAt && now - Date.parse(f.estimatedDeliveryAt) > 2 * DAY;
      const p = { ...base(o, f), fulfillmentId: f.id, labelAt: f.createdAt, firstScanAt: f.inTransitAt, eta: f.estimatedDeliveryAt };
      if (f.displayStatus === "FAILURE" || f.displayStatus === "NOT_DELIVERED") problems.push({ ...p, type: "failed", what: "Carrier couldn't deliver it", since: f.createdAt });
      else if (f.displayStatus === "ATTEMPTED_DELIVERY") problems.push({ ...p, type: "attempted", what: "Delivery attempt failed", since: f.createdAt });
      else if (!moved && now - made > 2 * DAY) problems.push({ ...p, type: "notscanned", what: `Label made ${Math.round((now - made) / 36e5)}h ago, carrier never scanned it`, since: f.createdAt });
      else if (moved && (now - moved > 5 * DAY || late)) needEvents.push(p);
    }
  }
  notShipped.oldest.sort((a, b) => b.days - a.days); notShipped.oldest = notShipped.oldest.slice(0, 50);
  waiting.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  return { problems, needEvents, notShipped, onHold, waiting };
}

export const eventsQuery = `query($ids:[ID!]!){ nodes(ids:$ids){ ... on Fulfillment { id displayStatus events(first: 1, reverse: true, sortKey: HAPPENED_AT) { nodes { status happenedAt city province } } } } }`;

// Second pass: with the last carrier scan, decide "no movement" vs "late" vs fine.
export function classifyMoving(p, last, now = Date.now()) {
  const at = last?.happenedAt ? Date.parse(last.happenedAt) : Date.parse(p.firstScanAt);
  const where = last ? [last.city, last.province].filter(Boolean).join(", ") : "";
  const day = new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
  if (last?.status === "FAILURE") return { ...p, type: "failed", what: "Carrier couldn't deliver it", since: last.happenedAt };
  if (last?.status === "ATTEMPTED_DELIVERY") return { ...p, type: "attempted", what: "Delivery attempt failed", since: last.happenedAt };
  if (last?.status === "DELAYED") return { ...p, type: "late", what: `Carrier reported a delay${where ? " in " + where : ""}`, since: last.happenedAt };
  if (now - at > 5 * DAY) return { ...p, type: "stuck", what: `Last scan ${day}${where ? " in " + where : ""}`, since: new Date(at).toISOString() };
  if (p.eta && now - Date.parse(p.eta) > 2 * DAY) return { ...p, type: "late", what: `Was due ${new Date(p.eta).toLocaleDateString("en-US", { month: "short", day: "numeric" })}, still moving`, since: p.eta };
  return null;
}
