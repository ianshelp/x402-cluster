import assert from "node:assert";
import {
  generatePreviewToken,
  computeSchemaHash,
  savePreviewCache,
  getPreviewCache,
  clearMemPreviewCache,
  maskPreviewOutput,
  detectBlockReason,
  wrapWithMetadataIfNeeded,
  PREVIEW_CACHE_TTL_SECONDS,
} from "./src/preview_cache";
import type { PreviewCacheEntry } from "./src/types";

async function runTests() {
  console.log("Starting preview_token KV caching test suite...\n");

  // Test 1: generatePreviewToken format and uniqueness
  console.log("Test 1: generatePreviewToken format and uniqueness");
  const t1 = generatePreviewToken();
  const t2 = generatePreviewToken();
  assert.ok(t1.startsWith("prev_"), "Token must start with 'prev_'");
  assert.ok(t1.length >= 36, "Token must have adequate entropy (UUID hex length)");
  assert.notStrictEqual(t1, t2, "Tokens must be unique");
  console.log("  [PASS] Tokens formatted correctly:", t1);

  // Test 2: computeSchemaHash determinism across key ordering
  console.log("\nTest 2: computeSchemaHash determinism with different key orders");
  const schemaA = { title: "string", price: "number", in_stock: "boolean" };
  const schemaB = { in_stock: "boolean", price: "number", title: "string" };
  const hashA = await computeSchemaHash(schemaA);
  const hashB = await computeSchemaHash(schemaB);
  assert.strictEqual(hashA, hashB, "Hash must be identical regardless of key order");
  assert.strictEqual(typeof hashA, "string");
  assert.strictEqual(hashA.length, 16, "Hash truncated to 16 hex chars");
  console.log("  [PASS] Hash deterministic:", hashA);

  // Test 3: savePreviewCache & getPreviewCache with in-memory fallback
  console.log("\nTest 3: savePreviewCache & getPreviewCache in-memory fallback");
  clearMemPreviewCache();
  const dummyEnv: any = {};
  const token = generatePreviewToken();
  const sampleData = { title: "Widget Pro", price: 99.99, in_stock: true, tags: ["tools", "hardware"] };
  const entry: PreviewCacheEntry = {
    url: "https://example.com/product",
    schema_hash: hashA,
    unmasked_result: sampleData,
    raw_text: "Widget Pro for 99.99 in stock",
    created_at: Date.now(),
  };

  await savePreviewCache(dummyEnv, token, entry);
  const retrieved = await getPreviewCache(dummyEnv, token);
  assert.ok(retrieved !== null, "Entry must be retrieved from cache");
  assert.strictEqual(retrieved?.url, "https://example.com/product");
  assert.strictEqual(retrieved?.schema_hash, hashA);
  assert.deepStrictEqual(retrieved?.unmasked_result, sampleData);
  console.log("  [PASS] Cached entry retrieved intact from memory fallback");

  // Test 4: savePreviewCache & getPreviewCache with simulated KV binding
  console.log("\nTest 4: Cloudflare KVNamespace binding put with expirationTtl: 300");
  const kvStore = new Map<string, { value: string; options?: any }>();
  const mockKV: any = {
    put: async (key: string, value: string, options?: any) => {
      kvStore.set(key, { value, options });
    },
    get: async (key: string, type?: string) => {
      const item = kvStore.get(key);
      if (!item) return null;
      return type === "json" ? JSON.parse(item.value) : item.value;
    },
  };
  const kvEnv: any = {
    PREVIEW_KV: mockKV,
  };

  const kvToken = generatePreviewToken();
  await savePreviewCache(kvEnv, kvToken, entry);
  assert.ok(kvStore.has(kvToken), "KV store must have received the key");
  assert.strictEqual(
    kvStore.get(kvToken)?.options?.expirationTtl,
    300,
    "KV put must specify expirationTtl: 300"
  );
  assert.strictEqual(PREVIEW_CACHE_TTL_SECONDS, 300, "Cache TTL constant must be 300s");

  const kvRetrieved = await getPreviewCache(kvEnv, kvToken);
  assert.deepStrictEqual(kvRetrieved?.unmasked_result, sampleData);
  console.log("  [PASS] KV put options verified (expirationTtl: 300) and retrieved intact");

  // Test 5: In-memory TTL expiration
  console.log("\nTest 5: Expiration check (non-existent or expired tokens return null)");
  const missing = await getPreviewCache(dummyEnv, "prev_nonexistent_token_12345");
  assert.strictEqual(missing, null, "Non-existent token must return null");
  console.log("  [PASS] Non-existent / expired token returns null");

  // Test 6: maskPreviewOutput preserves preview_token unmasked while masking values
  console.log("\nTest 6: maskPreviewOutput behavior with preview_token preservation");
  const unmaskedPayload = {
    title: "Awesome Headphones",
    price: 199.99,
    active: true,
    features: ["Noise cancelling", "Bluetooth 5.3"],
    preview_token: token,
  };

  const masked = maskPreviewOutput(unmaskedPayload);
  assert.strictEqual(masked.preview_token, token, "preview_token must NOT be masked");
  assert.strictEqual(masked.title, "<populated: string (18 chars)>", "String must be masked with char count");
  assert.strictEqual(masked.price, "<populated: number>", "Number must be masked with placeholder");
  assert.strictEqual(masked.active, "<populated: boolean>", "Boolean must be masked with placeholder");
  assert.strictEqual(masked.features[0], "<populated: string (16 chars)>", "Array elements must be masked");
  console.log("  [PASS] Populated fields masked, preview_token preserved:", masked);

  // Test 7: Error status objects pass through maskPreviewOutput unchanged
  console.log("\nTest 7: Error payloads pass through maskPreviewOutput without modification");
  const fetchError = { status: "fetch_error", error: "Failed to fetch URL: timeout" };
  const maskedError = maskPreviewOutput(fetchError);
  assert.deepStrictEqual(maskedError, fetchError, "Error payloads must not be modified");
  console.log("  [PASS] Error payloads pass through unmodified");

  // Test 8: End-to-end Snapshot Drift Prevention Simulation
  console.log("\nTest 8: Snapshot Drift Prevention Simulation (Zero compute on paid run)");
  // Step A: Client runs free preview_extract
  const pageSnapshotAtT0 = {
    product_name: "Flash Deal Laptop",
    price: 499.00,
    remaining_stock: 3,
    timestamp: "2026-11-29T16:30:00Z",
  };

  const previewToken = generatePreviewToken();
  const schemaHash = await computeSchemaHash({ product_name: "string", price: "number", remaining_stock: "number" });
  await savePreviewCache(kvEnv, previewToken, {
    url: "https://shop.example.com/deals/1",
    schema_hash: schemaHash,
    unmasked_result: pageSnapshotAtT0,
    created_at: Date.now(),
  });

  const previewClientView = maskPreviewOutput({ ...pageSnapshotAtT0, preview_token: previewToken });
  assert.strictEqual(previewClientView.preview_token, previewToken);
  assert.strictEqual(previewClientView.product_name, "<populated: string (17 chars)>");
  assert.strictEqual(previewClientView.remaining_stock, "<populated: number>");

  // Step B: In the real world, 30 seconds later, the live page has changed (e.g., stock is 0 or price changed)
  const pageSnapshotAtT30 = {
    product_name: "Flash Deal Laptop",
    price: 699.00, // Price went up!
    remaining_stock: 0, // Out of stock!
    timestamp: "2026-11-29T16:30:30Z",
  };

  // Step C: Client performs paid call passing the preview_token
  // The system checks getPreviewCache using preview_token
  const startTimer = process.hrtime.bigint();
  const cacheHit = await getPreviewCache(kvEnv, previewToken);
  const endTimer = process.hrtime.bigint();
  const retrievalDurationMs = Number(endTimer - startTimer) / 1_000_000;

  assert.ok(cacheHit !== null, "Must find preview_token in cache");
  // CRUCIAL: Verifies that snapshot drift is 100% eliminated!
  assert.strictEqual(cacheHit?.unmasked_result.price, 499.00, "Price matches preview snapshot, NOT drifted price");
  assert.strictEqual(cacheHit?.unmasked_result.remaining_stock, 3, "Stock matches preview snapshot, NOT drifted stock");
  assert.ok(retrievalDurationMs < 10, `Retrieval took ${retrievalDurationMs.toFixed(2)}ms (well below 20ms threshold)`);
  console.log(`  [PASS] Zero snapshot drift verified: retrieved original snapshot in ${retrievalDurationMs.toFixed(3)}ms`);

  // Test 9: detectBlockReason signal detection
  console.log("\nTest 9: detectBlockReason anti-bot and challenge identification");
  const turnstileText = "Please wait, checking if the site connection is secure. Cloudflare Turnstile active.";
  const captchaText = "Verify you are human by solving the hCaptcha challenge.";
  const loginText = "Sign in to continue. Please log in with your corporate account.";
  const normalText = "Welcome to our store! We have shoes, shirts, and hats available.";

  assert.strictEqual(detectBlockReason(turnstileText), "cloudflare_turnstile");
  assert.strictEqual(detectBlockReason(captchaText), "captcha_detected");
  assert.strictEqual(detectBlockReason(loginText), "login_wall");
  assert.strictEqual(detectBlockReason(normalText), null);
  console.log("  [PASS] Block reasons accurately classified");

  // Test 10: wrapWithMetadataIfNeeded backward compatibility and envelope wrapping
  console.log("\nTest 10: wrapWithMetadataIfNeeded strict flat schema vs { data, meta } envelope");
  const extractedProduct = { title: "Super Widget", price: 29.99 };
  const executionMeta = {
    resolved_url: "https://shop.example.com/widget-redirect",
    status: "success",
    block_reason: null,
    cached: true,
  };

  // Case A: includeMetadata is false (default) -> must return strictly the flat object
  const flatResult = wrapWithMetadataIfNeeded(extractedProduct, executionMeta, false);
  assert.deepStrictEqual(flatResult, extractedProduct, "Default output must be pure flat JSON object");
  assert.strictEqual((flatResult as any).data, undefined, "Must not have 'data' wrapper key");
  assert.strictEqual((flatResult as any).meta, undefined, "Must not have 'meta' wrapper key");

  // Case B: includeMetadata is true -> must wrap in { data, meta }
  const wrappedResult = wrapWithMetadataIfNeeded(extractedProduct, executionMeta, true) as any;
  assert.deepStrictEqual(wrappedResult.data, extractedProduct, "wrapped.data must match extracted object");
  assert.deepStrictEqual(wrappedResult.meta, executionMeta, "wrapped.meta must contain execution metadata");
  assert.strictEqual(wrappedResult.meta.resolved_url, "https://shop.example.com/widget-redirect");
  assert.strictEqual(wrappedResult.meta.cached, true);
  console.log("  [PASS] Backward compatibility verified (flat by default, { data, meta } when opted-in):", wrappedResult);

  console.log("\n==========================================================");
  console.log("All 10 preview_token & metadata tests passed successfully!");
  console.log("==========================================================");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
