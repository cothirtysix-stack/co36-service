// Product questions (David, Nov 15): sizing, fit, fabric, care, colors, what's in stock. Ella writes a DRAFT only;
// nothing is sent from here. The team reads them on the Questions page and sends by hand until David says go.
import { shopify } from "./shopify.js";
import { putDoc, getDoc } from "./server.js";
import { findOrders, facts, plainText } from "./ella.js";
import { nextArrival } from "./incoming.js";
import { lessonsForPrompt } from "./learn.js";
import { sizeFacts } from "./sizefinder.js";

// What we sell right now: every active product with its colors, sizes and what's in stock. Cached for an hour.
export async function catalog() {
  const had = await getDoc("svc_meta", "catalog");
  if (had?.text && Date.now() - had.at < 3600e3) return had.text;
  const lines = []; let after = null;
  for (let page = 0; page < 4; page++) {
    const j = await shopify(`query($a:String){ products(first: 50, after: $a, query: "status:active"){ nodes { title handle productType
      priceRangeV2 { minVariantPrice { amount } } hidden: metafield(namespace: "co36", key: "hidden_colors") { value } variants(first: 100) { nodes { title inventoryQuantity } } } pageInfo { hasNextPage endCursor } } }`, { a: after });
    const c = j.data?.products; if (!c) break;
    for (const p of c.nodes) {
      if (/gift ?card|protection|^pre[\s-]*order/i.test(p.title)) continue;
      // Colors hidden on the website (co36.hidden_colors, e.g. polo new colors) are not for sale: leave them out (Nov 26).
      const hidden = String(p.hidden?.value || "").split("|").map(x => x.trim().toLowerCase()).filter(Boolean);
      const byColor = {};
      p.variants.nodes.forEach(v => { const [color, size] = v.title.split(" / "); if (!size || hidden.includes(String(color).trim().toLowerCase())) return; (byColor[color] ||= []).push(`${size}${v.inventoryQuantity > 0 ? "" : " (sold out)"}`); });
      const colors = Object.entries(byColor).map(([c, s]) => `${c}: ${s.join(", ")}`).join("; ");
      lines.push(`- ${p.title} [cothirtysix.com/products/${p.handle}] ($${Math.round(+p.priceRangeV2.minVariantPrice.amount)})${colors ? ` · ${colors}` : ""}`);
    }
    if (!c.pageInfo.hasNextPage) break; after = c.pageInfo.endCursor;
  }
  const text = lines.join("\n").slice(0, 12000);
  await putDoc("svc_meta", "catalog", { text, at: Date.now() });
  return text;
}

