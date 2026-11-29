export interface BillingEnv {
  DB: D1Database;
  STRIPE_WEBHOOK_SECRET: string;
  STRIPE_PAYMENT_LINK_URL: string;
  PREVIEW_KV?: KVNamespace;
}

export type AuthResult =
  | { ok: true; rail: "api_key"; keyId: number; remainingCents: number }
  | { ok: false; response: Response };

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateApiKey(): { rawKey: string; prefix: string } {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const rawKey = `sk_live_${token}`;
  return { rawKey, prefix: rawKey.slice(0, 15) + "..." };
}

async function verifyStripeSignature(
  rawBody: string,
  sigHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!sigHeader || !secret) return false;

  const parts = Object.fromEntries(
    sigHeader.split(",").map((part) => {
      const [k, v] = part.split("=");
      return [k, v];
    })
  );

  const timestamp = parts["t"];
  const signature = parts["v1"];
  if (!timestamp || !signature) return false;

  const ageSeconds = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (Number.isNaN(ageSeconds) || Math.abs(ageSeconds) > 300) return false;

  const signedPayload = `${timestamp}.${rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedPayload)
  );
  const expectedHex = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (expectedHex.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expectedHex.length; i++) {
    diff |= expectedHex.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyAndDebitApiKey(
  request: Request,
  env: BillingEnv,
  costCents: number
): Promise<AuthResult | null> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer sk_live_")) {
    return null;
  }

  const rawKey = authHeader.slice("Bearer ".length).trim();
  const keyHash = await sha256Hex(rawKey);

  const updated = await env.DB.prepare(
    `UPDATE api_keys
     SET balance_cents = balance_cents - ?1,
         total_spent_cents = total_spent_cents + ?1
     WHERE key_hash = ?2 AND balance_cents >= ?1
     RETURNING id, balance_cents`
  )
    .bind(costCents, keyHash)
    .first<{ id: number; balance_cents: number }>();

  if (updated) {
    return {
      ok: true,
      rail: "api_key",
      keyId: updated.id,
      remainingCents: updated.balance_cents,
    };
  }

  const existing = await env.DB.prepare(
    `SELECT balance_cents FROM api_keys WHERE key_hash = ?1`
  )
    .bind(keyHash)
    .first<{ balance_cents: number }>();

  if (!existing) {
    return {
      ok: false,
      response: Response.json(
        { error: "Invalid API key." },
        { status: 401 }
      ),
    };
  }

  return {
    ok: false,
    response: Response.json(
      {
        error: "Insufficient credit balance.",
        balance_cents: existing.balance_cents,
        required_cents: costCents,
        top_up_url: env.STRIPE_PAYMENT_LINK_URL,
      },
      { status: 402 }
    ),
  };
}

export async function handleStripeWebhook(
  request: Request,
  env: BillingEnv
): Promise<Response> {
  const rawBody = await request.text();
  const sigHeader = request.headers.get("Stripe-Signature");

  const valid = await verifyStripeSignature(
    rawBody,
    sigHeader,
    env.STRIPE_WEBHOOK_SECRET
  );
  if (!valid) {
    return new Response("Invalid signature", { status: 400 });
  }

  const event = JSON.parse(rawBody);
  if (event.type !== "checkout.session.completed") {
    return Response.json({ received: true, ignored: event.type });
  }

  const session = event.data.object;
  if (session.payment_status !== "paid") {
    return Response.json({ received: true, status: session.payment_status });
  }

  const alreadyProcessed = await env.DB.prepare(
    `SELECT event_id FROM stripe_events WHERE event_id = ?1`
  )
    .bind(event.id)
    .first();

  if (alreadyProcessed) {
    return Response.json({ received: true, duplicate: true });
  }

  const amountCents: number = session.amount_total ?? 1000;
  const email: string | null = session.customer_details?.email ?? null;
  const sessionId: string = session.id;

  const { rawKey, prefix } = generateApiKey();
  const keyHash = await sha256Hex(rawKey);

  await env.DB.batch([
    env.DB.prepare(`INSERT INTO stripe_events (event_id) VALUES (?1)`).bind(
      event.id
    ),
    env.DB.prepare(
      `INSERT INTO api_keys (key_hash, key_prefix, email, stripe_session_id, temp_plaintext_key, balance_cents)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    ).bind(keyHash, prefix, email, sessionId, rawKey, amountCents),
  ]);

  return Response.json({ received: true, minted: prefix });
}

export async function handleKeyClaim(
  url: URL,
  env: BillingEnv
): Promise<Response> {
  const sessionId = url.searchParams.get("session_id");
  if (!sessionId) {
    return new Response("Missing session_id parameter.", { status: 400 });
  }

  const record = await env.DB.prepare(
    `SELECT id, key_prefix, temp_plaintext_key, balance_cents
     FROM api_keys WHERE stripe_session_id = ?1`
  )
    .bind(sessionId)
    .first<{
      id: number;
      key_prefix: string;
      temp_plaintext_key: string | null;
      balance_cents: number;
    }>();

  if (!record) {
    return new Response(
      "Payment is still confirming. Refresh this page in 3 seconds.",
      { status: 202, headers: { Refresh: "3" } }
    );
  }

  if (!record.temp_plaintext_key) {
    return new Response(
      `Key (${record.key_prefix}) was already claimed and wiped from temporary storage for security.`,
      { status: 410 }
    );
  }

  await env.DB.prepare(
    `UPDATE api_keys SET temp_plaintext_key = NULL WHERE id = ?1`
  )
    .bind(record.id)
    .run();

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Your x402-cluster API Key</title></head>
<body style="font-family:system-ui,sans-serif;max-width:600px;margin:4rem auto;padding:0 1rem;line-height:1.5">
  <h2>Payment Confirmed ($${(record.balance_cents / 100).toFixed(2)} Credit)</h2>
  <p>Copy and save this API key now. For security, it will <strong>not</strong> be shown again:</p>
  <pre style="background:#111;color:#0f0;padding:1rem;border-radius:6px;overflow-x:auto">${record.temp_plaintext_key}</pre>
  <h3>Usage</h3>
  <pre style="background:#f4f4f5;padding:1rem;border-radius:6px;overflow-x:auto">Authorization: Bearer ${record.temp_plaintext_key}</pre>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}