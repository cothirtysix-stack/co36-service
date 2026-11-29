// Warehouse takeover (David, Nov 29 2026: "mark today as the day together we take over the warehouse, and every day see if
// we are improving"). One snapshot per New York day from the Shopify scan, kept in svc_meta/warehouseDays. Day 0 = 2026-11-29.
import { getDoc, putDoc } from "./server.js";

export const START = "2026-11-29";
const nyDate = t => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

export function snapshot(latest) {
  const now = latest.at || Date.now(), w = latest.waiting || [], p = latest.problems || [];
  const age = x => (now - Date.parse(x.t)) / 864e5, has = (x, k) => (x.w || []).includes(k);
  return {
    at: now,
    notShipped: w.length,
    over3d: w.filter(x => age(x) >= 3).length,
    over7d: w.filter(x => age(x) >= 7).length,
    over14d: w.filter(x => age(x) >= 14).length,
    oldest: w[0]?.t?.slice(0, 10) || null,
    onHold: w.filter(x => has(x, "hold")).length,
    usps: w.filter(x => has(x, "usps")).length,
    labelNoScan: p.filter(x => x.type === "notscanned").length,
    late: p.filter(x => x.type === "late").length,
    stuck5d: p.filter(x => x.type === "stuck").length,
    failed: p.filter(x => x.type === "failed" || x.type === "attempted").length
  };
}

// Save today's line (the latest scan of the day wins).
export async function recordDay(latest) {
  if (!latest?.waiting) return null;
  const day = nyDate(latest.at || Date.now()); if (day < START) return null;
  const cur = (await getDoc("svc_meta", "warehouseDays")) || { start: START, days: {} };
  cur.days = { ...(cur.days || {}), [day]: snapshot(latest) };
  await putDoc("svc_meta", "warehouseDays", { start: START, days: cur.days });
  return { day, ...cur.days[day] };
}
