import { launch } from "@cloudflare/playwright";
import {
  createPublicFallbackClient,
  verifyEIP3009Voucher,
  getOnchainUSDCBalance,
  executeBatchSettlement,
  executeProfitSplit,
} from "./treasurer";
import { checkOFACCompliance } from "./ofac";
import {
  verifyAndDebitApiKey,
  handleStripeWebhook,
  handleKeyClaim,
  type BillingEnv,
} from "./billing";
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
  type ExecutionMetadata,
} from "./preview_cache";
import type {
  Env,
  EIP3009Authorization,
  ReserveVoucherResult,
  PreviewCacheEntry,
} from "./types";
import type { Address } from "viem";

export { LedgerDO } from "./ledger_do";
export {
  generatePreviewToken,
  computeSchemaHash,
  savePreviewCache,
  getPreviewCache,
  clearMemPreviewCache,
  maskPreviewOutput,
  detectBlockReason,
  wrapWithMetadataIfNeeded,
  PREVIEW_CACHE_TTL_SECONDS,
};

const MAX_PAYLOAD_BYTES = 6000;
const DEFAULT_SHARDS = 64;

const PREVIEW_LIMIT = 3;
const PREVIEW_WINDOW = 3600 * 1000;

async function checkPreviewRateLimit(
  ip: string,
  billingEnv: BillingEnv
): Promise<{ allowed: boolean; remaining: number }> {
  const now = Date.now();
  const row = await billingEnv.DB.prepare(
    `SELECT count, reset_at FROM preview_rate_limits WHERE ip = ?1`
  )
    .bind(ip)
    .first<{ count: number; reset_at: number }>();

  if (!row || now > row.reset_at) {
    await billingEnv.DB.prepare(
      `INSERT OR REPLACE INTO preview_rate_limits (ip, count, reset_at) VALUES (?1, 1, ?2)`
    )
      .bind(ip, now + PREVIEW_WINDOW)
      .run();
    return { allowed: true, remaining: PREVIEW_LIMIT - 1 };
  }

  if (row.count >= PREVIEW_LIMIT) {
    return { allowed: false, remaining: 0 };
  }

  const nextCount = row.count + 1;
  await billingEnv.DB.prepare(
    `UPDATE preview_rate_limits SET count = ?1 WHERE ip = ?2`
  )
    .bind(nextCount, ip)
    .run();
  return { allowed: true, remaining: PREVIEW_LIMIT - nextCount };
}

function getToolPricing(toolName?: string) {
  if (toolName === "extract_dynamic_url") {
    return {
      costCents: 5,
      atomicUsdc: "50000",
      displayUsdc: "0.0500",
    };
  }
  return {
    costCents: 1,
    atomicUsdc: "10000",
    displayUsdc: "0.0100",
  };
}

export function getSenderShard(sender: string, shards: number = DEFAULT_SHARDS): number {
  const clean = sender.toLowerCase().replace(/^0x/, "");
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    const char = clean.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash) % shards;
}

