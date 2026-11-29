// Every 2 minutes (vercel.json): one fresh Shopify scan a day at 8am New York, finish any running scan, and save the day's
// warehouse snapshot (lib/warehouseDays.js). Read-only on Shopify.
import { init, getDoc } from "../lib/server.js";
import { scanStart, scanCheck } from "./service.js";
import { recordDay } from "../lib/warehouseDays.js";

export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).end();
  await init();
  const scan = await getDoc("svc_fix", "scan"), latest = await getDoc("svc_fix", "latest");
  const nyHour = +new Date().toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
  let did = "idle";
  if (scan?.status === "running") { const r = await scanCheck(); did = "check:" + r.status; if (r.status === "done") await recordDay(await getDoc("svc_fix", "latest")); }
  else if (nyHour >= 8 && (!latest?.at || Date.now() - latest.at > 20 * 3600e3)) { await scanStart(); did = "start"; }
  const days = await getDoc("svc_meta", "warehouseDays"), today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  if (latest?.waiting && !days?.days?.[today] && did === "idle") { await recordDay(latest); did = "recorded"; }
  res.json({ ok: true, did });
}
