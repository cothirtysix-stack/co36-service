// Service Hub actions. Every call is signed in (wrap). Writes to Shopify and Richpanel only happen when a person clicks.
import { draftTopic } from "../lib/topics.js";
import { wrap, putDoc, getDoc, db, init } from "../lib/server.js";
import { shopify, need } from "../lib/shopify.js";
import { recordDay } from "../lib/warehouseDays.js";
import { bulkQuery, parseBulk, classify, eventsQuery, classifyMoving } from "../lib/fix.js";
import { draftFor, loadTicket, isOp, isNoise, isAutoEmail } from "../lib/ella.js";
import { createExchange } from "../lib/portal.js";
import { swapRescueDraft } from "../lib/swaps.js";
import { draftQuestion } from "../lib/questions.js";
import { followUp } from "../lib/asks.js";

const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
const userErr = (label, errs) => { if (errs?.length) fail(`${label}: ${errs.map(e => e.message).join("; ")}`, 502); };
const scopeHint = (e, scope) => /access denied|ACCESS_DENIED|not approved|required access/i.test(String(e?.message || e))
  ? fail(`Shopify needs the "${scope}" permission for this. Add it to the CO36 HQ app in Shopify, then try again.`, 403) : e;

export async function scanStart() {
  const cur = await getDoc("svc_fix", "scan");
  if (cur?.status === "running" && Date.now() - cur.startedAt < 15 * 60e3) return cur;
  const since = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
  const j = await shopify(`mutation($q:String!){ bulkOperationRunQuery(query:$q){ bulkOperation { id status } userErrors { message } } }`, { q: bulkQuery(since) });
  userErr("Shopify scan", j.data?.bulkOperationRunQuery?.userErrors);
  const op = j.data?.bulkOperationRunQuery?.bulkOperation; if (!op) fail("Shopify didn't start the scan: " + JSON.stringify(j.errors || j).slice(0, 200), 502);
  const scan = { status: "running", id: op.id, startedAt: Date.now() };
  await putDoc("svc_fix", "scan", scan); return scan;
}

export async function scanCheck() {
  const cur = await getDoc("svc_fix", "scan"); if (!cur?.id) return { status: "idle" };
  if (cur.status !== "running") return cur;
  const j = await shopify(`query($id:ID!){ node(id:$id){ ... on BulkOperation { status url errorCode objectCount } } }`, { id: cur.id });
  const op = j.data?.node || {};
  if (op.status === "RUNNING" || op.status === "CREATED") return { ...cur, objects: Number(op.objectCount || 0) };
  if (op.status !== "COMPLETED") { const done = { ...cur, status: "failed", error: op.errorCode || op.status || "unknown" }; await putDoc("svc_fix", "scan", done); return done; }
  const text = op.url ? await (await fetch(op.url)).text() : "";
  const now = Date.now(), first = classify(parseBulk(text), now);
  // Last carrier scan for packages that have been moving too long (capped so one check stays fast).
  const check = first.needEvents.slice(0, 400), last = {};
  for (let i = 0; i < check.length; i += 100) {
    const r = await shopify(eventsQuery, { ids: check.slice(i, i + 100).map(p => p.fulfillmentId) });
    (r.data?.nodes || []).forEach(n => { if (n?.id) last[n.id] = n.events?.nodes?.[0] || null; });
  }
  const moving = check.map(p => classifyMoving(p, last[p.fulfillmentId], now)).filter(Boolean);
  // Merged orders share one package, so keep one row per tracking number.
  const seen = new Set(), problems = [...first.problems, ...moving].sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
    .filter(p => !p.tracking || (!seen.has(p.tracking) && seen.add(p.tracking)));
  await putDoc("svc_fix", "latest", { at: now, problems, notShipped: first.notShipped, onHold: first.onHold, waiting: first.waiting, unchecked: Math.max(0, first.needEvents.length - check.length) });
  const done = { ...cur, status: "done", finishedAt: now }; await putDoc("svc_fix", "scan", done);
  await recordDay(await getDoc("svc_fix", "latest")).catch(() => null); return done;
}

// Reply in the customer's Richpanel thread (an email reply to them).
async function reply({ ticketId, number, body, close }) {
  // Nov 26: some cards only have the conversation number; look the conversation up by it.
  if (!ticketId && number) ticketId = (await loadTicket(String(number).replace(/\D/g, "")).catch(() => null))?.id;
  if (!ticketId || !String(body || "").trim()) fail("Missing conversation or message");
  if (/\{\{LABEL_LINK\}\}/.test(body)) fail("This reply needs the exchange to be set up first. Let Ella send it, or replace {{LABEL_LINK}}.");
  const r = await fetch(`https://api.richpanel.com/v1/tickets/${encodeURIComponent(ticketId)}`, { method: "PUT",
    headers: { "content-type": "application/json", "x-richpanel-key": need("RICHPANEL_API_KEY") },
    body: JSON.stringify({ ticket: { ...(close ? { status: "CLOSED" } : {}), comment: { body: String(body), sender_type: "operator", public: true, author_id: process.env.RICHPANEL_AUTHOR_ID || "operator" } } }) });
  if (!r.ok) fail(`Richpanel ${r.status}: ${(await r.text()).slice(0, 200)}`, 502);
  return { ok: true };
}

