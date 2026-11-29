import type { Address, Hex } from "viem";

export interface Env {
  // Durable Object Namespace binding for sharded SQLite virtual ledger
  LEDGER_DO: DurableObjectNamespace;

  // KV Namespace binding for short-lived 300s preview tokens (eliminates snapshot drift)
  PREVIEW_KV?: KVNamespace;

  // Secrets injected via wrangler secret put
  OPENROUTER_API_KEY?: string;
  TOGETHER_API_KEY?: string;
  OPERATOR_PRIVATE_KEY?: string;
  TREASURER_PRIVATE_KEY?: string;

  // Environment variables
  CHAIN_ID?: string | number;
  USDC_ADDRESS?: string;
  TREASURY_ADDRESS?: string;
  SETTLEMENT_THRESHOLD_USDC?: string;
  REQUIRED_PAYMENT_USDC?: string;
  CONFIRMATION_BLOCKS?: string | number;

  // RPC Endpoints
  RPC_URL_1?: string;
  RPC_URL_2?: string;
  RPC_URL_3?: string;
}

/**
 * EIP-3009: Transfer With Authorization parameters
 */
export interface EIP3009Authorization {
  from: Address;
  to: Address;
  value: string; // Atomic units as string (e.g., "10000" for 0.0100 USDC with 6 decimals)
  validAfter: number;
  validBefore: number;
  nonce: Hex;
  v: number;
  r: Hex;
  s: Hex;
}

export type NonceStatus = "reserved" | "committed" | "settled" | "voided";

export interface NonceRecord {
  nonce: string;
  sender: string;
  recipient: string;
  value: string;
  valid_after: number;
  valid_before: number;
  v: number;
  r: string;
  s: string;
  status: NonceStatus;
  created_at: number;
  settled_at?: number | null;
}

export interface LiabilityRecord {
  sender: string;
  unsettled_amount: string; // Atomic units
  cached_onchain_balance: string; // Atomic units
  last_balance_sync: number;
  updated_at: number;
}

export interface DynamicService {
  id: string;
  name: string;
  description: string;
  schema_json: string;
  created_at: number;
}

export interface ReserveVoucherResult {
  success: boolean;
  error?: string;
  code?: number;
  available_balance?: string;
  unsettled_liabilities?: string;
}

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface MCPManifest {
  schema_version: string;
  name: string;
  description: string;
  version: string;
  pricing: {
    price_per_call: string;
    currency: string;
    network: string;
    scheme: string;
    contract: string;
  };
  endpoints: {
    execute: string;
    mcp: string;
    terms: string;
  };
  tools: MCPTool[];
}

export interface PreviewCacheEntry {
  url?: string;
  resolved_url?: string;
  block_reason?: string | null;
  schema_hash: string;
  unmasked_result: Record<string, any>;
  raw_text?: string;
  created_at: number;
}

