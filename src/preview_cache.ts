import type { PreviewCacheEntry } from "./types";

export const PREVIEW_CACHE_TTL_SECONDS = 300;

// In-memory fallback if PREVIEW_KV is not bound (e.g., local tests or fallback environments)
const memPreviewCache = new Map<string, { entry: PreviewCacheEntry; expires_at: number }>();

/**
 * Generates a high-entropy preview token prefixed with 'prev_'.
 */
export function generatePreviewToken(): string {
  return "prev_" + crypto.randomUUID().replace(/-/g, "");
}

/**
 * Computes a deterministic 16-character SHA-256 hash of a schema or field list
 * regardless of key ordering.
 */
export async function computeSchemaHash(schemaOrFields: any): Promise<string> {
  try {
    const normalized =
      typeof schemaOrFields === "object" && schemaOrFields !== null
        ? JSON.stringify(schemaOrFields, Object.keys(schemaOrFields).sort())
        : String(schemaOrFields ?? "");
    const data = new TextEncoder().encode(normalized);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .substring(0, 16);
  } catch {
    return "nohash";
  }
}

/**
 * Saves a preview cache entry to Cloudflare Workers KV (with expirationTtl: 300),
 * or into memory fallback if PREVIEW_KV is not bound.
 */
export async function savePreviewCache(
  env: { PREVIEW_KV?: KVNamespace },
  token: string,
  entry: PreviewCacheEntry
): Promise<void> {
  if (env.PREVIEW_KV) {
    await env.PREVIEW_KV.put(token, JSON.stringify(entry), {
      expirationTtl: PREVIEW_CACHE_TTL_SECONDS,
    });
  } else {
    memPreviewCache.set(token, {
      entry,
      expires_at: Date.now() + PREVIEW_CACHE_TTL_SECONDS * 1000,
    });
  }
}

/**
 * Retrieves a preview cache entry from Cloudflare Workers KV or memory fallback.
 * Returns null if expired or not found.
 */
export async function getPreviewCache(
  env: { PREVIEW_KV?: KVNamespace },
  token: string
): Promise<PreviewCacheEntry | null> {
  if (env.PREVIEW_KV) {
    const raw = await env.PREVIEW_KV.get(token, "json");
    return raw as PreviewCacheEntry | null;
  }
  const item = memPreviewCache.get(token);
  if (!item) return null;
  if (Date.now() > item.expires_at) {
    memPreviewCache.delete(token);
    return null;
  }
  return item.entry;
}

/**
 * Resets the in-memory fallback cache (used for testing).
 */
export function clearMemPreviewCache(): void {
  memPreviewCache.clear();
}

/**
 * Masks populated schema values with type placeholders, while preserving
 * preview_token and _preview_token unmasked for client use.
 */
export function maskPreviewOutput(value: any): any {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length === 0 ? "" : `<populated: string (${value.length} chars)>`;
  }
  if (typeof value === "number") return "<populated: number>";
  if (typeof value === "boolean") return "<populated: boolean>";
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const first = maskPreviewOutput(value[0]);
    return value.length === 1
      ? [first]
      : [first, `... (+${value.length - 1} more items)`];
  }
  if (typeof value === "object") {
    if (
      value.status === "fetch_error" ||
      value.status === "deepseek_error" ||
      value.status === "flagged"
    ) {
      return value;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "preview_token" || k === "_preview_token") {
        out[k] = v;
      } else {
        out[k] = maskPreviewOutput(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Detects common block and challenge signals in page text/title.
 */
export function detectBlockReason(text: string, title: string = ""): string | null {
  const lower = `${title} ${text}`.toLowerCase();
  if (
    lower.includes("cf-turnstile") ||
    lower.includes("cloudflare turnstile") ||
    lower.includes("checking if the site connection is secure") ||
    lower.includes("just a moment...") ||
    lower.includes("enable javascript and cookies to continue")
  ) {
    return "cloudflare_turnstile";
  }
  if (
    lower.includes("recaptcha") ||
    lower.includes("hcaptcha") ||
    lower.includes("verify you are human") ||
    lower.includes("please complete the security check") ||
    lower.includes("bot detection")
  ) {
    return "captcha_detected";
  }
  if (
    lower.includes("please log in") ||
    lower.includes("sign in to continue") ||
    lower.includes("login required") ||
    lower.includes("members only")
  ) {
    return "login_wall";
  }
  if (
    lower.includes("access denied") ||
    lower.includes("403 forbidden") ||
    lower.includes("error 1020 ray id") ||
    lower.includes("blocked by perimeterx")
  ) {
    return "access_denied";
  }
  return null;
}

export interface ExecutionMetadata {
  resolved_url: string | null;
  status: string;
  block_reason: string | null;
  cached: boolean;
  preview_token?: string;
}

/**
 * Wraps output in { data, meta } envelope when includeMetadata is true.
 * Returns pure data object when false (preserving strict flat schema).
 */
export function wrapWithMetadataIfNeeded<T extends Record<string, any>>(
  data: T,
  meta: ExecutionMetadata,
  includeMetadata: boolean = false
): T | { data: T; meta: ExecutionMetadata } {
  if (!includeMetadata) {
    return data;
  }
  return {
    data,
    meta,
  };
}