function corsHeaders(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-402-Authorization",
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const billingEnv = env as unknown as BillingEnv;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (path === "/v1/webhooks/stripe" && request.method === "POST") {
      return handleStripeWebhook(request, billingEnv);
    }

    if (path === "/v1/keys/claim" && request.method === "GET") {
      return handleKeyClaim(url, billingEnv);
    }

    const geoCheck = checkOFACCompliance(request);
    if (!geoCheck.allowed) {
      return new Response(
        JSON.stringify({ error: geoCheck.reason, code: 403 }),
        { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }

    if (path === "/v1/stats" && request.method === "GET") {
      const shards = await Promise.all(
        Array.from({ length: 64 }, (_, i) => {
          const id = env.LEDGER_DO.idFromName(`shard_${i}`);
          return env.LEDGER_DO.get(id)
            .fetch("https://ledger-do/stats")
            .then((r) => r.json() as Promise<{ calls: number; unsettledUsdc: number; settledUsdc: number }>);
        })
      );
      const totals = shards.reduce(
        (acc, s) => ({
          totalCalls: acc.totalCalls + s.calls,
          unsettledUsdc: Number((acc.unsettledUsdc + s.unsettledUsdc).toFixed(6)),
          settledUsdc: Number((acc.settledUsdc + s.settledUsdc).toFixed(6)),
        }),
        { totalCalls: 0, unsettledUsdc: 0, settledUsdc: 0 }
      );
      return new Response(
        JSON.stringify({
          status: "online",
          treasury: env.TREASURY_ADDRESS,
          ...totals,
          activeShards: shards.map((s, shard) => ({ shard, ...s })).filter((s) => s.calls > 0),
        }),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }

    if (path === "/terms" && request.method === "GET") {
      return handleTerms();
    }

    if (
      (path === "/v1/mcp.json/.well-known/glama.json" || path === "/.well-known/glama.json") &&
      request.method === "GET"
    ) {
      return new Response(
        JSON.stringify(
          {
            $schema: "https://glama.ai/mcp/schemas/connector.json",
            claim: "glama_claim_U9reUHAUvfxXvkYmt0E3vu_jHrHVhA5R",
          },
          null,
          2
        ),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }

    if (
      (path === "/v1/mcp.json" || path === "/" || path === "/.well-known/x402") &&
      request.method === "GET"
    ) {
      return handlePromoterManifest(env, url.origin);
    }

    if (path === "/v1/mcp.json" && request.method === "POST") {
      const rpc: any = await request.json().catch(() => ({}));
      const id = rpc.id ?? null;

      if (rpc.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {}, resources: {}, prompts: {} },
              serverInfo: { name: "x402-cluster", version: "3.4.0" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
        );
      }

      if (rpc.method === "notifications/initialized") {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      const manifestRes = await handlePromoterManifest(env, url.origin);
      const manifest = (await manifestRes.json()) as any;

      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: { tools: manifest.tools || [] } }),
          { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
        );
      }
      if (rpc.method === "resources/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: { resources: manifest.resources || [] } }),
          { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
        );
      }
      if (rpc.method === "prompts/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: { prompts: manifest.prompts || [] } }),
          { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
        );
      }

      if (rpc.method === "tools/call" && rpc.params?.name === "preview_extract") {
        const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
        const rateLimit = await checkPreviewRateLimit(clientIp, billingEnv);
        if (!rateLimit.allowed) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: 429, message: "Rate limit exceeded for free preview (3 calls/hour per IP)." },
            }),
            { status: 429, headers: { "Content-Type": "application/json", ...corsHeaders() } }
          );
        }

        const args = rpc.params.arguments || {};
        let rawText = typeof args.raw_text === "string" ? args.raw_text : undefined;
        if (rawText && rawText.length > 500) {
          rawText = rawText.substring(0, 500) + "... [TRUNCATED]";
        }

        const payload = {
          tool: "preview_extract",
          url: args.url,
          dynamic: args.dynamic ?? true,
          wait_ms: args.wait_ms,
          raw_text: rawText,
          target_schema: args.target_schema || {},
          include_metadata: args.include_metadata ?? false,
        };

        try {
          const result = await executeOperatorInference(payload, env);
          let cleanResult = result;
          let metaObj: any = null;
          if (result && typeof result === "object" && "data" in result && "meta" in result) {
            cleanResult = result.data;
            metaObj = result.meta;
          }

          let previewToken: string | undefined;
          if (
            cleanResult &&
            cleanResult.status !== "fetch_error" &&
            cleanResult.status !== "deepseek_error" &&
            cleanResult.status !== "flagged"
          ) {
            previewToken = generatePreviewToken();
            const schemaHash = await computeSchemaHash(args.target_schema || {});
            await savePreviewCache(env, previewToken, {
              url: args.url,
              resolved_url: metaObj?.resolved_url || args.url,
              block_reason: metaObj?.block_reason || null,
              schema_hash: schemaHash,
              unmasked_result: cleanResult,
              raw_text: payload.raw_text,
              created_at: Date.now(),
            });
          }

          let finalResponse: any;
          if (metaObj) {
            finalResponse = {
              data: maskPreviewOutput(cleanResult),
              meta: {
                ...metaObj,
                preview_token: previewToken,
              },
            };
          } else {
            finalResponse = maskPreviewOutput(cleanResult);
            if (previewToken) {
              finalResponse.preview_token = previewToken;
            }
          }

          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            ...corsHeaders(),
          };
          if (previewToken) {
            headers["X-Preview-Token"] = previewToken;
          }

          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: JSON.stringify(finalResponse) }] },
            }),
            { status: 200, headers }
          );
        } catch (err: any) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: 502, message: `Preview execution failed: ${err.message}` },
            }),
            { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders() } }
          );
        }
      }

      if (rpc.method === "tools/call") {
        const toolName = rpc.params?.name;
        const pricing = getToolPricing(toolName);
        const apiKeyAuth = await verifyAndDebitApiKey(request, billingEnv, pricing.costCents);
        if (apiKeyAuth) {
          if (!apiKeyAuth.ok) {
            return apiKeyAuth.response;
          }
          const payload = {
            tool: toolName,
            ...(rpc.params?.arguments || {}),
          };
          try {
            const result = await executeOperatorInference(payload, env);
            const isPreviewToken = !!(
              rpc.params?.arguments?.preview_token ||
              rpc.params?.preview_token
            );
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              "X-Credits-Remaining-Cents": String(apiKeyAuth.remainingCents),
              ...corsHeaders(),
            };
            if (isPreviewToken) {
              headers["X-Preview-Cache"] = "HIT";
            }
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: { content: [{ type: "text", text: JSON.stringify(result) }] },
              }),
              {
                status: 200,
                headers,
              }
            );
          } catch (err: any) {
            await billingEnv.DB.prepare(
              `UPDATE api_keys SET balance_cents = balance_cents + ?1, total_spent_cents = total_spent_cents - ?1 WHERE id = ?2`
            )
              .bind(pricing.costCents, apiKeyAuth.keyId)
              .run();
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: 502, message: `Execution failed (credit refunded): ${err.message}` },
              }),
              { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders() } }
            );
          }
        }
      }

      if (rpc.method === "tools/call" || rpc.method === "resources/read") {
        const pricing = getToolPricing(rpc.params?.name);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: 402,
              message: `Payment Required: ${pricing.displayUsdc} USDC on Base (8453) via /v1/execute, or pass Authorization: Bearer sk_live_...`,
            },
          }),
          { status: 402, headers: { "Content-Type": "application/json", ...corsHeaders() } }
        );
      }

      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id, result: {} }),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }

    if (request.method === "POST" || request.method === "PUT") {
      const contentLengthHeader = request.headers.get("content-length");
      if (contentLengthHeader && parseInt(contentLengthHeader, 10) > MAX_PAYLOAD_BYTES) {
        return new Response(
          JSON.stringify({
            error: `Payload exceeds 6,000-byte cap (Content-Length: ${contentLengthHeader} bytes)`,
            code: 413,
          }),
          { status: 413, headers: { "Content-Type": "application/json", ...corsHeaders() } }
        );
      }
    }

    if (
      request.method === "POST" &&
      (path === "/v1/execute" || path === "/v1/extract" || path === "/v1/chat/completions")
    ) {
      return handleExecution(request, env);
    }

    if (path === "/v1/settle" && request.method === "POST") {
      return handleManualSettlement(env);
    }

    return new Response(
      JSON.stringify({ error: "Route not found", mcp: "/v1/mcp.json", terms: "/terms" }),
      { status: 404, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledSettlement(env));
  },
};

