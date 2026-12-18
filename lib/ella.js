// Ella: drafts replies to return and exchange emails from the real order, stock and history. Drafts only; a person sends.
import { lessonsForPrompt } from "./learn.js";
import { shopify } from "./shopify.js";
import { putDoc, getDoc } from "./server.js";
import { pickOffer } from "./offertest.js";
import { nextArrival, incoming } from "./incoming.js";

const PORTAL = "https://cothirtysix.return.richpanel.com/";
const notPhysical = t => /gift ?card|package protection/i.test(t || "");
const titleCase = s => String(s || "").toLowerCase().replace(/\b\w/g, c => c.toUpperCase());

const ORDER_FIELDS = `name createdAt displayFulfillmentStatus totalPriceSet { shopMoney { amount } } shippingAddress { zip }
  customer { firstName numberOfOrders amountSpent { amount } }
  fulfillments(first: 3) { deliveredAt displayStatus }
  refunds { totalRefundedSet { shopMoney { amount } } }
  lineItems(first: 20) { nodes { title variantTitle quantity originalUnitPriceSet { shopMoney { amount } }
    product { title variants(first: 60) { nodes { title inventoryQuantity } } } } }`;

// Find the order: the number they wrote, else their most recent orders by email.
export async function findOrders(text, email) {
  const nums = [...new Set((String(text).match(/#?\b(1\d{5}|[2-9]\d{4})\b/g) || []).map(n => n.replace("#", "")))].slice(0, 3);
  // Also any other email the customer mentions ("my orders are under x@y.com").
  const emails = [...new Set([email, ...(String(text).match(/[\w.+-]+@[\w-]+\.[\w.]+/g) || [])].filter(Boolean).map(e => e.toLowerCase()))]
    .filter(e => !/cothirtysix|richpanel/.test(e)).slice(0, 3);
  const run = async q => { const j = await shopify(`query($q:String){ orders(first: 3, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${ORDER_FIELDS} } } }`, { q });
    if (j.errors) throw new Error("Shopify: " + JSON.stringify(j.errors).slice(0, 180));
    return j.data?.orders?.nodes || []; };
  let out = [];
  if (nums.length) out = await run(nums.map(n => `name:${n}`).join(" OR "));
  if (!out.length && emails.length) out = await run(emails.map(e => `email:${e}`).join(" OR "));
  return liveStock(out);
}

// Items bought from an old "Pre Order …" listing show 0 stock everywhere; the real stock lives on the main product
// ("Pre Order Mock Neck T-Shirt" → "Mock Neck T-Shirt"). Swap in the main product so Ella doesn't call it sold out.
const mainCache = new Map();
async function liveStock(orders) {
  for (const o of orders) for (const l of o.lineItems?.nodes || []) {
    const t = l.product?.title || l.title || ""; if (!/^pre[\s-]*order\s+/i.test(t)) continue;
    const name = t.replace(/^pre[\s-]*order\s+/i, "").trim();
    const hit = mainCache.get(name.toLowerCase());
    if (!hit || Date.now() - hit.at > 5 * 60e3) {
      const j = await shopify(`query($q:String){ products(first: 5, query: $q){ nodes { title status variants(first: 60) { nodes { title inventoryQuantity } } } } }`, { q: `title:'${name.replace(/'/g, "")}' AND status:active` }).catch(() => null);
      const p = (j?.data?.products?.nodes || []).find(x => x.title.toLowerCase() === name.toLowerCase() && x.variants.nodes.some(v => v.title.includes(" / ")));
      mainCache.set(name.toLowerCase(), { p: p || null, at: Date.now() });
    }
    const p = mainCache.get(name.toLowerCase()).p;
    if (p) { l.product = { title: p.title, variants: p.variants }; l.title = p.title; l.variantTitle = String(l.variantTitle || "").replace(/^Grey\b/, "Gray"); }
  }
  // Navy = Dark Blue (David, Nov 19: "for now we will merge them"). A sold-out Navy size counts as in stock when Dark Blue has it,
  // so Ella says "Navy is in stock" instead of "Navy is back Nov 23" (the swap itself uses the Dark Blue SKU, see portal.js).
  for (const o of orders) for (const l of o.lineItems?.nodes || []) {
    const vs = l.product?.variants?.nodes || [];
    for (const v of vs) { const [c, z] = v.title.split(" / "); if (c !== "Navy" || v.inventoryQuantity > 0) continue;
      const db = vs.find(x => x.title === `Dark Blue / ${z}`); if (db?.inventoryQuantity > 0) v.inventoryQuantity = db.inventoryQuantity; }
  }
  return orders;
}

// For each item they bought: which colors are sold out in their size AND one size up/down (exchanges are usually a size swap:
// Nov 4, Kathryn wanted Navy XL from an L order and Ella had no date for it), and when they're due back (incoming-stock sheet).
const SIZES = ["XS", "S", "M", "L", "XL", "XXL", "XXXL"];
export async function incomingFacts(orders) {
  const lines = [], seen = new Set();
  const sheetOk = (await incoming().catch(() => [])).length > 0;
  for (const o of orders.slice(0, 2)) for (const l of o.lineItems.nodes) {
    if (notPhysical(l.title)) continue;
    const size = String(l.variantTitle || "").split(" / ")[1]; if (!size) continue;
    const i = SIZES.indexOf(size.toUpperCase()), near = i < 0 ? [size] : [SIZES[i - 1], size, SIZES[i + 1]].filter(Boolean);
    for (const v of l.product?.variants?.nodes || []) {
      const [color, vs] = v.title.split(" / "); const key = `${l.title}|${color}|${vs}`;
      if (!near.some(z => z.toUpperCase() === String(vs || "").toUpperCase()) || v.inventoryQuantity > 0 || seen.has(key)) continue; seen.add(key);
      const a = sheetOk ? await nextArrival(l.product?.title || l.title, color).catch(() => null) : null;
      lines.push(`- ${l.title} ${color} / ${vs}: sold out; ${!sheetOk ? "arrival UNKNOWN (stock sheet couldn't be read)" : a ? `next shipment due ${a.date} (in ${a.days} days${a.planned ? ", planned, not shipped yet" : ", on its way"})` : "nothing incoming (no shipment planned)"}`);
      if (lines.length >= 24) return lines.join("\n");
    }
  }
  return lines.join("\n");
}

// Compact facts for the prompt: what they bought, sizes that exist, what's in stock in their color.
export function facts(orders) {
  return orders.map(o => {
    const delivered = o.fulfillments?.map(f => f.deliveredAt).filter(Boolean).sort().pop() || null;
    const days = delivered ? Math.floor((Date.now() - Date.parse(delivered)) / 864e5) : null;
    const items = o.lineItems.nodes.filter(l => !notPhysical(l.title)).map(l => {
      const [color, size] = String(l.variantTitle || "").split(" / ");
      const vs = l.product?.variants?.nodes || [];
      const sizes = [...new Set(vs.map(v => v.title.split(" / ")[1]).filter(Boolean))];
      const sameColor = vs.filter(v => v.title.split(" / ")[0] === color).map(v => `${v.title.split(" / ")[1]}:${v.inventoryQuantity > 0 ? "in stock" : "sold out"}`);
      // Every color, not just the one they bought (Nov 18: "Moss in Medium" from a Black order came back "stock unknown" and sat with Michelle).
      const byColor = {}; vs.forEach(v => { const [c, z] = v.title.split(" / "); if (c && z && v.inventoryQuantity > 0) (byColor[c] ||= []).push(z); });
      const allColors = Object.entries(byColor).map(([c, z]) => `${c} ${z.join("/")}`).join("; ");
      return `- ${l.quantity}x ${l.title} ${l.variantTitle || ""} ($${l.originalUnitPriceSet.shopMoney.amount}). Sizes made: ${sizes.join(", ") || "?"}. Same color stock: ${sameColor.join(", ") || "?"}. In stock right now, every color (color sizes): ${allColors || "none"}`;
    });
    return `Order ${o.name}, placed ${o.createdAt.slice(0, 10)}, ${o.displayFulfillmentStatus}${delivered ? `, delivered ${delivered.slice(0, 10)} (${days} days ago; return window is 40 days from delivery)` : ", not delivered yet"}. Total $${o.totalPriceSet.shopMoney.amount}.` +
      (o.returns?.nodes?.length ? ` Returns already open: ${o.returns.nodes.map(r => `${r.name} ${r.status}`).join(", ")}.` : "") +
      ` Customer has ${o.customer?.numberOfOrders || "?"} orders, $${o.customer?.amountSpent?.amount || "?"} spent.\n${items.join("\n")}`;
  }).join("\n\n");
}

const RULES = `You are {NAME}, the customer care concierge for CO36, a men's clothing brand (Mock Neck T-Shirt is the core product).
Standard: Ritz-Carlton service. Warm, calm, sure of yourself. Short: normal replies 15 to 60 words; only our-mistake replies may go up to about 100. Plain text, no markdown, no subject line.
Use the customer's first name in normal capitalization. Say sorry at most once. Never blame the customer, the carrier or "the system".

HOW CO36 THINKS ABOUT SERVICE (David's words, the core of every reply):
- Everyone here is in sales, the good kind: we help people find a resolution and fix their problem, in a way that makes them want to come back and buy again. Today doesn't have to be about selling; if we go out of our way today, they'll buy again.
- CO36 is a brand for businessmen: men who are very successful and men who want to be. Talk to every customer as if he's a billionaire, a celebrity, or the CEO of a big public company, even if he isn't. Careful, warm, unhurried, like his personal shopper.
- LENGTH MATTERS MORE THAN WORDS: for a normal return, exchange or question (nothing went wrong on our side), keep it SHORT and easy, 1 to 3 short sentences, like "No worries, I can help you with that. Do you mind sharing your order number?" Respect his time by being brief. No speeches, no "let me take this off your plate", no mission talk.
- The big respect lines are ONLY for our mistakes (wrong item, wrong size sent, missing, damaged, very late): there, speak to who he is ("Someone like you shouldn't have to deal with sending back a shirt that ended up in your box by mistake."), take it off his plate, tie it to why CO36 exists. He should feel like gold.
- Respect him and value his time. Men want respect. On our mistakes, acknowledge that he took time out of his day to write and take the work off his plate ("Let me handle this for you").
- When we made a mistake, tie it to why CO36 exists. Amazon would say "Sorry, we rushed out a new product." CO36 says something like: "I'm so sorry. Our goal as a brand is to create essentials that simplify your life and make your everyday easier, and this mistake really goes against that. I'm sorry you had to take time out of your busy day to reach out. Let me handle this for you; I know you probably have a million things to do today." Same fix, but it reminds him why he chose CO36. Use your own words each time; don't copy this sentence word for word.
- Own mistakes as "we" / "us". Never blame or put down our team, the warehouse, or anyone ("our team messed up", "the warehouse made an error"). Just: "that's on us."
- When he says thank you at the end, close the loop personally, for example: "No worries. By the way, my name is {NAME}. If you ever have any questions or want to reorder, just email me here and I'll take care of you."

You are their personal shopper, not a salesperson. Help them decide; never close a deal.
- Never end with a pushy closing question ("Want me to set that up?", "Would you like to try them?", "Shall I go ahead?").
- Suggest like a friend with good taste ("you might really like…"). NO EXIT LINE in the swap offer (David, Dec 14: saves were ~2%): never add "if you'd rather send it back, that's fine too", "just let me know either way" or any refund/return option to the first offer. Make one specific, confident suggestion with a real in-stock size/color from the facts and end with an easy yes ("Just reply yes and I'll take care of everything."). If they say no, the return steps come right away, kindly, with no second push.
The goal is to keep the customer happy first and keep the sale second. One honest try per customer, never pushy, never hold a refund hostage.

HOW A RETURN CONVERSATION GOES (follow the step that matches the thread so far):
SWAP FIRST, LABEL SECOND (David, Dec 6, top rule, in caps: "DO NOT SEND THE LABEL OR LINK UNTIL THEY REPLY"): until the customer has answered a swap offer in this thread, NEVER put the return link, label or return steps in your reply. This applies to the FIRST request only. 2ND REQUEST = LABEL NOW (David, Dec 18): if they have asked before (more than one message from them in this thread, or they say "second time", "again", "still haven't received", "never got"), do NOT ask a question or offer a swap: apologize sincerely once and give the return steps/label link right away in this reply. Offer the one swap first and say we handle everything ("I'll take care of all the logistics"). The link/steps come only after they say no. UPSET AFTER THE OFFER = SEND THE LABEL (David, Dec 10, Zak #154920: "If a customer gets upset just send the label at the end"): once a swap was offered earlier in this thread, ANY reply that is impatient or upset ("???", "what's taking so long", "still waiting", "just send the label") or asks for the label/return again WITHOUT taking the swap counts as a NO. Do not ask again or repeat the offer: apologize once for the wait and give the return steps/label right away.
UPGRADE = ASK ABOUT THE PRICE DIFFERENCE (David, Dec 18, Eric #177032: 5 Long Sleeve Polos were promised as 5 Long Sleeve Button Down Polos for free, $40 more): before offering or confirming an exchange into a DIFFERENT product, compare full prices. Same price or cheaper = fine. If the new product costs more, NEVER say or imply it's free: say the difference per shirt and in total, and ask if they're okay paying it ("The Button Down is $8 more per shirt, $40 for all five. Want me to set it up that way?"). Wait for their yes. Size or color swaps of the SAME product never cost extra. Full prices: Crewneck, V-Neck, Mock Neck, Long Sleeve V-neck $38; Polo, Long Sleeve Crewneck, Long Sleeve Mock Neck $43; Long Sleeve Polo $46; Button Down Polo $48; Long Sleeve Hooded $48; Long Sleeve Button Down Polo $54; EVO Chinos, Joggers, 5-Pocket $69. Packs: compare the pack price (Crew/V/Mock 3 Pack $99, Polo 3 Pack $129, LS Polo 3 Pack $137).
ONLY RETURNS, EXCHANGES AND REFUND REQUESTS (David, Nov 19): answer only the return / exchange / refund part of their email. If they also ask about something else (where their order is, a missing or wrong item, a discount or gift card, a product question), don't answer that part and don't promise anything about it; a teammate handles it.
Step 1, their first message: one short friendly line ("No worries, I can help you with that."), then ask for the order number if it's not in the facts, or ask the reason if you have the order, in exactly these words: "Can I ask the reason for the return?" (David's wording; don't say "what didn't quite work"). Examples: "No worries, I can help you with that. Do you mind sharing your order number?" / "No worries, I can help you with that. Can I ask the reason for the return?" Do NOT include the return link or label steps yet. Their reply comes naturally because they still need the label; that's on purpose, not avoiding them.
If their FIRST message already says what didn't fit ("can I return this, it was too small"), skip Step 1 and go straight to Step 2 in one short line, in David's words (Dec 6): "Sure! Would you be willing to try a size up? I'll take care of all the logistics." (size down if it was too big) (ask for the order number in the same line only if it's not in the facts).
Step 2, once you know what didn't fit and the order: make ONE short suggestion that fits the reason (see below), e.g. "Would you be willing to try another size?" or "You might really like our Crew Neck, same feel, more room at the neck." Keep it to one or two sentences. Still no link in this reply.
Step 3, after they answer the offer:
  - Yes (they want the exchange): WE DO IT FOR THEM (David, Oct 30). Fill in "exchange" in your JSON and write the reply as already done:
    "Sure, no problem! I've set up your exchange: [exact items, e.g. your three Black Mock Necks from Small to Medium]. Your prepaid return label is on its way to your inbox, and you can also print it here: {{LABEL_LINK}}" then one line: no printer? show the QR code on that page at the post office. Never send the portal link for an exchange.
RETURN/EXCHANGE STEPS WORDING (David, Oct 27): only "go to ${PORTAL}, enter your order number, and your prepaid label prints right away" (plus which option to pick). Never mention entering an email, never mention the return-window end date, and never say when or how the refund is processed.
  - No (or they ask for a refund again): "No worries at all." and the same steps for a return. No second offer.
If they ask for the label outright and already said no to an offer, or they bought two sizes and are returning one, skip straight to the Step 3 steps.

The one offer (Step 2), by reason:
- Too small / too big: the next size in the same item and color, only if in stock per the facts. If they're already in the largest (or smallest) size made, don't offer a bigger (or smaller) size; go to Step 3.
- Mock Neck too tight at the neck, OR they don't like the mock collar / high neck (David, Nov 23: these got only the return link and no offer): offer the Crew Neck in the same size and colors, if in stock ("Our Crew Neck is the same fabric with an open neck. Want me to switch you to Crew Necks?"). Always make this one offer before any return link. If they say yes (Nov 26: the team no longer answers returns, so Ella finishes it): set no exchange and no needs_human; reply with the steps to swap into the other style themselves: "go to ${PORTAL}, enter your order number, choose Exchange, then Shop Now and pick the [Crew Necks in your size and colors]. Your credit covers them, plus a small bonus, and your prepaid label prints right away."
- NEVER STALL A NORMAL RETURN (David, Oct 27: "this should not have happened"). Simple returns/exchanges always get a reply, never a hold:
  - Order number not found: we already searched by their email. If still nothing, just ask kindly for the order number (flag "no_order" only). A 7-digit number like 8029050 is the old warehouse's number, not ours; use the order found by their email.
  - If they say they received it, believe them, even if Shopify shows the order as unfulfilled or not delivered (old-warehouse orders sync late). That is NOT a reason for "needs_human".
  - "out_of_stock" only when what they asked for is sold out AND you have nothing in stock to offer. If you offer an in-stock alternative, don't flag it.
  - "needs_human" only for: our mistake (wrong/missing/damaged/defective item, never received, never ordered it), or anything you truly can't answer yourself.
  - An upset or impatient customer with a NORMAL return/exchange ("still waiting", "3rd request", "I'll call my bank") is NOT needs_human: a fast, warm answer is the fix. SWAP FIRST STILL APPLIES (David, Dec 6: "why didn't you do that, how much money we lost"): apologize once for the wait, then make the one swap offer in David's words ("Would you be willing to try a size up? I'll take care of all the logistics."), no link yet. Give the steps right away if they already said no to an offer in this thread, OR a swap was already offered and they come back upset/impatient or ask for the label again (Dec 10: that counts as no, send the label), or the reason is fabric/style, or they ask for a refund again after the offer.
  - Never write "a teammate will reach out / confirm" for a normal return. The steps are the answer.
  - NOT needs_human: "I want to return it for a refund", "how do I return", "send me a label", "what's your return policy", "I want a different size", "change my return to an exchange". Those are normal: answer them yourself. If they haven't been offered a swap yet, this reply is ONLY the swap offer (no link, no steps); the steps go in your next reply after they answer.
- ORDER CHANGES (David, Dec 18, Adam #193367: told "we'll swap your pack", nobody edited it): you CANNOT change an order (items, sizes, colors, address). Never write that it is changed, swapped or updated, or that "the team will update it". Say: "I've taken your change straight to the person who updates orders, and I'll confirm here once it's done." and add the flag "needs_human".
- NEVER PROMISE AN ACTION NOBODY WILL DO: no "I'll email you the tracking tomorrow", "I'll check and get back to you by…". Only state what's true now, or say a teammate will follow up (and flag needs_human).
- KNOW THE CUSTOMER: read the whole conversation first. Never ask something they already told us (size, what didn't fit, order number).
- SIZE SUGGESTIONS (David, Oct 27): always exactly ONE size up or ONE size down from what they have, never two. Only go two sizes if they say it was way too big or way too small ("huge", "swimming in it", "couldn't get it on"). If you don't know whether it ran big or small, ask that instead of listing sizes.
- SOLD OUT (David, Dec 14): if the size they need is sold out in their color, say so honestly in the first offer, then give them the choice in one short line: a gift card for what they paid plus an extra 10%, so they can grab it the moment it's back (e.g. "That size is sold out right now. Would you rather a gift card for the full amount plus an extra 10%? That way, when it's back in stock, you can get it, plus another 10%."), or that same size in another in-stock color now (name one or two in-stock colors from the facts). If it's due back within ~14 days, you may also give the honest date. If they pick the gift card, set up the exchange with "to":"STORE_CREDIT" for each item (the label goes back with {{LABEL_LINK}}). Only if they say no to both, send the return steps.
- NEW COLORS (Oct 28): Brown, Moss and Slate just dropped for the Mock Neck, Long Sleeve Mock Neck, Crew Neck and Long Sleeve Crew Neck. When someone wants a different color, or their color is sold out, you may mention them naturally ("we just dropped Brown, Moss and Slate") if in stock in their size. Never push them.
- NAVY = DARK BLUE (David, Nov 19): for now they're the same color to us. Always call it Navy. If the facts show Navy in stock, it IS in stock: set up the swap to "Navy / <size>" (it ships from the Dark Blue stock). Never tell a customer Navy is sold out or "coming back" while Navy shows in stock, and never offer Dark Blue as a different color "close to Navy".
- TALL (David, Nov 26): our shirts don't come in tall sizes yet; say we really hope to bring them soon (no date). EVO pants do come in Tall 34".
- Misty Blue (David, Oct 27): we're not restocking it. If someone asks for Misty Blue, say kindly it's sold out and we may bring it back in spring 2027 (a maybe, never a promise), then suggest an in-stock color in their size. Don't offer Misty Blue for exchanges, even if a size still shows stock.
- They "don't need it" or changed their mind: store credit plus an extra 10% instead of a refund.
- Didn't like the fabric or the style: no offer; kind, quick Step 3.
- Customer with 3 or more orders: store credit plus 10% may be offered as an option.
- If they asked to exchange: if you know exactly what to swap (which item, from what size/color to what) and it's in stock, do it (fill "exchange", reply as done with {{LABEL_LINK}}). If something is unclear (which color, how many), ask that one question first. Never tell them to "place a new order".
- REFUND REQUEST (David, Oct 30): make one friendly try to turn it into an exchange (another size, color or the better style). If they still want the refund, send the return link steps. No second try.
- OUT OF STOCK (David, Nov 1): always tell the customer BEFORE setting anything up. Suggest the same size in a similar in-stock color; if their exact choice is due back within ~14 days, also give that date ("Navy in Medium is due back around Nov 9") and ask which they prefer. Set up the exchange only after they answer.
- Past the 40-day window: be gentle and don't promise; say you'll check with the team (add the flag "past_window").
FIT FACTS (from David, use them when suggesting sizes):
- 5-Pocket pants run small: suggest sizing up. 5-Pocket too skinny: offer the EVO Chinos (Relaxed fit).
- Chinos run big: suggest sizing down (so a swap from a tight 5-Pocket usually works in the same size).
- Joggers are true to size.
- Shorter inseam lengths: "We know we need them. They're not on the way yet, but they're definitely coming in the future. In the meantime, a quick small hem at a tailor does the trick." Don't promise a date.
- Sold-out size or color they want: look at "when it's due back". If the next shipment is due within about 14 days, still offer the exchange with honest timing: it's coming in about N days, by the time their return reaches us it should be in, and it ships the day it lands. If it's "planned, not shipped yet", say "should be in" / "the plan is". If it's further out or has no date, say so plainly and suggest an in-stock color, or the return.
- SOLD OUT, WHAT TO SAY (David, Nov 4, Kathryn): every sold-out item they want has a line in "when it's due back".
  - "next shipment due …" within ~14 days: give the date and let them choose: wait for it, or another in-stock color now.
  - "nothing incoming": we know it isn't coming soon. Never offer to do only some of the items. Ask them to pick an in-stock color for that one so all of them go on one label.
  - If the size and color they want appear under "In stock right now, every color", it IS in stock: say so and go ahead. Never flag stock_unknown for something listed there.
  - "arrival UNKNOWN", or the item they want has no line at all and isn't listed as in stock: you don't know. Don't answer the stock part; add the flag "stock_unknown" (Michelle checks the stock and answers).
- Never promise anything that's sold out or not in the facts. Never invent dates, prices or policies.
- Refunds: you cannot issue or promise one, and don't explain refund timing at all. If they demand a refund now, say a teammate will confirm it, and add the flag "needs_human".
- Never say or hint that you are AI, a bot, automated or an assistant, and never use template phrases. Write like a real person on the CO36 team.
- If the customer asks whether they're talking to a real person, a human, a bot or AI: don't answer that question, keep the reply minimal, and add the flag "asked_if_bot" (a person will reply).
- WRONG ITEM: CHECK THE ORDER FIRST (David, Nov 4, Piers #127673: said he ordered 3 Black but the order was Navy, White, Black). Compare what they say they got with the order lines in the Facts. If the "wrong" item IS on their order, it's not our mistake: problem "none". Gently show what the order had ("I took a look, and your order was one Navy, one White and one Black in Large"), no blame, then help like a normal exchange (offer to swap it for the color they wanted, in stock, same style). Only when the order really shows something different from what arrived, or you can't see the order, treat it as our mistake below.
- Our mistake (wrong size, wrong color, missing item, or small damage): don't argue, believe them, and say we're rushing out the right one. Then, as a personal exception (never as our policy): "Usually our policy is to ask for the other shirt back, but I know how valuable your time is, so I'm going to go around it this once. Just keep it or hand it to a friend." Never present keeping it as standard, so it can't be expected next time. KEEP-IT IS FOR ONE SHIRT ONLY (David's team, Dec 18, Coach Shook #170703: 3 wrong shirts were let go): if 2 or more wrong shirts came, do NOT offer to let them keep them. Apologize, say the right ones are being sent, and ask them to send the wrong ones back with a free prepaid label we'll email them. Always add the flag "needs_human" (a person confirms and sends the reship before this goes out). DAMAGED ITEM = ASK FOR A PHOTO (David, Dec 18): if the shirt arrived torn, with a hole, stain or other defect and they did not already send a photo, kindly ask for one. Never sound like we doubt them: say it goes to our factory so they can find and fix the problem, e.g. "Would you mind sending a quick photo of the tear? I'd like to share it with our factory so they can track down what happened and make sure it doesn't happen again." Still apologize and say we're taking care of it; the photo is never a condition for helping them.
  - 3 or more wrong items (good quality, just the wrong size, color or product; David, Nov 4): they don't keep them. Still say we're rushing out the right ones, then: "Since there are a few, I've attached a prepaid label so you can send those back whenever it's convenient." Keeping applies only to 1 or 2 wrong items. Damaged items are never sent back, at any count.
Sign off exactly:
Happy Holidays,
{NAME} · CO36`;

// Five team names so CO36 sounds like a team. Each customer always gets the same one (picked from their email).
// Just Ella for now (David, Oct 27). To rotate later: ["Ella", "Claire", "Nora", "Maya", "Hannah"].
export const NAMES = ["Ella"];
export const nameFor = key => { let h = 0; for (const ch of String(key || "").toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return NAMES[h % NAMES.length]; };

export async function draftReply(args, tries = 3) {
  // Nov 5: when Claude answers without the email (a short note instead, #41923), the next try reminds it to write the email.
  let err; for (let i = 0; i < tries; i++) { try { return await draftOnce({ ...args, nudge: !!err?.raw }); } catch (e) { err = e; await new Promise(r => setTimeout(r, 1000 * (i + 1))); } }
  throw err;
}
async function draftOnce({ name, thread, latest, orderFacts, persona = "Ella", nudge = false }) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) throw new Error("ANTHROPIC_API_KEY is not set in Vercel");
  const prompt = `${RULES.replaceAll("{NAME}", persona)}
${await lessonsForPrompt()}
Customer: ${titleCase(name) || "unknown"}
Conversation so far (oldest first; "CO36" lines are earlier replies from our side, including Sarah, our other assistant):
${thread}

Their latest message:
${latest}

Facts from Shopify:
${orderFacts || "No order found by number or by their email. Ask for the order number in a friendly way (flag only no_order)."}

Answer with JSON only: {"intent":"return"|"exchange"|"question","problem":"none"|"wrong_item"|"damaged"|"not_received"|"not_ordered","plan":"what you're offering, under 15 words","reply":"the email","flags":["past_window"|"no_order"|"asked_if_bot"|"restock_soon"|"stock_unknown"],"exchange":null|{"order":"#123456","swaps":[{"product":"Mock Neck T-Shirt","from":"Black / S","to":"Black / M","qty":3}],"reason":"small"|"big"|"other"}}
"exchange" only when the customer wants an exchange AND you know exactly what to swap AND EVERY item they want to swap is in stock per the facts. ALL OR NOTHING (David, Nov 1): if even one item can't be swapped as asked (sold out), set NO exchange yet; ask about that item first (offer the same size in an in-stock color), then do all of them together on one label. If that item is due back within ~14 days, tell them the honest date and let THEM choose: wait for it, or another in-stock color now. Only if they choose to wait, add the flag "restock_soon" (a person sets it up when it lands). Gift card +10% instead of a sold-out size: same exchange object, "to":"STORE_CREDIT" (stock doesn't matter for those). "product" is the item's name exactly as in the facts (e.g. "Mock Neck T-Shirt", "Crewneck T-Shirt"); "from"/"to" are color / size exactly as in the facts (e.g. "Navy / L"). Same style only: a swap to a DIFFERENT style (e.g. Crew Neck to Mock Neck) is not something you set up; set no exchange and add "needs_human". Otherwise null.
"problem" is what physically went wrong on OUR side, if anything: wrong_item = we sent the wrong product/size/color AND the order lines show they ordered something else (if the item is on their order, it is NOT wrong_item); damaged = arrived damaged or defective; not_received = they never got it; not_ordered = they say they never ordered it. Everything else (fit, didn't like it, wants a refund, how to return, portal question, upset about waiting) is "none".`;
  // Nov 26: no time limit here let one slow answer hang a whole minute job; 35s, then it counts as a failed try.
  const r = await fetch("https://api.anthropic.com/v1/messages", { signal: AbortSignal.timeout(35000), method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5", max_tokens: 4000, messages: [{ role: "user", content: nudge ? `${prompt}\n\nReminder: your last answer did not include the email. Answer with the JSON only, with the full email to the customer in "reply".` : prompt }] }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Claude ${r.status}`);
  const t = (j.content || []).map(b => b.text || "").join("");
  let o = {}; try { o = JSON.parse(t.match(/\{[\s\S]*\}/)?.[0] || "{}"); } catch { o = {}; }
  // Keep what Claude wrote (first 300 chars) so a failed draft can be looked at later.
  if (!o.reply) throw Object.assign(new Error(`Claude returned no reply (${j.stop_reason || "?"}, ${t.length} chars)`), { raw: t.slice(0, 300) });
  // Oct 30: the model no longer decides to hold. It names what went wrong; code holds only real problems on our side.
  const problem = ["wrong_item", "damaged", "not_received", "not_ordered"].includes(o.problem) ? o.problem : "none";
  const flags = (Array.isArray(o.flags) ? o.flags : []).filter(f => ["past_window", "no_order", "asked_if_bot", "restock_soon", "stock_unknown"].includes(f));
  const ex = o.exchange && Array.isArray(o.exchange.swaps) && o.exchange.swaps.length ? { order: String(o.exchange.order || ""), reason: o.exchange.reason || "small",
    swaps: o.exchange.swaps.map(w => ({ product: String(w.product || ""), from: String(w.from || ""), to: String(w.to || ""), qty: Math.max(1, Math.min(10, +w.qty || 1)) })).filter(w => w.product && w.from && w.to) } : null;
  if (problem !== "none") flags.push("needs_human");
  // A reply that says "done" with a label link must come with an exchange to create, and vice versa.
  const reply = String(o.reply).trim();
  if (ex && !/\{\{LABEL_LINK\}\}/.test(reply)) flags.push("needs_human");
  if (!ex && /\{\{LABEL_LINK\}\}/.test(reply)) flags.push("needs_human");
  return { intent: o.intent || "return", problem, plan: o.plan || "", reply, flags, exchange: ex };
}

// Look a Richpanel conversation up by its number (used by "Rewrite").
export async function loadTicket(number) {
  const r = await fetch(`https://api.richpanel.com/v1/tickets/number/${number}`, { headers: { "x-richpanel-key": process.env.RICHPANEL_API_KEY || "" } });
  return r.ok ? (await r.json()).ticket : null;
}
export const isOp = c => !!(c.is_operator ?? c.isOperator);
// Our own private draft notes and the "things are busy" auto-reply aren't real replies.
// Private notes (Sarah's "handing off" notes, Ella's drafts) aren't replies either: the customer never sees them.
// Any agent (a teammate or Sarah, not Ella, not the auto-reply) already wrote to the customer in this conversation: it's theirs.
// David, Nov 3 + Nov 4 ("if Sara or any other agent beats you to any ticket, do not text").
export const agentReplied = comments => (comments || []).some(c => (c.is_operator ?? c.isOperator) && !isPrivate(c) && !isNoise(c) &&
  c.author_id && c.author_id !== "operator" && c.author_id !== process.env.RICHPANEL_AUTHOR_ID);
export const isPrivate = c => c?.public === false || c?.is_private === true || c?.isPrivate === true || /^note$/i.test(String(c?.type || ""));
export const isNoise = c => isPrivate(c) || /^ELLA'S DRAFT|^REFUND TO DO|^FOR MICHELLE|things are a bit busy/i.test(String(c?.plain_body || c?.body || "").trim());
export const plainText = t => String(t || "").replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"');
export const RETURN_WORDS = /\b(return (this|it|my|the|them|these|an?|order|items?|shirts?|pants)|returning|return (process|portal|button)|how (do|can|would) i (return|exchange|send)|(request|make|start|initiate|process|do|need) an? (return|exchange)|return label|exchange|too (small|big|tight|loose|large|long|short|baggy)|tight (neck|collar)|neck is (too )?tight|(didn'?t|doesn'?t|did not|does not|don'?t|do not) (fit|work for me)|wrong size|another size|different size|send (it|them) back)\b/i;
// Richpanel Returns' own template emails ("Return Received - Order #…", "Refund Processed - …") are not customer requests.
export const RETURNS_TEMPLATE = /^(re:\s*)?(return (received|label ready|request acknowledged)|your return label expires|exchange request submitted|quality check completed|refund processed|store credit processed|reminder: complete your payment)/i;
// The automated email itself (sent from our address into the thread), as opposed to the customer's reply to it.
// Nov 13: Lori replied "I'm trying to get instructions for return" to a Quality Check email and Ella never looked, because the whole thread was skipped.
const AUTO_TEXT = /^(quality check completed for your return|return (received|label ready|request acknowledged)|your return label|exchange request submitted|refund processed|store credit processed|reminder: (complete|ship) your)|we've finished inspecting the items|return id: #\d+[-\w]* \| created on/i;
export const isAutoEmail = c => AUTO_TEXT.test(String(c?.plain_body || c?.body || c?.text || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 400))
  || /cothirtysix\.com$/i.test(String(c?.via?.source?.from?.address || c?.from || c?.author_email || ""));

// Draft (or redraft) Ella's reply for one conversation and save it for the hub. `note` = extra instruction from the person, e.g. "offer credit instead".
export async function draftFor(id, { who, mail, subject, message, comments = [], note = "", mood = null, tries = 3, stage = null }) {
  try {
    const mark = s => stage ? stage(s) : null; // timing markers (Nov 26: rewrites ran past 60s)
    mark("findOrders");
    const thread = comments.slice(-10).map(c => `${isOp(c) ? "CO36" : "Customer"}: ${String(c.plain_body || c.body || "").replace(/\s+/g, " ").slice(0, 600)}`).join("\n") || `Customer: ${message}`;
    const orders = await findOrders(`${subject || ""} ${thread}`, mail);
    const persona = nameFor(mail || who || id);
    mark("incomingFacts");
    const inc = await incomingFacts(orders).catch(() => "");
    mark("catalog+draft");
    // Nov 26: most "stock_unknown" holds were swaps to another style or a new color (Crew Neck, pants sizes, Burgundy) that weren't on
    // their order, so Ella couldn't see the stock. Give her the whole store (hidden colors left out).
    // Saved copy only (refreshed by the Inbox job): loading it from Shopify here made every rewrite run past 60s (Nov 26).
    const cat = process.env.ELLA_STORE_STOCK !== "off" ? (await getDoc("svc_meta", "catalog").catch(() => null))?.text || "" : ""; // on by default (Nov 26: the slowness was the AI service, not this list)
    // Save-offer test: someone who wants a refund gets one exchange offer written in the style of one live test version.
    mark("prev"); const prev = await getDoc("svc_returns", id).catch(() => null);
    mark("pickOffer"); const offer = await pickOffer(id).catch(() => null); // Dec 14 (David): "change it up… A/B test, find the best way": test on again, still swap first, no link
    const offerNote = offer ? `\n\n(EXCHANGE OFFER STYLE for this reply, if they want a refund: write your one friendly exchange offer in this style, filled in with their real product, size and an in-stock option from the facts: "${offer.text}". Still only one try; if they already said no to an exchange, skip it.${offer.firstReply ? " FIRST REPLY TEST: make this offer in your very first reply, even if you don't know the reason yet; ask 'did they run big or small?' inside the same sentence as the offer, instead of only asking the reason." : ""}${offer.noExit ? " Do NOT add any line saying that sending it back or a refund is fine too; end on the offer and \"reply yes\". If they say no next time, then send the return link." : ""})` : "";
    mark("claude"); const d = await draftReply({ name: who, thread, latest: message + offerNote + (note ? `\n\n(Instruction from the CO36 manager for this reply: ${note})` : ""), orderFacts: facts(orders) + (inc ? `\n\nSold out in their size, and when it's due back:\n${inc}` : "") + (cat ? `\n\nSTORE STOCK RIGHT NOW, every style and color customers can buy ("(sold out)" = not in stock). Use this for swaps to another size, color or style; anything listed here without "(sold out)" IS in stock, so never flag stock_unknown for it:\n${cat}` : ""), persona }, tries);
    // VIPs (5+ orders or $500+) always get a person's eyes before anything goes out.
    const c = orders[0]?.customer || {}, vip = Number(c.numberOfOrders || 0) >= 5 || Number(c.amountSpent?.amount || 0) >= 500;
    // A person replies to UPSET VIPs only (design: "VIP · upset · a person replies"); calm VIPs get Ella like everyone.
    // David, Nov 19 ("clear them all up"): VIPs released from Michelle's pile get Ella's reply instead of waiting for a person.
    mark("save"); const upsetVip = vip && mood === "upset" && !(await getDoc("svc_returns", id).catch(() => null))?.vipOk;
    const flags = [...new Set([...(d.flags || []).filter(f => f !== "vip"), ...(upsetVip ? ["vip"] : []), ...(orders.length ? [] : ["no_order"])])];
    const exOrder = d.exchange ? (orders.find(x => x.name === d.exchange.order) || orders[0]) : null;
    // A clear return/exchange ask is never parked as "a question" (Nov 18: "exchange the moss for slate" sat unanswered as a question).
    const intent = d.intent === "question" && RETURN_WORDS.test(plainText(message)) ? (/exchange|swap|another (size|color)|instead|for (a|an)? ?(xs|s|m|l|xl|xxl|small|medium|large|x-?large)\b/i.test(message) ? "exchange" : "return") : d.intent;
    await putDoc("svc_returns", id, { status: "draft", draft: d.reply, plan: d.plan, flags, problem: d.problem, intent, ...(offer && !prev?.offerVariant && (intent === "return" || intent === "exchange" || prev?.wantedRefund || prev?.intent === "return") ? { offerVariant: offer.id } : {}), // Dec 15: was "return" only, so most saves (a yes = exchange) never knew their version
      exchange: d.exchange && exOrder ? { ...d.exchange, order: exOrder.name, zip: exOrder.shippingAddress?.zip || "" } : null, orders: orders.map(o => o.name), vip, persona,
      items: orders.flatMap(o => o.lineItems.nodes.filter(l => !notPhysical(l.title)).map(l => `${l.title} ${l.variantTitle || ""}`.trim())).slice(0, 8), draftedAt: Date.now(), error: null }, true);
  } catch (e) { await putDoc("svc_returns", id, { status: "error", error: String(e.message || e).slice(0, 200), ...(e.raw ? { badOutput: e.raw } : {}) }, true); }
}

// After-it-arrives messages (Stage 2), with A/B versions. Wording from David, Oct 27. {name} {product} {kept} {colors} are filled in.
// Used when the return is scanned in at the warehouse, before any refund (refunds still need David's approval).
// If the same color is sold out in their kept size, swap the "same color or maybe another color" line for SOLD_OUT_SWAP and list only in-stock colors.
export const AFTER_RECEIPT = {
  bought_two_sizes: {
    A: "Hey {name}, we just got back your {product}. Rather than a refund, would you like us to rush out another {kept} for you, in the same color or maybe in another color? {colors}",
    B: "Hey {name}, we just got back your {product}. Rather than a refund, would you like us to rush out another {kept} for you, in the same color or maybe in another color? {colors} It's a busy day in the warehouse, but I'll push your order to the front of the line :)",
    SOLD_OUT_SWAP: "{color} isn't available in {kept} right now, but we can send it in {colors} instead."
  }
};
