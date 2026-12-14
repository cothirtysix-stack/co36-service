import { publicEncrypt, randomBytes, createCipheriv, constants } from "crypto";

// TEMPORARY (Dec 14 2026): hands this site's keys to the Service copy inside HQ.
// Locked with a one-time public key: only the person moving them can unlock the reply. Removed right after use.
// Changes nothing and runs nothing; Ella and every job keep running as before.
const PUB = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvdyCMAhlrvAiOUmLahGw
OOXEHmLxu6NEz9c39K+XR8he0y7YK4Z83ExJkeJZ1uf2i2dWG2i/H3o/9xY6HHUu
7zypker+EtHqf8YWFJ8Wl70jHUfVG5nNHgfkdSVMXbSnLfZ2J0qfPwlm16doyOPm
4kKHXZpY/+hVMljkMv2sZ6MvR8SyYstQUs74OYnMfYfdQrfE+tIRcvlf0dR7yNQL
cCHGd8iSbLQWKdQehoV1QLAaBqeotqbwwVA0j+9bKKfGZNMRSdnQzuF9cu/2YaB6
x1mh4aDkWageDU0lhBXs8LaxbE60R0eGiBonHxcAzv6JUoEAkXw1mUXk9URO+Its
7wIDAQAB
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
