// Create exchanges the way the team does in the returns portal (cothirtysix.return.richpanel.com): order number + ZIP,
// pick the items, the reason and the new size/color, submit. Richpanel then emails the customer the prepaid label itself.
// Same GraphQL calls the portal makes (captured Oct 30 on Julian Perez #132313). Exchanges only: refunds stay with the customer.
import crypto from "node:crypto";

const API = "https://returns-api.richpanel.com/graphql", STORE = "co361141";
const PRE_DISCOUNT_CREDIT = true; // Richpanel Returns > Exchange settings > preDiscountCredit (on for CO36)
const HEAD = { "content-type": "application/json", origin: "https://cothirtysix.return.richpanel.com", referer: "https://cothirtysix.return.richpanel.com/create" };

// Lookups retry when the portal is slow (Nov 5: "timeout of 5000ms exceeded" on #41780). Creating the return never retries.
async function gql(query, variables, token, tries = query.includes("createReturns") ? 1 : 3) {
  for (let i = 1; ; i++) {
    try { return await gqlOnce(query, variables, token); }
    catch (e) { if (i >= tries || !/timeout|timed out|ETIMEDOUT|ECONNRESET|502|503|504/i.test(e.message)) throw e; await new Promise(r => setTimeout(r, 1500 * i)); }
  }
}
async function gqlOnce(query, variables, token) {
  const r = await fetch(API, { method: "POST", headers: { ...HEAD, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ query, variables }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors?.length) throw new Error(`Portal: ${JSON.stringify(j.errors || j).slice(0, 300)}`);
  return j.data;
}

const Q = {
  auth: `mutation Authenticate($input: AuthRequest!) { authenticate(input: $input) { accessToken success } }`,
  search: `query SearchOrder($query: StoreOrderSearchQuery!) { searchStoreOrders(query: $query) { orders { id name } } }`,
  authOrder: `mutation AuthenticateOrder($input: OrderVerificationRequest!) { authenticateOrder(input: $input) { success accessToken message } }`,
  order: `query AuthenticateStoreOrder($query: StoreOrderAuthenticationQuery!) { authenticateStoreOrder(query: $query) { success message
    order { id name email shippingAddress { zip address1 address2 city country countryCode firstName lastName phone province provinceCode }
      bundles { id nativeBundleGroupId bundleInstances { _id components { _id variantId status } } }
      lineItems { id imageUrl title name fulfillmentId fulfillmentLineItemId price quantity locationId refundableQuantity sku unitPrice unitDiscount unitLineItemTax discountedUnitPrice originalUnitPrice
        variantId variantTitle bundleId bundleSource nativeBundleGroupId nativeBundleVariantId hasReturn isStandardFlowBlocked productDetails { id productType } }
      customer { email firstName id lastName phone } }
    customer { email firstName id lastName phone } } }`,
  policies: `query GetReturnPolicies($storeId: String!, $query: ReturnPolicyQuery) { getReturnPolicies(storeId: $storeId, query: $query) { data { _id name status exchange { enabled } } } }`,
  reasons: `query R($storeId: String!, $productType: String, $lang: String, $sku: String, $returnType: String) { returnReasonsNestedByProductType(storeId: $storeId, productType: $productType, lang: $lang, sku: $sku, returnType: $returnType) { _id title outcome children { _id title outcome children { _id title outcome } } } }`,
  variants: `query V($productId: String!, $storeId: String!, $storeType: StoreType!, $currencyCode: String) { getStoreProductVariants(query: {first: 250, productId: $productId, storeId: $storeId, storeType: $storeType, currencyCode: $currencyCode}) { variants { id title inventoryQuantity price image { url } } } }`,
  create: `mutation CreateReturns($returns: CreateReturnsSimple!) { createReturns(returns: $returns) { _id status statusPageUrl orderNumber total { amount refund } exchanges { id title price quantity } } }`
};

const norm = s => String(s || "").toLowerCase().replace(/\bgrey\b/g, "gray").replace(/\s+/g, " ").trim();
// The portal's line title is "Mock Neck T-Shirt - Navy / L" (variantTitle is often empty).
// Split at the LAST " - ": some product names have one too ("EVO™ Chinos - Relaxed fit - Navy / 34 / Tall 34\"", Nov 16 #137831).
const splitTitle = li => { const t = String(li.title || ""), v = li.variantTitle;
  if (v) return t.endsWith(` - ${v}`) ? [t.slice(0, -(v.length + 3)), v] : [t, v];
  const i = t.lastIndexOf(" - "); return i < 0 ? [t, ""] : [t.slice(0, i), t.slice(i + 3)]; };
const variantOf = li => splitTitle(li)[1];
const baseOf = li => splitTitle(li)[0];
const key = t => norm(t).replace(/t-?shirt|tee|shirt/g, "").replace(/crewneck/g, "crew neck").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
const sameProduct = (a, b) => key(a) === key(b);
// Navy = Dark Blue on the shirt being sent back too: the order says "Navy / L", the customer writes "Dark Blue / L" (Nov 30, #143587).
const sameVar = (a, b) => { const c = s => norm(s).replace(/^dark blue\b/, "navy"); if (c(a) === c(b)) return true;
  // Extra options (Dec 5, #165716: chinos are "Black / 36 / Regular 32\""; the customer just says "Black / 36"): match on the given parts.
  const pa = c(a).split(" / "), pb = c(b).split(" / "); return pb.length < pa.length && pb.every((x, i) => x === pa[i]); };
// The rest of the order variant's options beyond what was named ("Black / 36" on "Black / 36 / Regular 32\"" → " / Regular 32\"").
const extraOf = (full, given) => { const pf = String(full || "").split(" / "), n = String(given || "").split(" / ").length; return pf.length > n ? " / " + pf.slice(n).join(" / ") : ""; };
// As the portal prices the new shirt: pack (Shopify bundle) shirts at the pack's per-shirt price, others at the variant price
// (Nov 4: pack swaps priced at $48 made the portal ask the customer to pay the difference).
const exPrice = (li, to) => li.bundleSource === "SHOPIFY_NATIVE" && typeof li.originalUnitPrice === "number" && li.originalUnitPrice >= 0 ? Math.round((li.originalUnitPrice + Number.EPSILON) * 100) / 100 : Math.max(0, +to.price || 0);
const flat = list => list.flatMap(r => [r, ...flat(r.children || [])]);

// swaps: [{ product: "Mock Neck T-Shirt", from: "Black / S", to: "Black / M", qty: 3 }]   reason: "small" | "big" | "other"
// The product must match too (Nov 1: "White / L" matched a Crew Neck instead of the Mock Neck on #135643).
// Returns { ok, dryRun, payload?, returnId, name, statusPageUrl, items } or { ok:false, why }.
export async function createExchange({ orderNumber, zip, swaps, reason = "small", dryRun = false }) {
  const num = String(orderNumber).replace(/^#+/, ""), z = String(zip || "").trim().slice(0, 5);
  const t0 = (await gql(Q.auth, { input: { userType: "CUSTOMER" } })).authenticate?.accessToken;
  const hits = (await gql(Q.search, { query: { orderNumber: num, zipCode: z, storeId: STORE, storeType: "SHOPIFY" } }, t0)).searchStoreOrders?.orders || [];
  const found = hits.find(h => h.name === `#${num}`) || hits.find(h => !/^EXC-/i.test(h.name)); // never the EXC- exchange order
  if (!found) return { ok: false, why: "order not found in the returns portal (order number + ZIP)" };
  const t1 = (await gql(Q.authOrder, { input: { storeId: STORE, orderNumber: `#${num}`, zipCode: z } }, t0)).authenticateOrder?.accessToken;
  const a = (await gql(Q.order, { query: { orderId: String(found.id), zipCode: "", storeId: STORE, storeType: "SHOPIFY" } }, t1)).authenticateStoreOrder;
  const o = a?.order; if (!o) return { ok: false, why: a?.message || "order details not available" };
  const addr = o.shippingAddress || {};
  const pol = (await gql(Q.policies, { storeId: STORE, query: { status: "ENABLED", countryCode: addr.countryCode || "US", stateCode: addr.provinceCode || "" } }, t1)).getReturnPolicies?.data || [];
  const policy = pol.find(p => p.exchange?.enabled) || pol[0]; if (!policy) return { ok: false, why: "no return policy for this address" };

  // Bundle components, in order, so identical lines map to distinct components (as the portal does).
  const comps = {}; (o.bundles || []).forEach(b => (b.bundleInstances || []).forEach(inst => (inst.components || []).forEach(c => (comps[`${b.nativeBundleGroupId}|${c.variantId}`] ||= []).push({ instanceId: inst._id, componentId: c._id }))));
  // One entry per shirt, like the portal: a line with quantity 2 can give two entries (Nov 4: "2 x Black / XL" on one line was refused).
  const used = {}, lineItems = [], items = [];
  const uk = l => `${l.id}|${l.title}|${l.fulfillmentLineItemId || ""}`; // shirts from one pack share the pack's line id
  // Packs: the portal lists a 3 Pack as single shirts ("Mock Neck T-Shirt - Black / L" x2 + White / L). A size-only pack swap
  // ("Mock Neck 3 Pack, Black White / L → Black White / M") becomes the single shirts in that size, but only when every shirt of
  // that style and size on the order is part of the swap, so nothing else gets picked by mistake (Nov 4, Shaun #136851).
  const sizeOf = v => String(v || "").split(" / ").pop().trim(), colorOf = v => String(v || "").split(" / ").slice(0, -1).join(" / ");
  const packs = swaps.filter(sw => /\bpack\b/i.test(sw.product || "") && norm(colorOf(sw.from)) === norm(colorOf(sw.to)));
  if (packs.length) {
    const groups = {};
    for (const sw of packs) { const style = String(sw.product).replace(/\s*\d*\s*pack\b.*$/i, "").trim(), k = `${key(style)}|${sizeOf(sw.from)}|${sizeOf(sw.to)}`;
      (groups[k] ||= { style, from: sizeOf(sw.from), to: sizeOf(sw.to), n: 0 }).n += 3 * Math.max(1, +sw.qty || 1); }
    const singles = [];
    for (const g of Object.values(groups)) {
      const lines = o.lineItems.filter(l => key(baseOf(l)).startsWith(key(g.style)) && norm(sizeOf(variantOf(l))) === norm(g.from) && !l.hasReturn && !l.isStandardFlowBlocked);
      const have = lines.reduce((t, l) => t + (l.refundableQuantity ?? l.quantity), 0);
      if (have !== g.n) return { ok: false, why: `pack swap: ${g.n} shirts in ${g.from} expected, ${have} returnable on the order` };
      const byColor = {}; lines.forEach(l => { const c = colorOf(variantOf(l)); byColor[c] = (byColor[c] || 0) + (l.refundableQuantity ?? l.quantity); });
      Object.entries(byColor).forEach(([c, q]) => singles.push({ product: baseOf(lines[0]), from: `${c} / ${g.from}`, to: `${c} / ${g.to}`, qty: q }));
    }
    swaps = [...swaps.filter(sw => !packs.includes(sw)), ...singles];
  }
  for (const sw of swaps) {
    let need = Math.max(1, +sw.qty || 1);
    if (!sw.product) return { ok: false, why: "which item (style) wasn't specified" };
    const pool = o.lineItems.filter(l => sameProduct(baseOf(l), sw.product) && sameVar(variantOf(l), sw.from) && !l.hasReturn && !l.isStandardFlowBlocked)
      .flatMap(l => Array.from({ length: Math.max(0, (l.refundableQuantity ?? l.quantity) - (used[uk(l)] || 0)) }, () => l));
    // Named fewer options than the order has and more than one variant fits (e.g. two lengths): don't guess.
    if (new Set(pool.map(l => norm(variantOf(l)))).size > 1 && !pool.some(l => norm(variantOf(l)) === norm(sw.from)))
      return { ok: false, why: `"${sw.product} ${sw.from}" matches more than one item on this order (different lengths?)` };
    if (pool.length < need) {
      const all = o.lineItems.filter(l => sameProduct(baseOf(l), sw.product) && sameVar(variantOf(l), sw.from));
      const why = !all.length ? `"${sw.product} ${sw.from}" isn't on this order`
        : all.some(l => l.hasReturn) && !pool.length ? `"${sw.from}" already has a return/exchange set up on this order (maybe from another email by the same customer)`
        : !pool.length ? `the portal won't allow a return on "${sw.from}" (already refunded, or outside the return window)`
        : `only ${pool.length} returnable "${sw.from}" on the order (asked for ${need})`;
      return { ok: false, why };
    }
    for (const li of pool.slice(0, need)) {
      used[uk(li)] = (used[uk(li)] || 0) + 1;
      // Gift card +10% (David, Dec 14): the size they want is sold out, they take store credit instead; no new item.
      const credit = /^store[_ ]?credit$/i.test(String(sw.to || "").trim());
      const vs = credit ? [] : (await gql(Q.variants, { productId: String(li.productDetails?.id), storeId: STORE, storeType: "SHOPIFY", currencyCode: "USD" }, t1)).getStoreProductVariants?.variants || [];
      let to = credit ? { id: "", title: "Store credit", inventoryQuantity: 1 } : vs.find(v => norm(v.title) === norm(sw.to)) || vs.find(v => norm(v.title) === norm(sw.to + extraOf(variantOf(li), sw.from)));
      // Navy = Dark Blue (David, Nov 19): sold-out Navy ships from the Dark Blue SKU in the same size.
      if (!credit && to && !(to.inventoryQuantity > 0) && /^navy\b/i.test(sw.to)) to = vs.find(v => norm(v.title) === norm(sw.to.replace(/^navy/i, "Dark Blue")) && v.inventoryQuantity > 0) || to;
      if (!to) return { ok: false, why: `"${sw.to}" doesn't exist for ${li.title}` };
      if (!(to.inventoryQuantity > 0)) return { ok: false, why: `"${sw.to}" is out of stock`, outOfStock: true };
      const rs = flat((await gql(Q.reasons, { storeId: STORE, productType: li.productDetails?.productType || "", lang: "en", sku: li.sku, returnType: "standard" }, t1)).returnReasonsNestedByProductType || []);
      const want = reason === "big" ? /too (big|large)/i : reason === "small" ? /too small/i : /different item|didn.t fit/i;
      const rr = rs.find(r => want.test(r.title)) || rs.find(r => /didn.t fit/i.test(r.title)); if (!rr) return { ok: false, why: "no matching return reason" };
      // As the portal sends it: price = unitPrice (already after the discount, e.g. 48 - 4.80 = 43.20), plus the discount itself.
      let disc = +li.unitDiscount || 0, price = li.unitPrice != null ? +li.unitPrice : Math.round((+li.price - disc) * 100) / 100;
      // Pre-discount credit (store setting, portal update Nov 2026): on an exchange the discount is credited back up to the new item's price,
      // and the discount becomes 0, exactly like the portal's own math. Without it the portal says "Item prices have changed" (Nov 18).
      // The new shirt's price, as the portal sets it for "free" exchanges: what they paid + the discount (Nov 19: during the BF sale the
      // variant shows $38, so using the catalog price made the portal refuse "Item prices have changed" on #148604).
      const exP = Math.round(((li.unitPrice ?? li.price ?? 0) + (PRE_DISCOUNT_CREDIT ? (+li.unitDiscount || 0) : 0) + Number.EPSILON) * 100) / 100;
      if (PRE_DISCOUNT_CREDIT && disc > 0) { const up = Math.min(disc, Math.max(exP - price, 0)); price = Math.round((price + up) * 100) / 100; disc = 0; }
      const comp = li.nativeBundleGroupId ? (comps[`${li.nativeBundleGroupId}|${li.variantId}`] || []).shift() : null;
      lineItems.push({ name: li.name || li.title, locationId: li.locationId, lineItemId: li.id, discount: disc, price, tax: +li.unitLineItemTax || 0, sku: li.sku,
        imageUrl: li.imageUrl, quantity: 1, outcome: credit ? "STORE_CREDIT" : "EXCHANGE", fulfillmentId: li.fulfillmentId, reason: rr._id, comments: "", attachments: [], customerInputs: [], fulfillmentLineItemId: li.fulfillmentLineItemId,
        ...(li.bundleId ? { bundleId: li.bundleId, bundleSource: li.bundleSource, nativeBundleGroupId: li.nativeBundleGroupId, nativeBundleVariantId: li.nativeBundleVariantId } : {}),
        ...(comp ? { instanceId: comp.instanceId, componentId: comp.componentId } : {}),
        exchanges: credit ? [] : [{ lineItemId: li.id, exchangeToId: li.id, variantId: String(to.id).replace(/\D/g, ""), image: to.image?.url || li.imageUrl, price: exP, quantity: 1, title: `${baseOf(li)} - ${to.title}`, discount: disc, tax: 0 }] });
      items.push(`${baseOf(li)} ${variantOf(li)} → ${to.title}`);
    }
  }
  const c = o.customer || a.customer || {};
  const payload = { customer: { id: String(c.id || ""), email: c.email || o.email, name: [c.firstName || addr.firstName, c.lastName || addr.lastName].filter(Boolean).join(" "), phone: c.phone || addr.phone || "",
      address1: addr.address1 || "", address2: addr.address2 || "", city: addr.city || "", province: addr.province || "", provinceCode: addr.provinceCode || "", country: addr.country || "", countryCode: addr.countryCode || "", postalCode: addr.zip || z },
    lineItems, orderId: String(o.id), orderNumber: `#${num}`, store: { storeId: STORE, type: "SHOPIFY" }, type: "NORMAL_RETURN", policyId: policy._id, clientSubmissionId: crypto.randomUUID() };
  if (dryRun) return { ok: true, dryRun: true, items, policy: policy.name, payload };
  let made;
  try { made = (await gql(Q.create, { returns: payload }, t1)).createReturns; }
  catch (e) { if (/payment is required/i.test(e.message)) return { ok: false, why: "the portal wants the customer to pay a price difference (usually a pack or discounted order): set it up by hand" }; throw e; }
  return { ok: !!made?._id, returnId: made?._id, name: made?.orderNumber ? `${made.orderNumber}` : null, statusPageUrl: made?.statusPageUrl, items, total: made?.total };
}