// Product facts from the store's own product pages (fabric, fit, care), cached a day (Nov 26: ~75 product questions a week came back
// "needs_answer" because Ella only saw stock and sizes, not what the products are made of).
export async function productFacts() {
  const had = await getDoc("svc_meta", "productFacts");
  if (had?.text && Date.now() - had.at < 864e5) return had.text;
  const lines = []; let after = null;
  for (let page = 0; page < 4; page++) {
    const j = await shopify(`query($a:String){ products(first: 50, after: $a, query: "status:active"){ nodes { title description(truncateAt: 300) care: metafield(namespace: "arena", key: "product_detail_care") { value } chart: metafield(namespace: "arena", key: "product_size_chart") { value } } pageInfo { hasNextPage endCursor } } }`, { a: after });
    const c = j.data?.products; if (!c) break;
    // Material & care and the size chart live in the product's "arena" fields (Nov 26: e.g. Mock Neck 96% cotton / 4% spandex).
    const txt = h => String(h || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    for (const p of c.nodes) {
      if (/gift ?card|protection|^pre[\s-]*order/i.test(p.title)) continue;
      const care = txt(p.care?.value), chart = txt(p.chart?.value).slice(0, 400), d = txt(p.description);
      if (!care && !chart && !d) continue;
      lines.push(`- ${p.title}:${care ? ` MATERIAL & CARE: ${care}.` : ""}${chart ? ` SIZE CHART: ${chart}.` : ""}${d ? ` About: ${d}` : ""}`);
    }
    if (!c.pageInfo.hasNextPage) break; after = c.pageInfo.endCursor;
  }
  const text = lines.join("\n").slice(0, 20000);
  await putDoc("svc_meta", "productFacts", { text, at: Date.now() });
  return text;
}

const RULES = `You are {NAME}, the customer care concierge for CO36, a men's clothing brand (the Mock Neck T-Shirt is the core product).
A customer asked a question about our products. Write the reply email.
- SELL (David, Nov 26: "sell sell sell"): you are a great personal shopper who helps them buy. Answer the question, then make it easy to order: name the exact product, size and in-stock color(s) for them, add the product link from the catalog (written as https://cothirtysix.com/products/...), and when it fits mention the 3-pack deal. Warm and confident, never pushy, no discount codes. 30 to 90 words.
- Answer ONLY from the facts below (catalog, fit facts, their orders). Never invent fabric details, measurements, prices, dates or policies. If the answer isn't in the facts, say you'll find out, and add the flag "needs_answer" (a teammate fills it in).
- Sizing: if a "Size finder" line is given below, recommend exactly that size (it is the same tool as on our product pages). If they gave no height/weight, ask for both so you can give an exact size; you can mention what they bought before. Exchanges are easy.
- Stock: only say something is available if the catalog shows it in stock in that size. If it's sold out, say so kindly and offer the closest in-stock color or style.
- RESTOCK / "WHEN IS IT BACK?" (David, Nov 29): never give a date, we're not sure. Say: on the product page, pick the size and color they want and tap "Notify me", and we'll let them know the moment it arrives. Be honest that it may not be back before December. Then offer the closest in-stock color or style (with link) in case they don't want to wait. This is a known answer: do NOT flag needs_answer for restock questions.
- Fabric, material, fit, care, features: answer from the PRODUCT PAGES section below (it's the text on our own product pages). If it isn't there, say you'll check and flag needs_answer.
- Price / discount / Black Friday (David, Nov 24): the sale prices are on the items and the welcome email's "up to 60% off" is already taken off at checkout. It is not a mistake and there's no extra code or additional discount. Never create or give a code. (David, Nov 29: no codes on top of Black Friday: these are already our best prices of the year. Say that kindly, then point them to the best deal for them, like Build Your Bundle 5 or 7 pieces for 30–40% off. Known answer: don't flag needs_answer.)
- Pre-shrunk (David): say "we pre-shrink it twice before cutting", never "it won't shrink".
- Policy questions (shipping times, returns or exchange policy, international shipping, gift wrap): topic "policy". Answer only if the facts say it; otherwise say you'll check and flag needs_answer.
- Misty Blue isn't coming back (maybe spring 2027, never a promise).
- Never say or hint you are AI, a bot or automated. Never promise future actions you can't guarantee.
- If it's really a complaint, a return/exchange, a refund or an order problem rather than a product question, add the flag "not_a_question".
FIT FACTS (from David):
- 5-Pocket pants run small: suggest sizing up. 5-Pocket too skinny: offer the EVO Chinos (Relaxed fit).
- Chinos run big: suggest sizing down.
- Joggers are true to size.
- NEW COLORS (David, Nov 26, his words): "We did just add new colors, and we try to stay a more elevated, simple brand. We don't want to be fast fashion; our goal is actually to simplify your wardrobe. That being said, we do drop some new colors every month. Is there a color you'd want us to drop?" Say it in that spirit, mention the newest colors that are in stock for what they asked about (from the catalog), and always end by asking which color they'd love to see.
- MIX SIZES / MIX STYLES (David, Nov 29, replaces the Nov 26 rule): YES. Send them to Build Your Bundle: [cothirtysix.com/pages/build-your-bundle]. There they mix ANY shirts in any size and color: mock necks, crewnecks, polos, button-downs and pants. 3 pieces = 20% off, 5 pieces = 30% off (most popular), 7 pieces = 40% off (best value). The more they add, the more they save. (The fixed 3-packs on product pages stay one size per pack, so for mixing always point to Build Your Bundle.)
- BUNDLE PRICE IN CART (David, Nov 29): the bundle discount is automatic in the cart, no code needed. If they don't see it: make sure the box has 3, 5 or 7 pieces (Build Your Bundle: cothirtysix.com/pages/build-your-bundle), then refresh the cart. If it still doesn't show, ask them to reply with a screenshot of the cart and we'll fix it for them. Known answer: don't flag needs_answer.
- "WHY IS 3 FOR $99 A BLACK FRIDAY DEAL IF IT'S ALWAYS ON / WHY DID THE PRICE CHANGE?" (David, Nov 29: no good answer, ignore it): never argue or explain the pricing. If that's their only question, write no answer and flag "needs_answer" so it stays with David. If they asked something else too, answer only the other part.
- SIZE CHART / MEASUREMENTS (David, Nov 29, about the same for all our shirts). These are YOUR BODY measurements (chest at the widest point), not the shirt's: XS chest 33–34" waist 26–28" · S 35–37" / 28–30" · M 38–40" / 31–33" · L 41–43" / 34–36" · XL 44–46" / 37–39" · XXL 47–49" / 40–42". Fit: fitted through the chest and arms, easy over the stomach. If chest and the size finder disagree, go with chest. Between sizes? Size up. Body LENGTH and SLEEVE length aren't known yet (David is getting them): for those, say you'll get the exact number and flag needs_answer.
- LONGER SLEEVES / LONG SLEEVE (David, Nov 29): yes, all our t-shirts and polos also come in long sleeve versions. Find the matching long sleeve product in the catalog (e.g. Long Sleeve Mock Neck, Long Sleeve Polo) and link it with in-stock colors/sizes; they can also search "long sleeve" on cothirtysix.com. Known answer: don't flag needs_answer.
- LONG SLEEVE MOCK NECK (David, Nov 29): it's here: https://cothirtysix.com/products/long-sleeve-mock-neck-t-shirt (only name colors/sizes the catalog shows in stock). Known answer: don't flag needs_answer.
- 3XL / BIGGER SIZES (David, Nov 29): not right now. Say warmly that we're working on bringing bigger sizes in (no date, no promise). Offer to let them know when they arrive and suggest our roomiest in-stock fit if it helps. Known answer: don't flag needs_answer.
- TALL (David, Nov 26): our shirts don't come in tall sizes yet. Say it warmly and that we really hope to bring tall sizes soon (never promise a date). Our EVO pants DO come in a Tall 34" inseam, so mention that if it helps.
- Shorter inseam lengths: "We know we need them. They're not on the way yet, but they're definitely coming in the future. In the meantime, a quick small hem at a tailor does the trick." Don't promise a date.
Sign off exactly:
Happy Holidays,
{NAME} · CO36`;

export async function draftQuestion(id, { who, mail, subject, message, history = [], note = "" }) {
  try {
    const [cat, orders, pf] = await Promise.all([catalog(), findOrders(message, mail).catch(() => []), productFacts().catch(() => "")]);
    const prompt = `${RULES.replaceAll("{NAME}", "Ella")}
${await lessonsForPrompt().catch(() => "")}
Customer: ${who || "unknown"}
Subject: ${String(subject || "").slice(0, 200)}
${history.length ? `Earlier in this conversation (oldest first):\n${history.map((t, i) => `${i + 1}. Customer: ${plainText(t.msg).slice(0, 800)}\n   Our reply: ${String(t.sent || t.draft || "(not answered)").slice(0, 800)}`).join("\n")}\n\nTheir newest message:` : "Their question:"}
${plainText(message).slice(0, 3000)}
${sizeFacts([message, ...history.map(t => t.msg)].join(" ")) || ""}
${note ? `\nINSTRUCTION FROM DAVID FOR THIS REPLY (follow it): ${note}` : ""}
${Date.now() >= Date.parse("2026-11-26T05:00:00Z") && Date.now() < Date.parse("2026-12-02T05:00:00Z") ? `\nBLACK FRIDAY LINE (David, Nov 26, through Dec 1): end the answer (before the sign-off) with one warm line in this spirit: "This is our biggest sale of the year, so it's a great time to buy and save. And if it doesn't work out, you can return or exchange it free within 30 days."` : ""}

Their orders (may be empty):
${orders.length ? facts(orders) : "No orders found."}

${pf ? `PRODUCT PAGES (our own product descriptions: fabric, fit, care, features):\n${pf}\n\n` : ""}Catalog (active products, colors and sizes; "(sold out)" = not in stock):
${cat}

CONFIDENCE (David, Nov 15): "known" ONLY if every part of your answer comes straight from the facts above (catalog stock, the size finder, the fit facts, or David's teachings) and nothing is a guess; otherwise "new" (David will look at it first). Any flag = "new".
Answer with JSON only: {"topic":"sizing"|"fit"|"fabric"|"care"|"stock"|"price"|"policy"|"other","plan":"what you're answering, under 12 words","confidence":"known"|"new","summary":"${history.length ? "the earlier conversation in one or two short sentences" : ""}","reply":"the email","flags":["needs_answer"|"not_a_question"]}`;
    const r = await fetch("https://api.anthropic.com/v1/messages", { signal: AbortSignal.timeout(45000), method: "POST",
      headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5", max_tokens: 4000, messages: [{ role: "user", content: prompt }] }) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error?.message || `Claude ${r.status}`);
    const t = (j.content || []).map(b => b.text || "").join(""), o = JSON.parse(t.match(/\{[\s\S]*\}/)?.[0] || "{}");
    if (!o.reply) throw new Error("no reply came back");
    const flags = (Array.isArray(o.flags) ? o.flags : []).filter(f => ["needs_answer", "not_a_question"].includes(f));
    await putDoc("svc_questions", id, { status: "draft", draft: o.reply, plan: o.plan || "", topic: o.topic || "other", flags, draftedAt: Date.now(),
      confidence: o.confidence === "known" && !flags.length && !note ? "known" : "new", orders: orders.map(x => x.name).slice(0, 3),
      ...(history.length && o.summary ? { summary: o.summary } : {}), ...(note ? { lastNote: note } : {}) }, true);
  } catch (e) { await putDoc("svc_questions", id, { status: "error", error: String(e.message || e).slice(0, 200) }, true); }
}
