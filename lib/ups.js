// UPS Tracking API (David's "Shipbridge" app on developer.ups.com, keys in Vercel env UPS_CLIENT_ID / UPS_CLIENT_SECRET).
// Read-only: asks UPS where a package is.
let tok = null;
async function token() {
  if (tok && tok.exp > Date.now() + 60e3) return tok.v;
  const id = process.env.UPS_CLIENT_ID, secret = process.env.UPS_CLIENT_SECRET;
  if (!id || !secret) throw new Error("UPS keys not set");
  const r = await fetch("https://onlinetools.ups.com/security/v1/oauth/token", { method: "POST", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64") },
    body: "grant_type=client_credentials" });
  const j = await r.json().catch(() => ({})); if (!r.ok || !j.access_token) throw new Error(`UPS token ${r.status}`);
  tok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 }; return tok.v;
}
// → { delivered, at, status, where, usps } or { error }
export async function track(num) {
  try {
    const r = await fetch(`https://onlinetools.ups.com/api/track/v1/details/${encodeURIComponent(num)}?locale=en_US&returnSignature=false`, { signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${await token()}`, transId: `co36-${Date.now()}`, transactionSrc: "co36hub" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: `UPS ${r.status} ${JSON.stringify(j?.response?.errors?.[0]?.message || "").slice(0, 80)}` };
    const pkg = j.trackResponse?.shipment?.[0]?.package?.[0] || {}, cur = pkg.currentStatus || {};
    const del = (pkg.deliveryDate || []).find(d => d.type === "DEL"), last = (pkg.activity || [])[0] || {};
    const delivered = cur.type === "D" || /delivered/i.test(cur.description || "") || !!del;
    const d = del?.date || last.date, t = pkg.deliveryTime?.endTime || last.time || "120000";
    const at = d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${String(t).slice(0, 2)}:${String(t).slice(2, 4)}:00` : null;
    const loc = last.location?.address || {};
    return { delivered, at, status: cur.description || "", where: [loc.city, loc.stateProvince].filter(Boolean).join(", "), usps: (pkg.alternateTrackingNumber || []).map(a => a.number).filter(Boolean)[0] || null };
  } catch (e) { return { error: String(e.message || e).slice(0, 100) }; }
}