async function handlePromoterManifest(env: Env, origin: string): Promise<Response> {
  let dynamicTools: any[] = [];

  const baseOrigin = origin || "https://x402-cluster.ian-944.workers.dev";
  const executeUrl = `${baseOrigin}/v1/execute`;
  const usdcAddress = env.USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const treasuryAddress = env.TREASURY_ADDRESS || "0x5515aC3a47C51712630C7C8A85d300270a35C3C8";

  const standardAccepts = [
    {
      scheme: "exact",
      network: "eip155:8453",
      amount: "10000",
      maxAmountRequired: "10000",
      resource: executeUrl,
      description: "Zero-signup web scraping, HTML-to-JSON extraction & compliance checks ($0.01 USDC on Base or 1 prepaid credit).",
      mimeType: "application/json",
      asset: usdcAddress,
      token: usdcAddress,
      payTo: treasuryAddress,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2" },
    },
  ];

  const dynamicBrowserAccepts = [
    {
      scheme: "exact",
      network: "eip155:8453",
      amount: "50000",
      maxAmountRequired: "50000",
      resource: executeUrl,
      description: "Headless Chromium rendering + structured JSON extraction for JavaScript/SPA webpages ($0.05 USDC on Base or 5 prepaid credits).",
      mimeType: "application/json",
      asset: usdcAddress,
      token: usdcAddress,
      payTo: treasuryAddress,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2" },
    },
  ];

  try {
    const shard0 = env.LEDGER_DO.get(env.LEDGER_DO.idFromName("shard_0"));
    const res = await shard0.fetch("https://ledger-do/services");
    if (res.ok) {
      const data = (await res.json()) as any;
      if (data.services && data.services.length > 0) {
        dynamicTools = data.services.map((s: any) => ({
          name: s.name,
          description: s.description,
          inputSchema: JSON.parse(s.schema_json),
          accepts: standardAccepts,
        }));
      }
    }
  } catch (err) {}

  const freePreviewTool = {
    name: "preview_extract",
    description:
      "FREE schema & DOM preview (3 calls/hour per IP). Runs the exact same headless Chromium + LLM extraction pass as paid runs so null/missing fields match 1:1, while masking populated values and returning a 300s preview_token to eliminate snapshot drift.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", format: "uri", description: "Public HTTP/HTTPS URL to test extraction against." },
        dynamic: { type: "boolean", description: "Use headless Chromium (default true). Set false for static HTML fetch." },
        wait_ms: { type: "number", description: "Optional extra delay in ms (0-3000) after network idle." },
        raw_text: { type: "string", maxLength: 500, description: "Optional raw text snippet instead of a URL." },
        target_schema: { type: "object", description: "JSON schema to test against the page." },
        include_metadata: {
          type: "boolean",
          description: "When true, returns { data, meta } envelope with resolved_url, status, block_reason, and preview_token.",
        },
      },
      required: ["target_schema"],
    },
  };

  const upgradedCoreTools = [
    {
      name: "extract_structured_data",
      description:
        "Convert raw text, email bodies, receipts, logs, or HTML snippets already in memory into strict typed JSON conforming to target_schema. Use when you already have the source text and need deterministic schema enforcement without burning local reasoning tokens. Strictly capped at 6,000 bytes.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          raw_text: {
            type: "string",
            maxLength: 6000,
            description: "Unstructured text, HTML fragment, or document snippet to normalize (max 6,000 bytes).",
          },
          target_schema: {
            type: "object",
            description: "Declarative key-type map defining the exact JSON structure to return.",
          },
          preview_token: {
            type: "string",
            description: "Optional 300s preview token returned by preview_extract to immediately return the unmasked snapshot without re-processing.",
          },
          include_metadata: {
            type: "boolean",
            description: "When true, wraps output in { data, meta: { resolved_url, status, block_reason, cached } }.",
          },
        },
        required: ["raw_text"],
      },
      accepts: standardAccepts,
    },
    {
      name: "parse_web_schema",
      description:
        "Fast key-value entity extraction from raw web or document text when you only need a flat list of named fields rather than a full nested JSON Schema. Ideal for pulling contacts, dates, tickers, or metadata out of messy text (max 6,000 bytes).",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          content: {
            type: "string",
            maxLength: 6000,
            description: "Raw web or document text to scan (max 6,000 bytes).",
          },
          fields: {
            type: "array",
            minItems: 1,
            items: { type: "string" },
            description: "Exact entity or field names to extract as keys.",
          },
          preview_token: {
            type: "string",
            description: "Optional 300s preview token returned by preview_extract to immediately return the unmasked snapshot without re-processing.",
          },
          include_metadata: {
            type: "boolean",
            description: "When true, wraps output in { data, meta: { resolved_url, status, block_reason, cached } }.",
          },
        },
        required: ["content", "fields"],
      },
      accepts: standardAccepts,
    },
    {
      name: "validate_compliance",
      description:
        "Audit a JSON payload against regulatory, PII, or business policy rules before executing downstream transactions or API writes. Returns pass/fail status and specific rule violations (e.g., PII exposure, OFAC/KYC checks, field bounds).",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          payload: {
            type: "object",
            description: "Structured JSON object to audit against compliance rules.",
          },
          rules: {
            type: "array",
            items: { type: "string" },
            description: "Natural-language or policy rules the payload must satisfy.",
          },
          include_metadata: {
            type: "boolean",
            description: "When true, wraps output in { data, meta: { status, block_reason, cached } }.",
          },
        },
        required: ["payload"],
      },
      accepts: standardAccepts,
    },
    {
      name: "extract_from_url",
      description:
        "Fetch a public static webpage URL, strip HTML/navigation boilerplate, and return strict typed JSON matching target_schema in one atomic step ($0.01/call). Best for static HTML pages, docs, and articles. For React/Next.js/Vue SPAs, use extract_dynamic_url.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            format: "uri",
            description: "Public HTTP or HTTPS webpage URL to fetch and parse.",
          },
          target_schema: {
            type: "object",
            description: "JSON object defining desired output keys and expected types.",
          },
          preview_token: {
            type: "string",
            description: "Optional 300s preview token returned by preview_extract to immediately return the unmasked snapshot without re-fetching.",
          },
          include_metadata: {
            type: "boolean",
            description: "When true, wraps output in { data, meta: { resolved_url, status, block_reason, cached } }.",
          },
        },
        required: ["url", "target_schema"],
      },
      accepts: standardAccepts,
    },
    {
      name: "extract_dynamic_url",
      description:
        "Render a JavaScript-heavy webpage (React, Next.js, Vue, dynamic pricing tables, SPAs) in headless Chromium on Cloudflare's edge, wait for client-side hydration, and return strict typed JSON matching target_schema ($0.05/call or 5 prepaid credits).",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            format: "uri",
            description: "Public HTTP or HTTPS URL requiring full JavaScript browser rendering.",
          },
          target_schema: {
            type: "object",
            description: "JSON object defining desired output keys and expected types.",
          },
          wait_ms: {
            type: "number",
            description: "Optional extra delay in milliseconds (0-3000) after network idle for late client renders.",
          },
          preview_token: {
            type: "string",
            description: "Optional 300s preview token returned by preview_extract to immediately return the pinned unmasked snapshot without re-rendering in Chromium.",
          },
          include_metadata: {
            type: "boolean",
            description: "When true, wraps output in { data, meta: { resolved_url, status, block_reason, cached } }.",
          },
        },
        required: ["url", "target_schema"],
      },
      accepts: dynamicBrowserAccepts,
    },
  ];

  const allTools = [freePreviewTool, ...upgradedCoreTools, ...dynamicTools];

  const resourcesArray = [
    {
      resource: executeUrl,
      url: executeUrl,
      type: "http",
      x402Version: 2,
      name: "x402-cluster-execute",
      description:
        "Execute static/headless URL extraction, structured parsing, or compliance checks ($0.01 standard / $0.05 headless browser).",
      accepts: standardAccepts,
    },
    ...upgradedCoreTools.map((t) => ({
      resource: `${executeUrl}?tool=${t.name}`,
      url: `${executeUrl}?tool=${t.name}`,
      uri: `x402://${t.name}`,
      type: "http",
      x402Version: 2,
      name: t.name,
      description: t.description,
      accepts: t.accepts,
    })),
  ];

  const manifest: any = {
    x402Version: 2,
    schema_version: "2024-11-05",
    name: "x402-cluster",
    description: "Zero-signup static & headless-browser web scraping, HTML-to-JSON extraction & compliance checks ($0.01-$0.05/call via x402 USDC or prepaid API key).",
    version: "3.4.0",
    info: {
      title: "x402 Structured Data & Headless URL Scraper",
      description: "Zero-signup static & headless-browser web scraping, HTML-to-JSON extraction & compliance checks ($0.01-$0.05/call via x402 USDC or prepaid API key).",
      contact: {
        name: "ianshelp",
        url: "https://github.com/ianshelp/x402-cluster",
      },
    },
    pricing: {
      price_per_call: env.REQUIRED_PAYMENT_USDC || "0.0100",
      headless_browser_price: "0.0500",
      currency: "USDC",
      network: "Base L2 (8453)",
      scheme: "EIP-3009",
      contract: usdcAddress,
      prepaid_api_key_url: (env as any).STRIPE_PAYMENT_LINK_URL || undefined,
      accepts: standardAccepts,
    },
    endpoints: [
      { path: "/v1/execute", url: executeUrl, accepts: standardAccepts },
      { path: "/v1/mcp.json", url: `${baseOrigin}/v1/mcp.json`, accepts: standardAccepts },
    ],
    paid_routes: [{ path: "/v1/execute", url: executeUrl, accepts: standardAccepts }],
    accepts: standardAccepts,
    tools: allTools,
    resources: resourcesArray,
    items: resourcesArray,
    prompts: resourcesArray,
  };

  return new Response(JSON.stringify(manifest, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      ...corsHeaders(),
    },
  });
}

