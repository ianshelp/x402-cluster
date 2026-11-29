import type {
  Env,
  EIP3009Authorization,
  ReserveVoucherResult,
  NonceRecord,
  LiabilityRecord,
  DynamicService,
} from "./types";

interface SqlCursorLike {
  toArray?(): any[];
  one?(): any;
  [Symbol.iterator]?(): Iterator<any>;
}

interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
}

export class LedgerDO {
  private state: DurableObjectState;
  private env: Env;
  private sql?: SqlStorageLike;

  // In-memory fallback map for test environments where sql might be simulated
  private memNonces = new Map<string, NonceRecord>();
  private memLiabilities = new Map<string, LiabilityRecord>();
  private memServices = new Map<string, DynamicService>();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;

    const storage = this.state.storage as unknown as { sql?: SqlStorageLike };
    this.sql = storage.sql;

    this.initializeSchema();
  }

  private initializeSchema(): void {
    if (!this.sql) return;

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS nonces (
        nonce TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        value TEXT NOT NULL,
        valid_after INTEGER NOT NULL,
        valid_before INTEGER NOT NULL,
        v INTEGER NOT NULL,
        r TEXT NOT NULL,
        s TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('reserved', 'committed', 'settled', 'voided')),
        created_at INTEGER NOT NULL,
        settled_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS liabilities (
        sender TEXT PRIMARY KEY,
        unsettled_amount TEXT NOT NULL,
        cached_onchain_balance TEXT NOT NULL,
        last_balance_sync INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        schema_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private queryAll<T = any>(query: string, ...params: unknown[]): T[] {
    if (!this.sql) return [];
    try {
      const cursor = this.sql.exec(query, ...params);
      if (typeof cursor.toArray === "function") {
        return cursor.toArray() as T[];
      }
      if (cursor[Symbol.iterator]) {
        return Array.from(cursor as Iterable<T>);
      }
      return [];
    } catch (err) {
      console.error("SQL queryAll error:", err);
      return [];
    }
  }

  private queryOne<T = any>(query: string, ...params: unknown[]): T | null {
    if (!this.sql) return null;
    try {
      const cursor = this.sql.exec(query, ...params);
      if (typeof cursor.one === "function") {
        return cursor.one() as T | null;
      }
      const rows = this.queryAll<T>(query, ...params);
      return rows.length > 0 ? rows[0] : null;
    } catch (err) {
      console.error("SQL queryOne error:", err);
      return null;
    }
  }

  private execute(query: string, ...params: unknown[]): void {
    if (this.sql) {
      this.sql.exec(query, ...params);
    }
  }

  /**
   * Main HTTP dispatch handler for Gatekeeper and Treasurer actions.
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "POST" && path === "/reserve") {
        const body = (await request.json()) as {
          voucher: EIP3009Authorization;
          onchainBalance?: string;
        };
        const result = await this.reserveVoucher(body.voucher, body.onchainBalance);
        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : result.code || 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "POST" && path === "/commit") {
        const body = (await request.json()) as { nonce: string };
        const result = await this.commitVoucher(body.nonce);
        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "POST" && path === "/rollback") {
        const body = (await request.json()) as { nonce: string };
        const result = await this.rollbackVoucher(body.nonce);
        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "POST" && path === "/sync_balance") {
        const body = (await request.json()) as {
          sender: string;
          onchainBalance: string;
        };
        this.syncBalance(body.sender, body.onchainBalance);
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "GET" && path === "/stats") {
        let calls = 0, unsettledRaw = 0, settledRaw = 0;
        if (this.sql) {
          const row = this.queryOne<{ c: number; u: number; s: number }>(
            "SELECT COUNT(*) as c, COALESCE(SUM(CASE WHEN settled = 0 THEN CAST(value AS REAL) ELSE 0 END), 0) as u, COALESCE(SUM(CASE WHEN settled = 1 THEN CAST(value AS REAL) ELSE 0 END), 0) as s FROM nonces"
          );
          calls = Number(row?.c || 0);
          unsettledRaw = Number(row?.u || 0);
          settledRaw = Number(row?.s || 0);
        }
        return new Response(JSON.stringify({ calls, unsettledUsdc: unsettledRaw / 1_000_000, settledUsdc: settledRaw / 1_000_000 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (request.method === "GET" && path === "/pending_batch") {
        const minAmount = url.searchParams.get("min_amount") || "0";
        const vouchers = await this.getPendingBatch(minAmount);
        return new Response(JSON.stringify({ success: true, vouchers }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "POST" && path === "/mark_settled") {
        const body = (await request.json()) as { nonces: string[] };
        const result = await this.markSettled(body.nonces);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "GET" && path === "/services") {
        const services = await this.getServices();
        return new Response(JSON.stringify({ success: true, services }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "POST" && path === "/services") {
        const body = (await request.json()) as DynamicService;
        await this.registerService(body);
        return new Response(JSON.stringify({ success: true }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (request.method === "GET" && path === "/status") {
        const sender = url.searchParams.get("sender");
        const status = await this.getLiabilityStatus(sender || "");
        return new Response(JSON.stringify({ success: true, status }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ error: "Endpoint not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error: any) {
      return new Response(
        JSON.stringify({ error: error.message || "Internal DO Error" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * Atomically verifies the virtual ledger, checks on-chain solvency against
   * unsettled liabilities, and reserves the nonce.
   */
  async reserveVoucher(
    voucher: EIP3009Authorization,
    onchainBalanceOverride?: string
  ): Promise<ReserveVoucherResult> {
    const sender = voucher.from.toLowerCase();
    const nonce = voucher.nonce.toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    const voucherValue = BigInt(voucher.value);

    // 1. Replay check: Nonce must be unique
    if (this.sql) {
      const existing = this.queryOne<NonceRecord>(
        "SELECT * FROM nonces WHERE nonce = ? LIMIT 1",
        nonce
      );
      if (existing) {
        return {
          success: false,
          code: 409,
          error: `Nonce replay detected: ${nonce} is already ${existing.status}`,
        };
      }
    } else {
      if (this.memNonces.has(nonce)) {
        return {
          success: false,
          code: 409,
          error: `Nonce replay detected in memory: ${nonce}`,
        };
      }
    }

    // 2. Fetch current liabilities & cached balance
    let liability: LiabilityRecord | null = null;
    if (this.sql) {
      liability = this.queryOne<LiabilityRecord>(
        "SELECT * FROM liabilities WHERE sender = ? LIMIT 1",
        sender
      );
    } else {
      liability = this.memLiabilities.get(sender) || null;
    }

    const currentUnsettled = liability ? BigInt(liability.unsettled_amount) : 0n;
    let onchainBalance = liability ? BigInt(liability.cached_onchain_balance) : 0n;

    // Update on-chain balance if provided by caller (viem RPC verification)
    if (onchainBalanceOverride !== undefined) {
      onchainBalance = BigInt(onchainBalanceOverride);
    }

    // 3. Virtual Ledger Solvency check: available = cached_onchain - unsettled_liabilities
    const availableBalance = onchainBalance - currentUnsettled;
    if (availableBalance < voucherValue) {
      return {
        success: false,
        code: 402,
        error: `Insufficient virtual balance. Onchain: ${onchainBalance.toString()}, Unsettled: ${currentUnsettled.toString()}, Available: ${availableBalance.toString()}, Required: ${voucherValue.toString()}`,
        available_balance: availableBalance.toString(),
        unsettled_liabilities: currentUnsettled.toString(),
      };
    }

    // 4. Atomic lock: Insert nonce with status 'reserved'
    const newUnsettled = (currentUnsettled + voucherValue).toString();

    if (this.sql) {
      this.execute(
        `INSERT INTO nonces (nonce, sender, recipient, value, valid_after, valid_before, v, r, s, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?)`,
        nonce,
        sender,
        voucher.to.toLowerCase(),
        voucher.value,
        voucher.validAfter,
        voucher.validBefore,
        voucher.v,
        voucher.r,
        voucher.s,
        now
      );

      this.execute(
        `INSERT INTO liabilities (sender, unsettled_amount, cached_onchain_balance, last_balance_sync, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sender) DO UPDATE SET
           unsettled_amount = excluded.unsettled_amount,
           cached_onchain_balance = excluded.cached_onchain_balance,
           last_balance_sync = excluded.last_balance_sync,
           updated_at = excluded.updated_at`,
        sender,
        newUnsettled,
        onchainBalance.toString(),
        now,
        now
      );
    } else {
      const record: NonceRecord = {
        nonce,
        sender,
        recipient: voucher.to.toLowerCase(),
        value: voucher.value,
        valid_after: voucher.validAfter,
        valid_before: voucher.validBefore,
        v: voucher.v,
        r: voucher.r,
        s: voucher.s,
        status: "reserved",
        created_at: now,
      };
      this.memNonces.set(nonce, record);
      this.memLiabilities.set(sender, {
        sender,
        unsettled_amount: newUnsettled,
        cached_onchain_balance: onchainBalance.toString(),
        last_balance_sync: now,
        updated_at: now,
      });
    }

    return {
      success: true,
      available_balance: (availableBalance - voucherValue).toString(),
      unsettled_liabilities: newUnsettled,
    };
  }

  /**
   * Commits the voucher once inference execution completes successfully.
   */
  async commitVoucher(nonceHex: string): Promise<{ success: boolean; error?: string }> {
    const nonce = nonceHex.toLowerCase();
    if (this.sql) {
      const record = this.queryOne<NonceRecord>(
        "SELECT * FROM nonces WHERE nonce = ? LIMIT 1",
        nonce
      );
      if (!record) return { success: false, error: "Nonce not found" };

      this.execute(
        "UPDATE nonces SET status = 'committed' WHERE nonce = ?",
        nonce
      );
      return { success: true };
    } else {
      const record = this.memNonces.get(nonce);
      if (!record) return { success: false, error: "Nonce not found" };
      record.status = "committed";
      return { success: true };
    }
  }

  /**
   * Rolls back the voucher if external LLM inference failed or timed out.
   */
  async rollbackVoucher(nonceHex: string): Promise<{ success: boolean; error?: string }> {
    const nonce = nonceHex.toLowerCase();
    const now = Math.floor(Date.now() / 1000);

    if (this.sql) {
      const record = this.queryOne<NonceRecord>(
        "SELECT * FROM nonces WHERE nonce = ? LIMIT 1",
        nonce
      );
      if (!record) return { success: false, error: "Nonce not found" };

      if (record.status !== "reserved") {
        return { success: false, error: `Cannot rollback nonce with status ${record.status}` };
      }

      this.execute(
        "UPDATE nonces SET status = 'voided' WHERE nonce = ?",
        nonce
      );

      // Revert unsettled liability
      const liability = this.queryOne<LiabilityRecord>(
        "SELECT * FROM liabilities WHERE sender = ? LIMIT 1",
        record.sender
      );
      if (liability) {
        const currentUnsettled = BigInt(liability.unsettled_amount);
        const voucherVal = BigInt(record.value);
        const updated = currentUnsettled > voucherVal ? currentUnsettled - voucherVal : 0n;
        this.execute(
          "UPDATE liabilities SET unsettled_amount = ?, updated_at = ? WHERE sender = ?",
          updated.toString(),
          now,
          record.sender
        );
      }

      return { success: true };
    } else {
      const record = this.memNonces.get(nonce);
      if (!record) return { success: false, error: "Nonce not found" };
      if (record.status !== "reserved") {
        return { success: false, error: `Cannot rollback nonce in status: ${record.status}` };
      }
      record.status = "voided";

      const liability = this.memLiabilities.get(record.sender);
      if (liability) {
        const current = BigInt(liability.unsettled_amount);
        const val = BigInt(record.value);
        liability.unsettled_amount = (current > val ? current - val : 0n).toString();
        liability.updated_at = now;
      }
      return { success: true };
    }
  }

  /**
   * Syncs latest verified on-chain USDC balance into SQLite.
   */
  syncBalance(senderAddress: string, onchainBalance: string): void {
    const sender = senderAddress.toLowerCase();
    const now = Math.floor(Date.now() / 1000);

    if (this.sql) {
      this.execute(
        `INSERT INTO liabilities (sender, unsettled_amount, cached_onchain_balance, last_balance_sync, updated_at)
         VALUES (?, '0', ?, ?, ?)
         ON CONFLICT(sender) DO UPDATE SET
           cached_onchain_balance = excluded.cached_onchain_balance,
           last_balance_sync = excluded.last_balance_sync,
           updated_at = excluded.updated_at`,
        sender,
        onchainBalance,
        now,
        now
      );
    } else {
      const existing = this.memLiabilities.get(sender);
      if (existing) {
        existing.cached_onchain_balance = onchainBalance;
        existing.last_balance_sync = now;
        existing.updated_at = now;
      } else {
        this.memLiabilities.set(sender, {
          sender,
          unsettled_amount: "0",
          cached_onchain_balance: onchainBalance,
          last_balance_sync: now,
          updated_at: now,
        });
      }
    }
  }

  /**
   * Queries pending vouchers ready for on-chain batch settlement.
   */
  async getPendingBatch(minTotalAmount: string = "0"): Promise<NonceRecord[]> {
    if (this.sql) {
      return this.queryAll<NonceRecord>(
        "SELECT * FROM nonces WHERE status = 'committed' ORDER BY created_at ASC"
      );
    } else {
      return Array.from(this.memNonces.values()).filter(
        (n) => n.status === "committed"
      );
    }
  }

  /**
   * Marks nonces as settled following on-chain confirmation (5 blocks).
   */
  async markSettled(nonces: string[]): Promise<{ success: boolean; settledCount: number }> {
    const now = Math.floor(Date.now() / 1000);
    let count = 0;

    for (const rawNonce of nonces) {
      const nonce = rawNonce.toLowerCase();
      if (this.sql) {
        const record = this.queryOne<NonceRecord>(
          "SELECT * FROM nonces WHERE nonce = ? LIMIT 1",
          nonce
        );
        if (record && record.status === "committed") {
          this.execute(
            "UPDATE nonces SET status = 'settled', settled_at = ? WHERE nonce = ?",
            now,
            nonce
          );
          // Release liability
          const liability = this.queryOne<LiabilityRecord>(
            "SELECT * FROM liabilities WHERE sender = ? LIMIT 1",
            record.sender
          );
          if (liability) {
            const current = BigInt(liability.unsettled_amount);
            const val = BigInt(record.value);
            const updated = current > val ? current - val : 0n;
            this.execute(
              "UPDATE liabilities SET unsettled_amount = ?, updated_at = ? WHERE sender = ?",
              updated.toString(),
              now,
              record.sender
            );
          }
          count++;
        }
      } else {
        const record = this.memNonces.get(nonce);
        if (record && record.status === "committed") {
          record.status = "settled";
          record.settled_at = now;
          const liability = this.memLiabilities.get(record.sender);
          if (liability) {
            const current = BigInt(liability.unsettled_amount);
            const val = BigInt(record.value);
            liability.unsettled_amount = (current > val ? current - val : 0n).toString();
            liability.updated_at = now;
          }
          count++;
        }
      }
    }

    return { success: true, settledCount: count };
  }

  /**
   * Scaler dynamic services provisioning (Agent 5).
   */
  async registerService(service: DynamicService): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    if (this.sql) {
      this.execute(
        `INSERT INTO services (id, name, description, schema_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           schema_json = excluded.schema_json`,
        service.id,
        service.name,
        service.description,
        service.schema_json,
        now
      );
    } else {
      this.memServices.set(service.id, { ...service, created_at: now });
    }
  }

  async getServices(): Promise<DynamicService[]> {
    if (this.sql) {
      return this.queryAll<DynamicService>("SELECT * FROM services ORDER BY created_at ASC");
    } else {
      return Array.from(this.memServices.values());
    }
  }

  async getLiabilityStatus(senderAddress: string): Promise<LiabilityRecord | null> {
    const sender = senderAddress.toLowerCase();
    if (this.sql) {
      return this.queryOne<LiabilityRecord>(
        "SELECT * FROM liabilities WHERE sender = ? LIMIT 1",
        sender
      );
    } else {
      return this.memLiabilities.get(sender) || null;
    }
  }
}
