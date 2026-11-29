// Split orders (David, Nov 29: "a lot of orders got divided that need to be merged"; Bintiva can't auto-merge). Finds unshipped orders
// from the same customer to the same address, so they can be merged in SellerCloud before they print. Read-only.
import { shopify } from "./shopify.js";

export async function splitOrders({ days = 14, maxPages = 120, deadline = Date.now() + 45000 } = {}) {
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const rows = []; let after = null;
  for (let page = 0; page < maxPages && Date.now() < deadline; page++) {
    const j = await shopify(`query($a:String,$q:String){ orders(first: 100, after: $a, query: $q, sortKey: CREATED_AT) { pageInfo { hasNextPage endCursor } nodes { name createdAt email
      shippingAddress { address1 zip } } } }`, { a: after, q: `fulfillment_status:unfulfilled status:open created_at:>=${since}` });
    const c = j.data?.orders; if (!c) break;
    for (const o of c.nodes) { const a = o.shippingAddress || {}; if (!a.address1) continue;
      rows.push({ order: o.name, at: Date.parse(o.createdAt), key: `${String(o.email || "").toLowerCase()}|${String(a.address1).toLowerCase().replace(/[^a-z0-9]/g, "")}|${String(a.zip || "").slice(0, 5)}` }); }
    if (!c.pageInfo.hasNextPage) break; after = c.pageInfo.endCursor;
  }
  const groups = {}; for (const r of rows) (groups[r.key] ||= []).push(r);
  const splits = Object.values(groups).filter(g => g.length > 1).map(g => g.sort((a, b) => a.at - b.at)).map(g => ({ orders: g.map(x => x.order), minutesApart: Math.round((g[g.length - 1].at - g[0].at) / 6e4) }));
  return { scanned: rows.length, groups: splits.length, ordersInvolved: splits.reduce((t, g) => t + g.orders.length, 0), within1h: splits.filter(g => g.minutesApart <= 60).length, splits: splits.sort((a, b) => a.minutesApart - b.minutesApart) };
}