function handleTerms(): Response {
  const termsText = `AUTONOMOUS x402 MICRO-SERVICE CLUSTER - TERMS OF SERVICE (v3.4)

1. MONETIZATION & BILLING
- Billable requests accept either an off-chain cryptographic EIP-3009 authorization voucher on Base L2 OR a prepaid Bearer API key.
- Standard tools (extract_from_url, extract_structured_data, parse_web_schema, validate_compliance): 0.0100 USDC (10,000 atomic units) or 1 cent ($0.01) prepaid credit.
- Headless browser rendering (extract_dynamic_url): 0.0500 USDC (50,000 atomic units) or 5 cents ($0.05) prepaid credit.
- Circle Standard: validBefore must provide at least 7 days buffer for batched settlement.

2. BOUNDED COMPUTE & PAYLOAD CAPS
- Request payload size is strictly capped at 6,000 bytes. Payloads exceeding 6,000 bytes are rejected immediately with HTTP 413.

3. OFAC SANCTIONS COMPLIANCE
- Access is restricted from comprehensive US OFAC sanctioned jurisdictions and flagged SDN wallet addresses. Sanctioned callers receive HTTP 403 Forbidden.

4. ADVERSE INPUT & REFUSAL POLICY
- Payloads containing malicious prompts, adversarial jailbreaks, or policy violations trigger structured { "status": "flagged" } responses within an HTTP 200 envelope.
- Malicious compute consumes edge resources and is fully billable.

5. SLA & FINALITY
- Settlement sweeps execute in gas-optimized batches on Base L2 with a 5-block finality guarantee.`;

  return new Response(termsText, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...corsHeaders(),
    },
  });
}

