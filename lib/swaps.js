// Said yes to a swap, never set up (David, Dec 14). Shared by the Service page (by hand) and the minute job (the guard).
import { getDoc, putDoc, db, init } from "./server.js";
import { loadTicket, isOp, isNoise, draftReply, findOrders, facts } from "./ella.js";

export async function swapRescueDraft({ ids = [] }) {
  const one = async id => {
    const r = await getDoc("svc_returns", String(id)); if (!r?.number) return { id, skip: "no conversation" };
    const prev = await getDoc("svc_swaps", String(id)); if (prev?.status === "sent") return { id, skip: "already sent" };
    const t = await loadTicket(r.number).catch(() => null); if (!t) return { id, skip: "conversation not found" };
    const thread = (t.comments || []).filter(c => !isNoise(c)).slice(-14).map(c => `${isOp(c) ? "CO36" : "Customer"}: ${String(c.plain_body || c.body || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 600)}`).join("\n");
    const nums = [...new Set([...(r.orders || []), ...(String(r.message || "").match(/\b1\d{5}\b/g) || [])].map(n => String(n).replace(/\D/g, "")).filter(n => n.length === 6 && n !== "172800"))].slice(0, 2);
    const orders = await findOrders(nums.map(n => "#" + n).join(" "), r.email).catch(() => []);
    const latest = `FOLLOW-UP WE OWE THEM (David, Dec 14): earlier in this conversation the customer said yes to swapping for another size or item, but the swap was never set up. That's our slip (the thread changed hands). Write ONE short, warm, honest message: apologize once for the delay, confirm exactly what they wanted, and if every item is in stock set up the exchange now (exchange object + {{LABEL_LINK}}). If the size or color isn't clear, ask for it in one line. No delivery dates.
If the conversation shows they already got their swap, got a refund, already sent it back for a refund, or changed their mind, answer with reply exactly "SKIP: <short reason>".`;
    try {
      const x = await draftReply({ name: r.customer || t.customer_profile?.name || "", thread: thread || "(no messages found)", latest, orderFacts: facts(orders), persona: "Ella" }, 1); // one try: the page has 60s
      const skip = /^SKIP:/i.test(x.reply) ? x.reply.replace(/^SKIP:\s*/i, "").slice(0, 200) : null;
      await putDoc("svc_swaps", String(id), { number: r.number, ticketId: t.id, customer: r.customer || null, email: r.email || null, orders: nums, status: skip ? "skipped" : "draft", skip, draft: skip ? null : x.reply, plan: x.plan, exchange: x.exchange || null, flags: [...(x.flags || []), ...(!skip && !x.exchange && /return\.richpanel\.com/i.test(x.reply) ? ["portal_link"] : [])], at: Date.now() });
      return { id, skip: skip || undefined, ok: !skip };
    } catch (e) { return { id, error: String(e.message || e).slice(0, 120) }; }
  };
  return { results: await Promise.all(ids.slice(0, 1).map(one)) };
}

// The guard: a customer said yes to a swap 24h+ ago and Shopify still has no exchange order → Ella drafts the follow-up
// (shows on the Returns page under "Said yes, swap not set up"). Two per minute, never the same one twice.
export async function swapGuard() {
  await init();
  const rows = await db()`select r.id from hub.docs r left join hub.docs s on s.coll = 'svc_swaps' and s.id = r.id and not s.deleted
    where r.coll = 'svc_returns' and not r.deleted and r.data->>'saveClaimAt' is not null and r.data->>'savedAt' is null and r.data->>'exchangeMade' is null
    and (r.data->>'saveClaimAt')::bigint < ${Date.now() - 24 * 3600e3} and (r.data->>'saveClaimAt')::bigint > ${Date.now() - 30 * 864e5}
    and s.id is null order by (r.data->>'saveClaimAt')::bigint desc limit 1`;
  if (!rows.length) return 0;
  await swapRescueDraft({ ids: rows.map(r => r.id) }); return rows.length;
}
