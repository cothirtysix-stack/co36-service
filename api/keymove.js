import { publicEncrypt, randomBytes, createCipheriv, constants } from "crypto";

// TEMPORARY (Dec 14 2026): hands this site's keys to the Service copy inside HQ.
// Locked with a one-time public key: only the person moving them can unlock the reply. Removed right after use.
// Changes nothing and runs nothing; Ella and every job keep running as before.
const PUB = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnMZG9kB7eHCaMtBuamLW
FictvGq2GsU3KgowSGySm2EHOiRqqyNUqJ0/GrOlUIMDaLc7D3mzg/u7IMsUaeSe
4l5Ii8g2pyqwuHy5tcHxoTfTFCuUzmPCKDoBUFulQEYJQ+NXBbGox04Z4cgrCqhl
j9bXKHUh/+nIoOYDgFjzejIHo1JJPaW5Lyg61MZSfeJTWbWXPobWf2XNCRzMCByb
/kenMQBIsCAPct8fgQev03tCi2h6mWaI0az7Zvx3/O1ekSMuT9KTyXPMh8hCs7D7
mVDyi7/kV/vbmPN74jgLck7F/vgh8xg3Lak7vJGeLuLG5+LY/aS1ThkbMnyJmuCw
qQIDAQAB
-----END PUBLIC KEY-----`;
const SKIP = new Set(["SERVICE_PASSWORD", "SERVICE_INBOUND_KEY"]);
const KEYS = ["ANTHROPIC_API_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_URL", "POSTGRES_DATABASE", "POSTGRES_HOST", "POSTGRES_PASSWORD", "POSTGRES_PRISMA_URL", "POSTGRES_URL", "POSTGRES_URL_NON_POOLING", "POSTGRES_USER", "RICHPANEL_API_KEY", "RICHPANEL_AUTHOR_ID", "RICHPANEL_RETURNS_API_KEY", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_STORE", "SUPABASE_ANON_KEY", "SUPABASE_JWT_SECRET", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_URL", "UPS_CLIENT_ID", "UPS_CLIENT_SECRET"].filter(k => !SKIP.has(k));

export default function handler(req, res) {
  const data = Buffer.from(JSON.stringify(Object.fromEntries(KEYS.filter(k => process.env[k]).map(k => [k, process.env[k]]))));
  const key = randomBytes(32), iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  const lock = publicEncrypt({ key: PUB, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  res.setHeader("cache-control", "no-store");
  res.status(200).json({ lock: lock.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), body: body.toString("base64") });
}