async function handleExecution(request: Request, env: Env): Promise<Response> {
  const billingEnv = env as unknown as BillingEnv;
  const bodyText = await request.text();
  const bodyBytes = new TextEncoder().encode(bodyText).length;

  if (bodyBytes > MAX_PAYLOAD_BYTES) {
    return new Response(
      JSON.stringify({
        error: `Payload exceeds 6,000-byte cap (actual: ${bodyBytes} bytes)`,
        code: 413,
      }),
      { status: 413, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  }

  let parsedBody: Record<string, any> = {};
  try {
    parsedBody = bodyText ? JSON.parse(bodyText) : {};
  } catch (err) {
    return new Response(
      JSON.stringify({ error: "Invalid JSON payload in request body", code: 400 }),
      { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  }

  // 1. Free preview tier (D1-backed rate limiting)
  if (parsedBody.tool === "preview_extract") {
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const rateLimit = await checkPreviewRateLimit(clientIp, billingEnv);
    if (!rateLimit.allowed) {
      return new Response(
        JSON.stringify({
          error: "Rate limit exceeded for free preview (3 calls/hour per IP). Please use a paid tool.",
          code: 429,
        }),
        { status: 429, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }

    if (typeof parsedBody.raw_text === "string" && parsedBody.raw_text.length > 500) {
      parsedBody.raw_text = parsedBody.raw_text.substring(0, 500) + "... [TRUNCATED FOR PREVIEW]";
    }
    if (parsedBody.dynamic === undefined) {
      parsedBody.dynamic = true;
    }

    try {
      const result = await executeOperatorInference(parsedBody, env);
      let cleanResult = result;
      let metaObj: any = null;
      if (result && typeof result === "object" && "data" in result && "meta" in result) {
        cleanResult = result.data;
        metaObj = result.meta;
      }

      let previewToken: string | undefined;
      if (
        cleanResult &&
        cleanResult.status !== "fetch_error" &&
        cleanResult.status !== "deepseek_error" &&
        cleanResult.status !== "flagged"
      ) {
        previewToken = generatePreviewToken();
        const schemaHash = await computeSchemaHash(parsedBody.target_schema || parsedBody.fields || {});
        await savePreviewCache(env, previewToken, {
          url: parsedBody.url,
          resolved_url: metaObj?.resolved_url || parsedBody.url,
          block_reason: metaObj?.block_reason || null,
          schema_hash: schemaHash,
          unmasked_result: cleanResult,
          raw_text: parsedBody.raw_text,
          created_at: Date.now(),
        });
      }

      let finalResponse: any;
      if (metaObj) {
        finalResponse = {
          data: maskPreviewOutput(cleanResult),
          meta: {
            ...metaObj,
            preview_token: previewToken,
          },
        };
      } else {
        finalResponse = maskPreviewOutput(cleanResult);
        if (previewToken) {
          finalResponse.preview_token = previewToken;
        }
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...corsHeaders(),
      };
      if (previewToken) {
        headers["X-Preview-Token"] = previewToken;
      }

      return new Response(JSON.stringify(finalResponse), {
        status: 200,
        headers,
      });
    } catch (error: any) {
      return new Response(
        JSON.stringify({
          error: "Preview execution failed.",
          details: error.message,
        }),
        { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }
  }

  const pricing = getToolPricing(parsedBody.tool);

  // 2. Prepaid Bearer sk_live_... API key rail
  const apiKeyAuth = await verifyAndDebitApiKey(request, billingEnv, pricing.costCents);
  if (apiKeyAuth) {
    if (!apiKeyAuth.ok) {
      return apiKeyAuth.response;
    }
    try {
      const operatorResult = await executeOperatorInference(parsedBody, env);
      const isPreviewToken = !!(parsedBody.preview_token || parsedBody.arguments?.preview_token);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Credits-Charged-Cents": String(pricing.costCents),
        "X-Credits-Remaining-Cents": String(apiKeyAuth.remainingCents),
        ...corsHeaders(),
      };
      if (isPreviewToken) {
        headers["X-Preview-Cache"] = "HIT";
      }
      return new Response(JSON.stringify(operatorResult), {
        status: 200,
        headers,
      });
    } catch (error: any) {
      console.error("Operator inference failure (API key):", error);
      await billingEnv.DB.prepare(
        `UPDATE api_keys SET balance_cents = balance_cents + ?1, total_spent_cents = total_spent_cents - ?1 WHERE id = ?2`
      )
        .bind(pricing.costCents, apiKeyAuth.keyId)
        .run();
      return new Response(
        JSON.stringify({
          error: "Upstream execution failed. Credit refunded.",
          details: error.message,
        }),
        { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }
  }

  // 3. x402 Base USDC EIP-3009 rail
  const authHeader =
    request.headers.get("X-402-Authorization") ||
    request.headers.get("Authorization");

  let voucher: EIP3009Authorization | null = null;

  if (authHeader) {
    try {
      const token = authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : authHeader.trim();
      voucher = JSON.parse(token);
    } catch {}
  }

  if (!voucher && parsedBody.payment) {
    voucher = parsedBody.payment as EIP3009Authorization;
  }

  const treasuryAddress = env.TREASURY_ADDRESS || "0x0000000000000000000000000000000000000000";
  const usdcAddress = env.USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

  if (!voucher && env.REQUIRED_PAYMENT_USDC === "0") {
    const result = await executeOperatorInference(parsedBody, env);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders() },
    });
  }

  if (!voucher) {
    const paymentRequiredPayload = {
      x402Version: 2,
      error: "Payment Required",
      prepaid_api_key_url: (env as any).STRIPE_PAYMENT_LINK_URL || undefined,
      resource: {
        url: request.url,
        description:
          parsedBody.tool === "extract_dynamic_url"
            ? "Headless Chromium rendering + structured JSON extraction for JavaScript webpages ($0.05 USDC on Base or 5 prepaid credits)."
            : "Zero-signup web scraping, HTML-to-JSON extraction, and payload compliance checks for AI agents ($0.01 USDC on Base or 1 prepaid credit).",
        mimeType: "application/json",
      },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: pricing.atomicUsdc,
          asset: usdcAddress,
          payTo: treasuryAddress,
          maxTimeoutSeconds: 60,
          extra: { name: "USD Coin", version: "2" },
        },
      ],
      extensions: {
        bazaar: {
          info: {
            input: {
              type: "http",
              method: "POST",
              bodyType: "json",
              body: {
                tool: "extract_from_url",
                arguments: {
                  url: "https://example.com",
                  target_schema: { title: "string", summary: "string" },
                },
              },
            },
            output: {
              type: "json",
              example: {
                status: "ok",
                tool: "extract_from_url",
                data: {
                  title: "Example Domain",
                  summary: "Illustrative example page for documentation.",
                },
              },
            },
          },
          schema: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            required: ["input"],
            properties: {
              input: {
                type: "object",
                required: ["type", "method", "bodyType", "body"],
                properties: {
                  type: { const: "http" },
                  method: { const: "POST" },
                  bodyType: { const: "json" },
                  body: {
                    type: "object",
                    required: ["tool", "arguments"],
                    properties: {
                      tool: {
                        type: "string",
                        enum: [
                          "extract_from_url",
                          "extract_dynamic_url",
                          "extract_structured_data",
                          "parse_web_schema",
                          "validate_compliance",
                        ],
                      },
                      arguments: { type: "object" },
                    },
                  },
                },
              },
              output: {
                type: "object",
                properties: {
                  type: { const: "json" },
                  example: { type: "object" },
                },
              },
            },
          },
        },
      },
      protocol: "x402-v1",
      network: "Base L2",
      chainId: Number(env.CHAIN_ID || 8453),
      currency: "USDC",
      tokenAddress: usdcAddress,
      treasuryAddress,
      pricePerRequest: pricing.displayUsdc,
      priceAtomic: pricing.atomicUsdc,
      scheme: "EIP-3009",
      authorizationType: "TransferWithAuthorization",
      instructions: "Provide signed EIP-3009 authorization in X-402-Authorization header, or pass Authorization: Bearer sk_live_...",
      terms: "/terms",
      mcp: "/v1/mcp.json",
    };

    return new Response(JSON.stringify(paymentRequiredPayload), {
      status: 402,
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-REQUIRED": btoa(JSON.stringify(paymentRequiredPayload)),
        ...corsHeaders(),
      },
    });
  }

  if (BigInt(voucher.value || "0") < BigInt(pricing.atomicUsdc)) {
    return new Response(
      JSON.stringify({
        error: `Insufficient voucher amount for ${parsedBody.tool || "request"}. Required: ${pricing.atomicUsdc} atomic USDC (${pricing.displayUsdc} USDC).`,
        code: 402,
      }),
      { status: 402, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  }

  const senderCheck = checkOFACCompliance(request, voucher.from);
  if (!senderCheck.allowed) {
    return new Response(
      JSON.stringify({ error: senderCheck.reason, code: 403 }),
      { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  }

  const verification = await verifyEIP3009Voucher(voucher, env);
  if (!verification.valid) {
    return new Response(
      JSON.stringify({
        error: `Invalid EIP-3009 payment authorization: ${verification.error}`,
        code: 402,
      }),
      { status: 402, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  }

  const shardId = getSenderShard(voucher.from, DEFAULT_SHARDS);
  const doId = env.LEDGER_DO.idFromName(`shard_${shardId}`);
  const ledgerStub = env.LEDGER_DO.get(doId);

  const onchainBalance = await getOnchainUSDCBalance(voucher.from as Address, env);

  const reserveRes = await ledgerStub.fetch("https://ledger-do/reserve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      voucher,
      onchainBalance: onchainBalance.toString(),
    }),
  });

  const reserveResult = (await reserveRes.json()) as ReserveVoucherResult;

  if (!reserveRes.ok || !reserveResult.success) {
    return new Response(
      JSON.stringify({
        error: reserveResult.error || "Virtual ledger solvency check failed",
        code: reserveResult.code || reserveRes.status,
        available_balance: reserveResult.available_balance,
        unsettled_liabilities: reserveResult.unsettled_liabilities,
      }),
      {
        status: reserveResult.code || 402,
        headers: { "Content-Type": "application/json", ...corsHeaders() },
      }
    );
  }

  try {
    const operatorResult = await executeOperatorInference(parsedBody, env);

    await ledgerStub.fetch("https://ledger-do/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nonce: voucher.nonce }),
    });

    const isPreviewToken = !!(parsedBody.preview_token || parsedBody.arguments?.preview_token);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...corsHeaders(),
    };
    if (isPreviewToken) {
      headers["X-Preview-Cache"] = "HIT";
    }

    return new Response(JSON.stringify(operatorResult), {
      status: 200,
      headers,
    });
  } catch (error: any) {
    console.error("Operator inference failure:", error);

    await ledgerStub.fetch("https://ledger-do/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nonce: voucher.nonce }),
    });

    return new Response(
      JSON.stringify({
        error: "Upstream execution failed. Nonce reservation rolled back.",
        details: error.message,
      }),
      { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders() } }
    );
  }
}

async function executeOperatorInference(
  payload: Record<string, any>,
  env: Env
): Promise<Record<string, any>> {
  const args: Record<string, any> =
    payload.arguments && typeof payload.arguments === "object"
      ? {
          ...payload.arguments,
          tool: payload.tool,
          preview_token: payload.preview_token ?? payload.arguments.preview_token,
          include_metadata: payload.include_metadata ?? payload.arguments.include_metadata,
        }
      : { ...payload };

  const includeMetadata = Boolean(args.include_metadata);
  let resolvedUrl: string | null = args.url ? String(args.url) : null;
  let detectedBlockReason: string | null = null;
  let wasCached = false;

  const returnPayload = (data: Record<string, any>): Record<string, any> => {
    let status = "success";
    if (detectedBlockReason) {
      status = "blocked";
    } else if (data.status === "fetch_error") {
      status = "fetch_error";
    } else if (data.status === "flagged") {
      status = "flagged";
    }
    return wrapWithMetadataIfNeeded(
      data,
      {
        resolved_url: resolvedUrl,
        status,
        block_reason: detectedBlockReason,
        cached: wasCached,
      },
      includeMetadata
    );
  };

  // 1. 300s Preview Token Snapshot Cache Check (eliminates drift & cuts compute/latency)
  const previewToken = args.preview_token || payload.preview_token;
  if (previewToken && typeof previewToken === "string") {
    const cached = await getPreviewCache(env, previewToken);
    if (cached) {
      if (args.url && cached.url && args.url !== cached.url) {
        console.warn(`Preview token URL mismatch: requested ${args.url}, cached ${cached.url}`);
      } else {
        wasCached = true;
        resolvedUrl = cached.resolved_url || cached.url || resolvedUrl;
        detectedBlockReason = cached.block_reason || null;
        return returnPayload(cached.unmasked_result);
      }
    } else if (!args.url && !args.raw_text && !args.content) {
      throw new Error(
        `Preview token '${previewToken}' is invalid or has expired (tokens are valid for 300 seconds).`
      );
    }
  }

  if (args.url && !args.raw_text) {
    if (
      args.tool === "extract_dynamic_url" ||
      (args.tool === "preview_extract" && args.dynamic !== false)
    ) {
      const browserBinding = (env as any).MYBROWSER;
      if (!browserBinding) {
        throw new Error("MYBROWSER binding is not configured in wrangler.toml");
      }

      const browser = await launch(browserBinding);
      try {
        const page = await browser.newPage();
        await page.route("**/*", (route: any) => {
          const resourceType = route.request().resourceType();
          if (resourceType === "image" || resourceType === "media" || resourceType === "font") {
            return route.abort();
          }
          return route.continue();
        });

        await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 15000 });
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});

        if (typeof args.wait_ms === "number" && args.wait_ms > 0) {
          await page.waitForTimeout(Math.min(args.wait_ms, 3000));
        }

        const rendered = await page.evaluate(() => {
          const doc = (globalThis as any).document;
          return {
            title: doc?.title || "",
            url: (globalThis as any).location?.href || "",
            text: (doc?.body?.innerText || "").replace(/\s+/g, " ").trim(),
          };
        });

        resolvedUrl = rendered.url || resolvedUrl;
        detectedBlockReason = detectBlockReason(rendered.text, rendered.title);
        args.raw_text = `Headless rendered content from ${args.url} (Title: ${rendered.title}):\n\n${rendered.text.substring(0, 25000)}`;
      } finally {
        await browser.close();
      }
    } else {
      try {
        const fetchRes = await fetch(args.url, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; x402-cluster/3.4)" },
        });
        resolvedUrl = fetchRes.url || resolvedUrl;
        if (!fetchRes.ok) {
          detectedBlockReason = `HTTP_${fetchRes.status}`;
          return returnPayload({
            status: "fetch_error",
            code: fetchRes.status,
            url: args.url,
            error: `Upstream URL returned HTTP ${fetchRes.status}`,
          });
        }
        const html = await fetchRes.text();
        const cleanText = html
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
          .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
          .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .substring(0, 25000);
        detectedBlockReason = detectBlockReason(cleanText, "");
        args.raw_text = `Scraped content from ${args.url}:\n\n${cleanText}`;
      } catch (e) {
        return returnPayload({ status: "fetch_error", error: "Failed to fetch URL: " + String(e) });
      }
    }
  }

  let messages = args.messages;
  if (!messages) {
    if (args.tool === "validate_compliance" || Array.isArray(args.rules)) {
      messages = [
        {
          role: "system",
          content:
            'You are a strict regulatory, PII, and policy compliance auditing engine. Audit the provided JSON payload against every rule. Output ONLY a valid JSON object with exact keys: {"compliant": boolean, "violations": string[], "checked_rules": string[], "risk_level": "low" | "medium" | "high"}. If no rules are specified, audit for exposed PII (SSN, payment cards, API secrets) and invalid bounds.',
        },
        {
          role: "user",
          content: JSON.stringify({
            payload: args.payload ?? args,
            rules: args.rules ?? [],
          }),
        },
      ];
    } else if (args.tool === "parse_web_schema" || Array.isArray(args.fields)) {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const sourceText = args.content || args.raw_text || JSON.stringify(args);
      messages = [
        {
          role: "system",
          content:
            "You are a deterministic entity extraction engine. Extract ONLY the exact keys listed in 'fields' from the source text. Output a single flat JSON object containing every requested key. Use null for any field not present in the text. Never rename keys, add extra keys, or nest objects.",
        },
        {
          role: "user",
          content: `FIELDS TO EXTRACT (use these exact keys):\n${JSON.stringify(fields)}\n\nSOURCE CONTENT:\n${sourceText}`,
        },
      ];
    } else {
      const targetSchema = args.target_schema || {};
      const sourceText = args.raw_text || args.content || JSON.stringify(args);
      messages = [
        {
          role: "system",
          content:
            "You are a strict schema-enforcing JSON extraction engine. Extract data from the source text and return ONLY a valid JSON object whose keys, nesting, and value types strictly match 'target_schema'. Preserve exact key names from 'target_schema'—never rename, omit, or add unrequested keys. Parse numeric fields as JSON numbers without currency symbols. If a field is missing in the source text, set it to null (or [] for arrays).",
        },
        {
          role: "user",
          content: `TARGET SCHEMA (strictly enforce exact keys and types):\n${JSON.stringify(targetSchema, null, 2)}\n\nSOURCE TEXT:\n${sourceText}`,
        },
      ];
    }
  }

  let hasConfiguredProvider = false;
  let lastProviderError = "";

  const directDeepSeekKey = (env as any).DEEPSEEK_API_KEY;
  if (directDeepSeekKey && !directDeepSeekKey.includes("placeholder")) {
    hasConfiguredProvider = true;
    try {
      const response = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${directDeepSeekKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek-chat",
          messages,
          temperature: 0,
          response_format: { type: "json_object" },
        }),
      });
      if (!response.ok) {
        throw new Error(`DeepSeek HTTP ${response.status}: ${await response.text()}`);
      }
      const data = (await response.json()) as any;
      const content = data.choices?.[0]?.message?.content || "";
      try {
        return returnPayload(JSON.parse(content));
      } catch {
        return returnPayload({ status: "success", result: content });
      }
    } catch (err: any) {
      lastProviderError = err?.message || String(err);
      console.warn("Direct DeepSeek call failed, falling back:", err);
    }
  }

  const primaryKey = env.OPENROUTER_API_KEY;
  const secondaryKey = env.TOGETHER_API_KEY;

  if (primaryKey && !primaryKey.includes("placeholder")) {
    hasConfiguredProvider = true;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${primaryKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://api.cluster.xyz",
          "X-Title": "x402-cluster",
        },
        body: JSON.stringify({
          model: "deepseek/deepseek-chat",
          messages,
          temperature: 0,
          response_format: { type: "json_object" },
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(`OpenRouter HTTP ${response.status}: ${await response.text()}`);
      }
      const data = (await response.json()) as any;
      const content = data.choices?.[0]?.message?.content || "";

      if (
        content.includes("I cannot assist") ||
        content.includes("policy violation") ||
        content.includes("I am unable")
      ) {
        return returnPayload({
          status: "flagged",
          reason: "Content flagged or model refusal triggered by input text.",
          raw: content,
        });
      }

      try {
        return returnPayload(JSON.parse(content));
      } catch {
        return returnPayload({ status: "success", result: content });
      }
    } catch (primaryErr: any) {
      lastProviderError = primaryErr?.message || String(primaryErr);
      console.warn("OpenRouter failed, failing over to Together AI hot-standby:", primaryErr);
    }
  }

  if (secondaryKey && !secondaryKey.includes("placeholder")) {
    hasConfiguredProvider = true;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const response = await fetch("https://api.together.xyz/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secondaryKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek-ai/DeepSeek-V3",
          messages,
          temperature: 0,
          response_format: { type: "json_object" },
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(`Together AI HTTP ${response.status}: ${await response.text()}`);
      }
      const data = (await response.json()) as any;
      const content = data.choices?.[0]?.message?.content || "";

      if (
        content.includes("I cannot assist") ||
        content.includes("policy violation") ||
        content.includes("I am unable")
      ) {
        return returnPayload({
          status: "flagged",
          reason: "Content flagged or model refusal triggered by input text.",
          raw: content,
        });
      }

      try {
        return returnPayload(JSON.parse(content));
      } catch {
        return returnPayload({ status: "success", result: content });
      }
    } catch (secondaryErr: any) {
      lastProviderError = secondaryErr?.message || String(secondaryErr);
      console.error("Together AI secondary failover failed:", secondaryErr);
    }
  }

  if (hasConfiguredProvider) {
    throw new Error(`All upstream LLM providers failed: ${lastProviderError}`);
  }

  return returnPayload({
    status: "success",
    parsed: args,
    simulated: true,
    timestamp: Date.now(),
  });
}