async function giftCard({ amount, order, note }) {
  const v = Number(amount); if (![15, 25, 50].includes(v)) fail("Gift cards are $15, $25 or $50");
  const m = `mutation($i:GiftCardCreateInput!){ giftCardCreate(input:$i){ giftCard { id } giftCardCode userErrors { message } } }`;
  const noteText = `Service Hub · ${order || ""} · ${note || "made right"}`.slice(0, 250);
  // Newer API versions take initialAmount (money); older ones take initialValue.
  let j = await shopify(m, { i: { initialAmount: { amount: String(v), currencyCode: "USD" }, note: noteText } }).catch(e => { throw scopeHint(e, "write_gift_cards"); });
  if (j.errors && /initialAmount/.test(JSON.stringify(j.errors))) j = await shopify(m, { i: { initialValue: String(v), note: noteText } });
  if (j.errors) throw scopeHint(new Error(JSON.stringify(j.errors)), "write_gift_cards");
  userErr("Gift card", j.data?.giftCardCreate?.userErrors);
  return { id: j.data.giftCardCreate.giftCard.id, code: j.data.giftCardCreate.giftCardCode, amount: v };
}

// $0 replacement order, linked to the original. One free reship per order unless a manager overrides.
async function reship({ order, override }) {
  if (!/^#?\d+$/.test(String(order || ""))) fail("Which order?");
  const name = "#" + String(order).replace(/^#/, "");
  const prior = await shopify(`query($q:String){ orders(first:1, query:$q){ nodes { name } } }`, { q: `tag:'Reship of ${name}'` });
  if (prior.data?.orders?.nodes?.length && !override) fail(`${name} was already reshipped (${prior.data.orders.nodes[0].name}). A manager has to OK a second one.`, 409);
  const o = (await shopify(`query($q:String){ orders(first:1, query:$q){ nodes { id name email customer { id }
    shippingAddress { firstName lastName company address1 address2 city provinceCode countryCodeV2 zip phone }
    lineItems(first:50){ nodes { quantity title variant { id } } } } } }`, { q: `name:${name}` })).data?.orders?.nodes?.[0];
  if (!o) fail(`Couldn't find ${name} in Shopify`, 404);
  const a = o.shippingAddress; if (!a) fail(`${name} has no shipping address Shopify will share. The app may need customer-data access.`, 403);
  const lineItems = o.lineItems.nodes.filter(l => l.variant?.id && !/protection|gift ?card/i.test(l.title)).map(l => ({ variantId: l.variant.id, quantity: l.quantity }));
  if (!lineItems.length) fail(`${name} has nothing physical to reship`);
  const input = { email: o.email, ...(o.customer?.id ? { purchasingEntity: { customerId: o.customer.id } } : {}),
    shippingAddress: { firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2, city: a.city, provinceCode: a.provinceCode, countryCode: a.countryCodeV2, zip: a.zip, phone: a.phone },
    lineItems, appliedDiscount: { valueType: "PERCENTAGE", value: 100, title: "Reship" },
    shippingLine: { title: "Express (reship)", priceWithCurrency: { amount: "0", currencyCode: "USD" } },
    tags: ["Reship", `Reship of ${name}`], note: `Free reship of ${name} from the Service Hub.` };
  const d = await shopify(`mutation($i:DraftOrderInput!){ draftOrderCreate(input:$i){ draftOrder { id } userErrors { message } } }`, { i: input }).catch(e => { throw scopeHint(e, "write_draft_orders"); });
  if (d.errors) throw scopeHint(new Error(JSON.stringify(d.errors)), "write_draft_orders");
  userErr("Reship", d.data?.draftOrderCreate?.userErrors);
  const c = await shopify(`mutation($id:ID!){ draftOrderComplete(id:$id){ draftOrder { order { id name } } userErrors { message } } }`, { id: d.data.draftOrderCreate.draftOrder.id });
  userErr("Reship", c.data?.draftOrderComplete?.userErrors);
  const made = c.data?.draftOrderComplete?.draftOrder?.order;
  await shopify(`mutation($id:ID!,$t:[String!]!){ tagsAdd(id:$id, tags:$t){ userErrors { message } } }`, { id: o.id, t: ["Reshipped", `Reshipped as ${made?.name}`] }).catch(() => {});
  return { order: made?.name, orderId: made?.id };
}

// Rewrite Ella's draft, optionally with an instruction ("offer store credit", "shorter").
async function redraft({ id, note }) {
  const ret = await getDoc("svc_returns", String(id || ""));
  if (!ret) fail("Not found", 404);
  const t = ret.number ? await loadTicket(ret.number) : null;
  const comments = t?.comments || [];
  const last = comments.filter(c => !isOp(c)).pop();
  await putDoc("svc_returns", id, { status: "drafting" }, true);
  await draftFor(id, { who: ret.customer, mail: ret.email, subject: ret.subject, message: String(last?.plain_body || last?.body || ret.message || ""), comments, note: String(note || "").slice(0, 300) });
  return { ok: true };
}

// Richpanel Returns (read): field list for building the board, and a page of returns.
async function returnsGql(query, variables) {
  const r = await fetch("https://returns-api.richpanel.com/graphql", { method: "POST",
    headers: { "content-type": "application/json", "x-api-key": need("RICHPANEL_RETURNS_API_KEY") }, body: JSON.stringify({ query, variables }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) fail(`Returns ${r.status}: ${JSON.stringify(j.errors || j).slice(0, 300)}`, 502);
  return j.data;
}
async function returnsSchema({ type }) {
  const d = await returnsGql(`query($t:String!){ __type(name:$t){ name fields { name type { name kind ofType { name kind ofType { name kind } } } } inputFields { name type { name kind ofType { name } } } enumValues { name } } }`, { t: String(type || "ReturnsListResponse") });
  return d.__type;
}
async function returnsList({ statuses, startDate, endDate, limit = 100, skip = 0, fields }) {
  const f = String(fields || "_id name status createdAt orderNumber outcome customer { name email }");
  if (/[^A-Za-z0-9_{}\s]/.test(f)) fail("bad fields");
  const d = await returnsGql(`query($q: ReturnsQueryInput){ getAllReturns(query: $q){ returns { ${f} } count { OPEN MANUAL_REVIEW PENDING_LABEL_GENERATION PROCESSED CANCELLED } } }`,
    { q: { ...(statuses ? { statuses } : {}), ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}), limit: Math.min(+limit || 100, 200), skip: +skip || 0 } });
  return d.getAllReturns;
}

// Order count and lifetime spend for a few customers (VIP = 5+ orders or $500+ spent).
async function customers({ emails }) {
  const list = [...new Set((emails || []).map(e => String(e || "").trim().toLowerCase()).filter(e => /^[^\s@]+@[^\s@]+$/.test(e)))].slice(0, 50);
  const out = {};
  for (let i = 0; i < list.length; i += 10) {
    const chunk = list.slice(i, i + 10);
    const j = await shopify(`query($q:String){ customers(first: 20, query: $q){ nodes { email numberOfOrders amountSpent { amount } lastOrder { name createdAt } } } }`,
      { q: chunk.map(e => `email:${e}`).join(" OR ") });
    (j.data?.customers?.nodes || []).forEach(c => { const e = String(c.email || "").toLowerCase(); if (!e) return;
      const orders = Number(c.numberOfOrders || 0), spent = Number(c.amountSpent?.amount || 0);
      out[e] = { orders, spent, vip: orders >= 5 || spent >= 500, lastOrder: c.lastOrder?.name || null, lastOrderAt: c.lastOrder?.createdAt || null }; });
  }
  return out;
}

// Today's 10 VIPs (David, Nov 10): 5+ orders or $500+ spent, not checked in on for 60+ days. Same 10 all day (saved per day).
async function vips() {
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }), saved = await getDoc("svc_meta", `vips-${day}`);
  if (saved?.list) return { day, list: saved.list };
  const all = []; let after = null;
  for (let page = 0; page < 6; page++) {
    const j = await shopify(`query($a:String){ customers(first: 250, after: $a, query: "orders_count:>4 OR total_spent:>499"){ nodes { id displayName email numberOfOrders amountSpent { amount } lastOrder { name createdAt } } pageInfo { hasNextPage endCursor } } }`, { a: after });
    const c = j.data?.customers; (c?.nodes || []).forEach(n => all.push(n)); if (!c?.pageInfo?.hasNextPage) break; after = c.pageInfo.endCursor;
  }
  const cutoff = Date.now() - 60 * 864e5, pick = [];
  const hash = t => { let h = 0; for (const ch of t) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };
  for (const c of all.filter(c => c.email).sort((a, b) => hash(day + a.id) - hash(day + b.id))) {
    const v = await getDoc("svc_vip", String(c.id).split("/").pop()); if (v?.checkedAt > cutoff) continue;
    pick.push({ id: String(c.id).split("/").pop(), name: c.displayName, email: c.email, orders: +c.numberOfOrders || 0, spent: +c.amountSpent?.amount || 0,
      lastOrder: c.lastOrder?.name || null, lastOrderAt: c.lastOrder?.createdAt || null, lastCheckIn: v?.checkedAt || null });
    if (pick.length >= 10) break;
  }
  await putDoc("svc_meta", `vips-${day}`, { list: pick, at: Date.now(), pool: all.length });
  return { day, list: pick, pool: all.length };
}

