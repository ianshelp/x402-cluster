/**
 * OFAC Sanctions Compliance Module
 * Edge verification for sanctioned jurisdictions and SDN address lists.
 */

// ISO 3166-1 alpha-2 country codes subject to comprehensive US OFAC sanctions
export const SANCTIONED_COUNTRIES = new Set<string>([
  "CU", // Cuba
  "IR", // Iran
  "KP", // North Korea
  "SY", // Syria
  "RU", // Russia (including restricted occupied regions of Ukraine)
]);

// High-profile sanctioned EVM addresses on Base / Ethereum SDN list (normalized lowercase)
export const OFAC_SANCTIONED_ADDRESSES = new Set<string>([
  // Tornado Cash core routers & pools
  "0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c",
  "0x7ffaa579470902ab988b6b10333fa0201932e55a",
  "0x72a5843cc08275c8171e549c9964d019e50002ee",
  "0xd882cfc20f52f2599d84b8e8d58c7fb62cfe344b",
  "0x901bb9583b24d97e995513c6778dc6888ab6870e",
  "0xa7e5d5a720f06526557c513402f2e6d5fa20b008",
  "0x261b624fa8d14d24177d70b55502a5c48b28f731",
  "0x1da5821544e25c636c1417ba96ade4cf6d2f9b5a",
  // Ronin / Lazarus Group associated addresses
  "0x098b716b8aaf21512996dc57eb0615e2383e2f96",
  "0xa0e1c89ef1a489c9c7de96311ed5ce5d32c20e4b",
  "0x53b693651dbd9480c109355760835d10731c3696",
  "0x3cffd56b46b7e4390f05ed81792f0259050e6832",
  "0x5360b283557e177835f5538acbe206371c826715",
]);

export interface ComplianceCheckResult {
  allowed: boolean;
  status: number;
  reason?: string;
}

/**
 * Validates request IP geolocation and optional EVM sender address against OFAC rules.
 */
export function checkOFACCompliance(
  request: Request,
  senderAddress?: string
): ComplianceCheckResult {
  // 1. Edge Geolocation Verification via Cloudflare CF properties
  const cf = (request as unknown as { cf?: { country?: string } }).cf;
  const countryCode = cf?.country?.toUpperCase();

  if (countryCode && SANCTIONED_COUNTRIES.has(countryCode)) {
    return {
      allowed: false,
      status: 403,
      reason: `Access restricted from sanctioned jurisdiction: ${countryCode}`,
    };
  }

  // 2. Sender Address SDN Verification
  if (senderAddress) {
    const normalized = senderAddress.toLowerCase();
    if (OFAC_SANCTIONED_ADDRESSES.has(normalized)) {
      return {
        allowed: false,
        status: 403,
        reason: `EVM address is flagged under OFAC SDN sanctions list: ${senderAddress}`,
      };
    }
  }

  return { allowed: true, status: 200 };
}