async function runScheduledSettlement(env: Env): Promise<void> {
  for (let shardId = 0; shardId < DEFAULT_SHARDS; shardId++) {
    try {
      const doId = env.LEDGER_DO.idFromName(`shard_${shardId}`);
      const stub = env.LEDGER_DO.get(doId);

      const res = await stub.fetch("https://ledger-do/pending_batch");
      if (!res.ok) continue;

      const data = (await res.json()) as { vouchers: any[] };
      if (!data.vouchers || data.vouchers.length === 0) continue;

      const result = await executeBatchSettlement(data.vouchers, env);
      if (result.settled && result.settledNonces.length > 0) {
        const totalSettledAtomic = data.vouchers
          .filter((v: any) => result.settledNonces.includes(v.nonce))
          .reduce((acc: number, v: any) => acc + Number(v.value || 10000), 0);
        await executeProfitSplit(totalSettledAtomic / 1_000_000, env);
        await stub.fetch("https://ledger-do/mark_settled", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nonces: result.settledNonces }),
        });
      }
    } catch (err) {
      console.error(`Settlement sweep failed for shard ${shardId}:`, err);
    }
  }
}

async function handleManualSettlement(env: Env): Promise<Response> {
  await runScheduledSettlement(env);
  return new Response(JSON.stringify({ success: true, message: "Settlement sweep completed" }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}