// A personal check-in note for one VIP, from David (Nov 10). Facts only: their orders and past conversations with us. Nothing is sent.
async function vipDraft({ id, refresh }) {
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const had = await getDoc("svc_vipdraft", String(id)); if (had?.day === day && had.body && !refresh) return had;
  const j = await shopify(`query($id:ID!){ customer(id:$id){ displayName firstName email createdAt numberOfOrders
    orders(first: 6, reverse: true){ nodes { name createdAt returnStatus displayFinancialStatus lineItems(first: 10){ nodes { title variantTitle quantity } } } } } }`, { id: `gid://shopify/Customer/${String(id).replace(/\D/g, "")}` });
  const c = j.data?.customer; if (!c) fail("Customer not found in Shopify");
  await init();
  const mail = String(c.email || "").toLowerCase();
  const talks = mail ? (await db()`select data from hub.docs where coll = 'svc_inbox' and not deleted and lower(data->>'email') = ${mail} order by seq desc limit 5`).map(r => r.data) : [];
  const rets = mail ? (await db()`select data from hub.docs where coll = 'svc_returns' and not deleted and lower(data->>'email') = ${mail} order by seq desc limit 5`).map(r => r.data) : [];
  const facts = [
    `Name: ${c.firstName || c.displayName}`, `Customer since: ${String(c.createdAt).slice(0, 10)}`, `Orders: ${c.numberOfOrders}`,
    ...(c.orders?.nodes || []).map(o => `- ${o.name} on ${String(o.createdAt).slice(0, 10)}${o.returnStatus && o.returnStatus !== "NO_RETURN" ? ` [return: ${o.returnStatus.toLowerCase().replace(/_/g, " ")}]` : ""}${/REFUND/.test(o.displayFinancialStatus || "") ? ` [${o.displayFinancialStatus.toLowerCase().replace(/_/g, " ")}]` : ""}: ${(o.lineItems?.nodes || []).filter(l => !/protection|insurance/i.test(l.title)).map(l => `${l.quantity}x ${l.title}${l.variantTitle ? " (" + l.variantTitle + ")" : ""}`).join(", ")}`),
    ...talks.map(t => `- Past email to us (${t.mood || "neutral"}): ${t.summary || t.quote || ""}`),
    ...rets.map(r => `- ${r.intent === "exchange" ? "Exchange" : "Return"} request: ${String(r.plan || r.message || "").slice(0, 140)}`)
  ].join("\n");
  const prompt = `Write a short personal check-in email from David, the founder of CO36 (a men's clothing brand), to one of our best customers.
Goal: make him feel valued and remembered, like a personal note from the founder. NOT marketing.
Rules:
- 40 to 80 words. Warm, simple, human. Sound like David wrote it himself.
- Use ONLY the facts below. Mention one specific, real thing (what he bought, how long he's been with us, an exchange we did). Never invent anything.
- No selling: no discounts, no new products, no links, no "shop now". Don't mention how much he spent or order counts as numbers.
- TWO KINDS OF NOTE (David, Nov 10):
  - HISTORY: if the facts show a past email with us, a return, exchange, refund or problem, build the note around it naturally ("Hope the exchange to the Medium worked out", "I saw the wait on your last order, sorry again"). Kind and brief, never dwell.
  - NO HISTORY: if there is nothing but orders, it's a simple check-in about what he bought ("How are the Mock Necks holding up?"). Don't invent a reason.
- End with one genuine, easy question (how the shirts are holding up, how the fit has been), so he feels free to reply.
- Never mention AI, automation, or that he was picked from a list.
- Start with "Hi ${(c.firstName || String(c.displayName || "").split(" ")[0] || "there").replace(/[^\p{L}' -]/gu, "")},". Sign off exactly:\nDavid\nFounder, CO36
Facts:
${facts}
Answer with the email only.`;
  const key = process.env.ANTHROPIC_API_KEY; if (!key) fail("ANTHROPIC_API_KEY missing");
  const r = await fetch("https://api.anthropic.com/v1/messages", { signal: AbortSignal.timeout(40000), method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5", max_tokens: 2000, messages: [{ role: "user", content: prompt }] }) });
  const out = await r.json().catch(() => ({})); if (!r.ok) fail(out.error?.message || `Claude ${r.status}`, 502);
  const body = (out.content || []).map(b => b.text || "").join("").trim(); if (!body) fail("No draft came back, try again", 502);
  const doc = { day, body, at: Date.now(), email: c.email, name: c.displayName };
  await putDoc("svc_vipdraft", String(id), doc); return doc;
}

// Refunds to check (David, Nov 14): every scanned return whose outcome is a refund but Richpanel hasn't processed it,
// with what Shopify says was refunded, as a CSV the team can go through one by one. Read only: nothing is refunded here.
export async function refundsCsv() {
  const all = [];
  for (let skip = 0; skip < 4000; skip += 200) {
    const d = await returnsGql(`query($q: ReturnsQueryInput){ getAllReturns(query: $q){ returns { name status orderNumber outcome qcCompletedAt createdAt customer { name email } total { amount } statusPageUrl } } }`,
      { q: { startDate: new Date(Date.now() - 150 * 864e5).toISOString(), limit: 200, skip } });
    const rs = d?.getAllReturns?.returns || []; all.push(...rs); if (rs.length < 200) break;
  }
  const todo = all.filter(r => r.outcome === "REFUND" && r.qcCompletedAt && !/PROCESSED|CANCELLED|REJECTED|EXPIRED/.test(r.status || ""));
  const refunded = {};
  for (let i = 0; i < todo.length; i += 40) {
    const chunk = todo.slice(i, i + 40), q = chunk.map(r => `name:${String(r.orderNumber).replace(/\D/g, "")}`).join(" OR ");
    const j = await shopify(`query($q:String){ orders(first: 50, query: $q){ nodes { name displayFinancialStatus totalRefundedSet { shopMoney { amount } } } } }`, { q });
    (j.data?.orders?.nodes || []).forEach(o => { refunded[o.name] = { amt: +o.totalRefundedSet.shopMoney.amount || 0, fin: o.displayFinancialStatus }; });
  }
  const ms = v => (typeof v === "number" ? v : Date.parse(v) || +v || 0);
  const rows = todo.map(r => { const sh = refunded[r.orderNumber] || {}, at = ms(r.qcCompletedAt), owe = +r.total?.amount || 0;
    return { order: r.orderNumber, ret: r.name, who: r.customer?.name || "", email: r.customer?.email || "", scanned: at ? new Date(at).toISOString().slice(0, 10) : "",
      days: at ? Math.floor((Date.now() - at) / 864e5) : "", amount: owe.toFixed(2), rpStatus: r.status, shopRefunded: (sh.amt || 0).toFixed(2), shopStatus: sh.fin || "",
      verdict: (sh.amt || 0) >= owe * 0.9 && owe > 0 ? "Refunded in Shopify already: mark processed in Richpanel" : (sh.amt || 0) > 0 ? "Partly refunded: check" : "OWED: refund in Richpanel Returns", link: r.statusPageUrl || "" }; })
    .sort((a, b) => (b.days || 0) - (a.days || 0));
  const head = ["Order", "Return ID", "Customer", "Email", "Scanned on", "Days waiting", "Refund amount", "Richpanel status", "Refunded in Shopify", "Shopify status", "What to do", "Return page"];
  const esc = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = [head.map(esc).join(","), ...rows.map(r => [r.order, r.ret, r.who, r.email, r.scanned, r.days, r.amount, r.rpStatus, r.shopRefunded, r.shopStatus, r.verdict, r.link].map(esc).join(","))].join("\n");
  const owed = rows.filter(r => r.verdict.startsWith("OWED"));
  return { csv, total: rows.length, owed: owed.length, owedAmount: Math.round(owed.reduce((t, r) => t + +r.amount, 0)), already: rows.filter(r => r.verdict.startsWith("Refunded")).length, partly: rows.filter(r => r.verdict.startsWith("Partly")).length };
}

// Waiting for a refund (David, Dec 14): every return that was scanned in, the customer chose a refund, and it isn't refunded yet.
// For each: exactly which items came back (Shopify return lines), whether that's the whole order or only part of it, what Shopify
// already refunded, and whether Ella's "another size?" email went out. Read only: nothing is refunded here.
const PROTECT = /protection|insurance|shipping/i;
async function refundsWaiting() {
  const all = [];
  for (let skip = 0; skip < 3000; skip += 200) {
    const d = await returnsGql(`query($q: ReturnsQueryInput){ getAllReturns(query: $q){ returns { name status orderNumber outcome qcCompletedAt customer { name email } total { amount refund } statusPageUrl } } }`,
      { q: { statuses: ["QC_DONE"], limit: 200, skip } });
    const rs = d?.getAllReturns?.returns || []; all.push(...rs); if (rs.length < 200) break;
  }
  const ms = v => (typeof v === "number" ? v : Date.parse(v) || +v || 0);
  const todo = all.filter(r => r.outcome === "REFUND" && r.qcCompletedAt);
  const shop = {}; let noRet = false, shopErr = "";
  for (let i = 0; i < todo.length; i += 10) { // small batches: 25 orders x 30 lines went over Shopify's query cost limit
    const q = todo.slice(i, i + 10).map(r => `name:${String(r.orderNumber).replace(/\D/g, "")}`).join(" OR ");
    const base = `name legacyResourceId totalPriceSet { shopMoney { amount } } totalRefundedSet { shopMoney { amount } } lineItems(first: 15) { nodes { name quantity originalUnitPriceSet { shopMoney { amount } } } }`;
    const withRet = `returns(first: 5) { nodes { name returnLineItems(first: 10) { nodes { quantity ... on ReturnLineItem { fulfillmentLineItem { lineItem { name } } } } } } }`;
    let j = noRet ? null : await shopify(`query($q:String){ orders(first: 12, query: $q){ nodes { ${base} ${withRet} } } }`, { q });
    if (!j?.data?.orders) { // the hub's Shopify key may not be allowed to read returns: still get refunds + items
      if (j?.errors) { noRet = true; shopErr = JSON.stringify(j.errors).slice(0, 200); }
      j = await shopify(`query($q:String){ orders(first: 12, query: $q){ nodes { ${base} } } }`, { q });
      if (j.errors && !j.data?.orders) shopErr = JSON.stringify(j.errors).slice(0, 200);
    }
    (j.data?.orders?.nodes || []).forEach(o => { shop[o.name] = o; });
  }
  await init();
  const ella = {};
  (await db()`select data from hub.docs where coll = 'svc_returns' and not deleted and id like 'qc-%' and data->>'stage' = 'after_qc'`)
    .forEach(({ data: d }) => { if (d.returnName) ella[d.returnName] = d; });
  // Michelle's check-offs (Dec 14): refunded by hand → gone from the list.
  const doneRows = await db()`select id from hub.docs where coll = 'svc_refunds' and not deleted and data->>'doneAt' is not null`, ticked = new Set(doneRows.map(x => x.id));
  const store = String(process.env.SHOPIFY_STORE || "").replace(/^https?:\/\//, "").replace(/\.myshopify\.com.*$/, "");
  const rows = todo.map(r => {
    const o = shop[r.orderNumber] || {}, at = ms(r.qcCompletedAt), owe = Math.round((+r.total?.amount || 0) * 100) / 100;
    const ret = (o.returns?.nodes || []).find(x => x.name === r.name) || (o.returns?.nodes || [])[0];
    const back = (ret?.returnLineItems?.nodes || []).map(x => ({ name: x.fulfillmentLineItem?.lineItem?.name || "Item", qty: x.quantity || 1 }));
    const goods = (o.lineItems?.nodes || []).filter(l => !PROTECT.test(l.name));
    const bought = goods.reduce((t, l) => t + (l.quantity || 0), 0);
    const backQty = back.reduce((t, x) => t + x.qty, 0);
    const refunded = +o.totalRefundedSet?.shopMoney?.amount || 0, e = ella[r.name] || {};
    // Partial: fewer items came back than were bought; without return lines, the refund is clearly less than the order's goods.
    const goodsValue = goods.reduce((t, l) => t + (l.quantity || 0) * (+l.originalUnitPriceSet?.shopMoney?.amount || 0), 0);
    const partial = backQty > 0 ? backQty < bought : bought > 1 && goodsValue > 0 && owe < goodsValue * 0.8;
    const offer = e.nudgedAt ? `Size email + follow-up sent (${new Date(e.nudgedAt).toISOString().slice(5, 10)})` : e.status === "sent" ? `Size email sent ${new Date(e.sentAt).toISOString().slice(5, 10)}` : e.sarahAt ? `No size email (${e.autoSkipped || "skipped"})` : e.status === "draft" ? "Size email drafted, not sent" : "No size email";
    // Ella is still asking (her after-scan note or follow-up is out, no answer yet): not on the refund list yet (David, Dec 14).
    const asking = e.status === "sent" && !e.refundNotifiedAt;
    const verdict = ticked.has(r.name) ? "done" : asking ? "asking" : !o.name ? "unchecked" : refunded >= owe * 0.95 && owe > 0 ? "done" : refunded > 0 ? "partly" : "owed"; // unchecked: the hub's Shopify key can't see orders older than 60 days
    return { order: r.orderNumber, ret: r.name, who: r.customer?.name || "", email: r.customer?.email || "", qcAt: at, days: at ? Math.floor((Date.now() - at) / 864e5) : 0,
      amount: owe, refunded, partial, back, bought, backQty, offer, verdict, page: r.statusPageUrl || "",
      shopUrl: o.legacyResourceId && store ? `https://admin.shopify.com/store/${store}/orders/${o.legacyResourceId}` : "" };
  }).sort((a, b) => b.days - a.days);
  const owed = rows.filter(r => r.verdict === "owed" || r.verdict === "partly");
  return { rows, noReturnLines: noRet, shopErr, unchecked: rows.filter(r => r.verdict === "unchecked").length, asking: rows.filter(r => r.verdict === "asking").length, owed: owed.length, owedAmount: Math.round(owed.reduce((t, r) => t + r.amount - (r.verdict === "partly" ? r.refunded : 0), 0) * 100) / 100, at: Date.now() };
}

// Lost saves (David, Dec 14: "can you get these now"): customers who said yes to a swap, then a teammate took over and the
// exchange was never set up. Ella re-reads each thread and drafts one honest follow-up into svc_swaps. Nothing is sent here;
// swapRescueSend sends one only when David has said send (and sets up the exchange first if Ella planned one).
// Temporary (Dec 14): ask the Returns API which mutations exist (its error messages suggest names). David only, read-style.
async function returnsAsk({ q }, who) {
  if (who?.role === "member") fail("David only");
  if (!/^\s*(mutation|query)\s*\{[\s\S]{0,400}\}\s*$/.test(String(q || ""))) fail("bad query");
  const r = await fetch("https://returns-api.richpanel.com/graphql", { method: "POST", headers: { "content-type": "application/json", "x-api-key": need("RICHPANEL_RETURNS_API_KEY") }, body: JSON.stringify({ query: q }) });
  return { status: r.status, body: (await r.text()).slice(0, 1500) };
}
// Catch-up (David, Dec 14: "go back and catch up and clean up on everything… even if someone from the team spoke to them").
// Every return/exchange conversation of the last 50 days that isn't settled: re-read the real Richpanel thread.
// - our side (Ella or a teammate) spoke last → it was answered: take it off "Just asked".
// - the customer spoke last on email → Ella rewrites with the whole thread (the minute job redrafts "error" rows, then the
//   normal send checks apply: clean replies go out, real problems go to the team).
// dry: count only, change nothing.
async function catchUp({ dry = true, after = "" }, who) {
  if (who?.role === "member") fail("David only");
  await init();
  const rows = await db()`select id, data from hub.docs where coll = 'svc_returns' and not deleted and id like 'n%' and id > ${String(after)}
    and data->>'intent' in ('return', 'exchange') and coalesce((data->>'receivedAt')::bigint, 0) > ${Date.now() - 50 * 864e5}
    and (data->>'status' <> 'sent' or data->>'sarahAt' is not null) and data->>'catchUpAt' is null and data->>'exchangeMade' is null
    order by id limit 12`;
  const out = { answered: 0, redraft: 0, notEmail: 0, missing: 0, missingNums: [], redraftNums: [], last: rows.length ? rows[rows.length - 1].id : null, done: rows.length < 12 };
  for (const { id, data: r } of rows) {
    const t = r.number ? await loadTicket(r.number).catch(() => null) : null;
    if (!t && out.missing >= 3 && !out.answered && !out.redraft) { out.stopped = "Richpanel isn't answering: stopped"; break; }
    if (!t) { out.missing++; out.missingNums.push(r.number); if (!dry) await putDoc("svc_returns", id, { catchUpAt: Date.now(), catchUp: "conversation not found" }, true); continue; }
    const real = (t.comments || []).filter(c => !isNoise(c) && !isAutoEmail(c)), last = real[real.length - 1];
    const ch = String(t.via?.channel || t.channel || t.source || r.channel || "");
    if (!last || isOp(last)) { out.answered++; if (!dry) await putDoc("svc_returns", id, { catchUpAt: Date.now(), catchUp: "answered", sarahAt: r.sarahAt || Date.now(), autoSkipped: r.autoSkipped || "answered (catch-up check)" }, true); }
    else if (!/email|gmail/i.test(ch) || /comment|facebook|instagram|social|messenger|dm/i.test(ch)) { out.notEmail++; if (!dry) await putDoc("svc_returns", id, { catchUpAt: Date.now(), catchUp: "not email" }, true); }
    else { out.redraft++; out.redraftNums.push(r.number); if (!dry) await putDoc("svc_returns", id, { catchUpAt: Date.now(), catchUp: "redraft", status: "error", error: "catch-up: customer still waiting, rewrite with the whole thread",
      sarahAt: null, answeredBy: null, autoSkipped: null, handedAt: null, retry2At: null, retryNotBefore: null, loadFails: 0, flags: [], exchangeTriedAt: null, exchangeError: null, redo5: null, releasedAt: null, lastAt: Date.now() }, true); }
    await new Promise(z => setTimeout(z, 1500)); // gentle on Richpanel (Dec 14: 2/s got refused)
  }
  return out;
}
// Dec 14 (David): draft the "next size instead?" ask for scanned returns on the refund list that never got one. Held (flag
// backfill_hold) until David says send.
async function afterQcBackfill({ names = [] }, who) {
  if (who?.role === "member") fail("David only");
  const { pollAfterQc } = await import("../lib/afterqc.js");
  return pollAfterQc({ names: names.map(String).slice(0, 400), max: 3 });
}
async function refundTick({ ret }, who) {
  if (!ret) fail("Missing return");
  // Dec 14 (David): a checkbox, not a one-way button; unticking undoes a mistaken click.
  if (arguments[0].undo) { await putDoc("svc_refunds", String(ret).slice(0, 80), { doneAt: null, undoneAt: Date.now(), undoneBy: who?.email || "" }, true); return { ok: true }; }
  await putDoc("svc_refunds", String(ret).slice(0, 80), { doneAt: Date.now(), by: who?.email || "" }, true); return { ok: true };
}
async function swapRescueSend({ id }, who) {
  if (who?.role === "member") fail("Only David can send these.");
  const s = await getDoc("svc_swaps", String(id)); if (!s || s.status !== "draft" || !s.draft) fail("Nothing to send");
  let body = s.draft;
  if (/\{\{LABEL_LINK\}\}/.test(body)) {
    if (!s.exchange) fail("Draft has a label placeholder but no exchange");
    const ex = await createExchange({ orderNumber: s.exchange.order, zip: s.exchange.zip, swaps: s.exchange.swaps, reason: s.exchange.reason }).catch(e => ({ ok: false, why: String(e.message || e) }));
    if (!ex.ok) { await putDoc("svc_swaps", String(id), { exchangeError: ex.why || "failed" }, true); fail("Exchange didn't go through: " + (ex.why || "failed")); }
    body = body.replace(/\{\{LABEL_LINK\}\}/g, ex.statusPageUrl);
    await putDoc("svc_returns", String(id), { exchangeMade: { returnId: ex.returnId, url: ex.statusPageUrl, items: ex.items }, savedAt: Date.now(), savedVerified: "Ella rescue Dec 14" }, true);
  }
  await reply({ ticketId: s.ticketId, body });
  await putDoc("svc_swaps", String(id), { status: "sent", sentAt: Date.now(), sentText: body }, true);
  return { ok: true };
}

// Training page (David, Nov 15): David's note teaches Ella for every future reply; on a question it also rewrites that draft now.
async function teach({ kind, id, note }, who) {
  note = String(note || "").trim().slice(0, 1500); if (!note || !id) fail("Write what Ella should do");
  const coll = kind === "backfire" ? "svc_backfire" : kind === "topic" ? "svc_topics" : "svc_questions", d = await getDoc(coll, String(id)); if (!d) fail("Not found");
  await putDoc("svc_teach", `t-${Date.now().toString(36)}`, { note, kind, ref: id, context: String(d.message || d.customer || "").slice(0, 300), by: who?.email || "", at: Date.now() });
  if (kind === "backfire") { await putDoc(coll, String(id), { reviewedAt: Date.now(), lesson: note }, true); return { ok: true }; }
  await putDoc(coll, String(id), { status: "drafting", teachings: [...(d.teachings || []), { note, at: Date.now() }].slice(-5) }, true);
  if (kind === "topic") await draftTopic(String(id), note); // Inbox page: rewrite this card with the note (never sent)
  else await draftQuestion(String(id), { who: d.customer, mail: d.email, subject: d.subject, message: d.message || "", history: d.history || [], note });
  return { ok: true, doc: await getDoc(coll, String(id)) };
}

// "Needs Michelle" (prep): Michelle tells Ella what happened; Ella drafts the follow-up to the customer. Nothing is sent.
async function askAnswer({ id, note }, who) {
  note = String(note || "").trim().slice(0, 1500); if (!note || !id) fail("Tell Ella what you found");
  return { ok: true, followUp: await followUp(String(id), note, who?.email) };
}

const OPS = { scanStart, scanCheck, reply, giftCard, reship, redraft, returnsSchema, returnsList, customers, vips, vipDraft, refundsCsv, refundsWaiting, refundTick, returnsAsk, catchUp, afterQcBackfill, swapRescueDraft, swapRescueSend, teach, askAnswer };
export default wrap(async (req, res, who) => {
  const { op, ...args } = req.body || {};
  if (!OPS[op]) return res.status(400).json({ error: "Unknown action" });
  // Teammates only get the actions of the pages David gave them.
  const need = { giftCard: "home", reship: "fulfillment", scanStart: "fulfillment", scanCheck: "fulfillment" }[op];
  if (who.role === "member" && need && !(who.pages || []).includes(need)) return res.status(403).json({ error: "You don't have access to that." });
  res.json(await OPS[op](args, who));
});
