import {
  createPublicClient,
  createWalletClient,
  fallback,
  http,
  verifyTypedData,
  type Address,
  type Hex,
} from "viem";
import { base, baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import type { Env, EIP3009Authorization, NonceRecord } from "./types";

export const USDC_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "receiveWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;

export const TRANSFER_WITH_AUTHORIZATION_TYPE = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export const RECEIVE_WITH_AUTHORIZATION_TYPE = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/**
 * Creates viem Multi-RPC Fallback Client for high-availability reads.
 */
export function createPublicFallbackClient(env: Env) {
  const chainId = Number(env.CHAIN_ID || 8453);
  const chain = chainId === 84532 ? baseSepolia : base;

  const rpcUrls = [
    env.RPC_URL_1 || "https://mainnet.base.org",
    env.RPC_URL_2 || "https://base.llamarpc.com",
    env.RPC_URL_3 || "https://1rpc.io/base",
  ].filter(Boolean);

  const transport = fallback(
    rpcUrls.map((url) =>
      http(url, {
        timeout: 4000,
        retryCount: 2,
        retryDelay: 150,
      })
    )
  );

  return createPublicClient({
    chain,
    transport,
  });
}

/**
 * Encodes 65-byte EVM signature from r, s, v components.
 */
export function assembleSignature(r: Hex, s: Hex, v: number): Hex {
  const cleanR = r.replace(/^0x/, "").padStart(64, "0");
  const cleanS = s.replace(/^0x/, "").padStart(64, "0");
  const normV = v < 27 ? v + 27 : v;
  const vHex = normV.toString(16).padStart(2, "0");
  return `0x${cleanR}${cleanS}${vHex}` as Hex;
}

/**
 * Verifies EIP-3009 transfer/receive authorization voucher off-chain.
 */
export async function verifyEIP3009Voucher(
  auth: EIP3009Authorization,
  env: Env
): Promise<{ valid: boolean; error?: string }> {
  const now = Math.floor(Date.now() / 1000);
  const chainId = Number(env.CHAIN_ID || 8453);
  const usdcAddress = (env.USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as Address;
  const treasuryAddress = env.TREASURY_ADDRESS
    ? (env.TREASURY_ADDRESS.toLowerCase() as Address)
    : undefined;

  // 1. Recipient check
  if (treasuryAddress && auth.to.toLowerCase() !== treasuryAddress) {
    return {
      valid: false,
      error: `Invalid recipient address. Expected ${treasuryAddress}, received ${auth.to}`,
    };
  }

  // 2. Value check: Minimum required payment (e.g. 10000 atomic units = 0.0100 USDC)
  const requiredUsdc = parseFloat(env.REQUIRED_PAYMENT_USDC || "0.0100");
  const requiredAtomic = BigInt(Math.round(requiredUsdc * 1_000_000));
  if (BigInt(auth.value) < requiredAtomic) {
    return {
      valid: false,
      error: `Insufficient payment value. Expected >= ${requiredAtomic} atomic units, received ${auth.value}`,
    };
  }

  // 3. Circle EIP-3009 Validity Timing Guardrails
  if (auth.validAfter > now) {
    return {
      valid: false,
      error: `Authorization not yet active (validAfter: ${auth.validAfter}, now: ${now})`,
    };
  }

  // Check validBefore: Circle standard specifies >= 7 days buffer to allow batched settlement
  const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
  if (auth.validBefore < now + SEVEN_DAYS_SECONDS) {
    return {
      valid: false,
      error: `Authorization expires too soon. Must be valid for at least 7 days (validBefore: ${auth.validBefore})`,
    };
  }

  // 4. Assemble 65-byte hex signature
  const signature = assembleSignature(auth.r, auth.s, auth.v);

  const domain = {
    name: chainId === 84532 ? "USDC" : "USD Coin",
    version: "2",
    chainId,
    verifyingContract: usdcAddress,
  } as const;

  const message = {
    from: auth.from,
    to: auth.to,
    value: BigInt(auth.value),
    validAfter: BigInt(auth.validAfter),
    validBefore: BigInt(auth.validBefore),
    nonce: auth.nonce,
  };

  try {
    // Try TransferWithAuthorization first
    const isTransferValid = await verifyTypedData({
      address: auth.from,
      domain,
      types: TRANSFER_WITH_AUTHORIZATION_TYPE,
      primaryType: "TransferWithAuthorization",
      message,
      signature,
    });

    if (isTransferValid) {
      return { valid: true };
    }

    // Try ReceiveWithAuthorization
    const isReceiveValid = await verifyTypedData({
      address: auth.from,
      domain,
      types: RECEIVE_WITH_AUTHORIZATION_TYPE,
      primaryType: "ReceiveWithAuthorization",
      message,
      signature,
    });

    if (isReceiveValid) {
      return { valid: true };
    }

    return { valid: false, error: "Cryptographic signature verification failed for EIP-3009 authorization" };
  } catch (err: any) {
    return { valid: false, error: `Signature verification error: ${err.message}` };
  }
}

/**
 * Reads verified on-chain USDC balance via fallback RPC pool.
 */
export async function getOnchainUSDCBalance(
  account: Address,
  env: Env
): Promise<bigint> {
  const client = createPublicFallbackClient(env);
  const usdcAddress = (env.USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as Address;

  try {
    const balance = await client.readContract({
      address: usdcAddress,
      abi: USDC_ABI,
      functionName: "balanceOf",
      args: [account],
    });
    return balance as bigint;
  } catch (err) {
    console.error("Failed to read on-chain USDC balance:", err);
    return 0n;
  }
}

export interface SettlementBatchResult {
  settled: boolean;
  totalVouchers: number;
  totalAmountAtomic: string;
  txHash?: Hex;
  settledNonces: string[];
  error?: string;
}

/**
 * Batched settlement logic for Agent 4 (Treasurer).
 * Enforces dynamic EIP-1559 gas calculation (+15% bump) and 5-block finality buffer.
 */
export async function executeBatchSettlement(
  vouchers: NonceRecord[],
  env: Env
): Promise<SettlementBatchResult> {
  if (vouchers.length === 0) {
    return {
      settled: false,
      totalVouchers: 0,
      totalAmountAtomic: "0",
      settledNonces: [],
      error: "No pending vouchers to settle",
    };
  }

  // Calculate batch value
  let totalAtomic = 0n;
  for (const v of vouchers) {
    totalAtomic += BigInt(v.value);
  }

  const thresholdUsdc = parseFloat(env.SETTLEMENT_THRESHOLD_USDC || "12.50");
  const thresholdAtomic = BigInt(Math.round(thresholdUsdc * 1_000_000));

  if (totalAtomic < thresholdAtomic) {
    return {
      settled: false,
      totalVouchers: vouchers.length,
      totalAmountAtomic: totalAtomic.toString(),
      settledNonces: [],
      error: `Batch value (${totalAtomic} atomic units) is below threshold (${thresholdAtomic})`,
    };
  }

  const client = createPublicFallbackClient(env);
  const chainId = Number(env.CHAIN_ID || 8453);
  const chain = chainId === 84532 ? baseSepolia : base;
  const usdcAddress = (env.USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as Address;
  const settledNonces: string[] = [];

  const treasurerKey = env.TREASURER_PRIVATE_KEY;
  if (!treasurerKey || treasurerKey.startsWith("0x0000000000000000000000000000000000000000")) {
    // Dry-run mode for testing or unconfigured signer
    console.log(
      `[TREASURER DRY-RUN] Settle batch of ${vouchers.length} vouchers totaling ${totalAtomic} atomic USDC units.`
    );
    return {
      settled: true,
      totalVouchers: vouchers.length,
      totalAmountAtomic: totalAtomic.toString(),
      settledNonces: vouchers.map((v) => v.nonce),
      txHash: "0x0000000000000000000000000000000000000000000000000000000000000001" as Hex,
    };
  }

  const account = privateKeyToAccount(treasurerKey as Hex);
  const walletClient = createWalletClient({
    account,
    chain,
    transport: fallback([
      http(env.RPC_URL_1 || "https://mainnet.base.org"),
      http(env.RPC_URL_2 || "https://base.llamarpc.com"),
      http(env.RPC_URL_3 || "https://1rpc.io/base"),
    ]),
  });

  try {
    // Dynamic EIP-1559 15% replacement buffer
    const feeHistory = await client.estimateFeesPerGas();
    const maxFeePerGas = feeHistory.maxFeePerGas
      ? (feeHistory.maxFeePerGas * 115n) / 100n
      : undefined;
    const maxPriorityFeePerGas = feeHistory.maxPriorityFeePerGas
      ? (feeHistory.maxPriorityFeePerGas * 115n) / 100n
      : undefined;

    let lastTxHash: Hex | undefined;

    for (const voucher of vouchers) {
      const txHash = await walletClient.writeContract({
        address: usdcAddress,
        abi: USDC_ABI,
        functionName: "receiveWithAuthorization",
        args: [
          voucher.sender as Address,
          voucher.recipient as Address,
          BigInt(voucher.value),
          BigInt(voucher.valid_after),
          BigInt(voucher.valid_before),
          voucher.nonce as Hex,
          voucher.v,
          voucher.r as Hex,
          voucher.s as Hex,
        ],
        maxFeePerGas,
        maxPriorityFeePerGas,
      });

      lastTxHash = txHash;

      // Enforce 5-block confirmation buffer for finality
      const confirmations = Number(env.CONFIRMATION_BLOCKS || 5);
      await client.waitForTransactionReceipt({
        hash: txHash,
        confirmations,
      });

      settledNonces.push(voucher.nonce);
    }

    return {
      settled: true,
      totalVouchers: settledNonces.length,
      totalAmountAtomic: totalAtomic.toString(),
      txHash: lastTxHash,
      settledNonces,
    };
  } catch (err: any) {
    return {
      settled: false,
      totalVouchers: settledNonces.length,
      totalAmountAtomic: totalAtomic.toString(),
      settledNonces,
      error: `Settlement execution failed: ${err.message}`,
    };
  }
}



export async function executeProfitSplit(totalSettledUsdc: number, env: any) {
  if (!env.REINVESTMENT_ADDRESS || env.REINVESTMENT_ADDRESS === "0x0000000000000000000000000000000000000000") {
    console.log("Skipping 70/30 split: Update REINVESTMENT_ADDRESS in wrangler.toml first.");
    return;
  }
  try {
    const viem = await import('viem');
    const viemAcc = await import('viem/accounts');
    const viemChains = await import('viem/chains');
    const account = viemAcc.privateKeyToAccount(env.TREASURER_PRIVATE_KEY);
    const client = viem.createWalletClient({ account, chain: viemChains.base, transport: viem.http(env.RPC_URL_1 || 'https://mainnet.base.org') });
    
    const amountToReinvest = totalSettledUsdc * 0.30;
    if (amountToReinvest < 0.000001) return;
    
    const amountAtomic = viem.parseUnits(amountToReinvest.toFixed(6), 6);
    const hash = await client.writeContract({
      address: env.USDC_ADDRESS,
      abi: [{ name: 'transfer', type: 'function', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }], outputs: [{ type: 'bool' }] }],
      functionName: 'transfer',
      args: [env.REINVESTMENT_ADDRESS, amountAtomic]
    });
    console.log("70/30 Split Executed. 30% sent to Reinvestment:", hash);
  } catch (e) {
    console.error("Profit split failed:", e);
  }
}
