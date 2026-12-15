import { AsyncLocalStorage } from "node:async_hooks";
import type {
  TronPendingSettlement,
  TronPendingSettlementStore,
} from "@bankofai/x402-tron/exact/facilitator";
import { Counter, Gauge } from "prom-client";
import { registry } from "./metrics-registry.js";
import { requireOriginalTronSettlement } from "./permit2-replay.js";

const slotsUsed = new Gauge({
  name: "tron_settlement_slots_used",
  help: "TRON settlement slots occupied by pending records or active attempts",
  labelNames: ["network"],
  registers: [registry],
});

const rejections = new Counter({
  name: "tron_settlement_admission_rejections_total",
  help: "TRON settlement attempts rejected before submission or reconciliation",
  labelNames: ["network", "reason"],
  registers: [registry],
});

// The SDK keys payments by payload and terms, which do not include the HTTP seller.
const settlementSeller = new AsyncLocalStorage<string | null>();

export function withSettlementSeller<T>(sellerId: string | null, settle: () => Promise<T>): Promise<T> {
  return settlementSeller.run(sellerId, settle);
}

interface Slot {
  readonly sellerId: string | null;
  active: boolean;
  record?: TronPendingSettlement;
}

/** Reserve storage before submission. An unresolved record stays available for
 * reconciliation even when every slot is occupied. */
export class BoundedTronPendingSettlementStore implements TronPendingSettlementStore {
  private readonly slots = new Map<string, Slot>();
  private activeAttempts = 0;

  constructor(
    private readonly network: string,
    private readonly maxSlots = 2048,
    private readonly maxActiveAttempts = 64,
  ) {
    slotsUsed.set({ network }, 0);
  }

  async get(key: string): Promise<TronPendingSettlement | undefined> {
    return this.slots.get(key)?.record;
  }

  async set(key: string, record: TronPendingSettlement): Promise<void> {
    const slot = this.slots.get(key);
    if (!slot?.active) throw new Error("TRON settlement requires an active slot");
    slot.record = record;
  }

  async delete(key: string): Promise<void> {
    const slot = this.slots.get(key);
    if (slot) slot.record = undefined;
  }

  private reject(reason: "busy" | "concurrency" | "capacity" | "seller_mismatch"): never {
    rejections.inc({ network: this.network, reason });
    throw new Error(`TRON settlement admission rejected: ${reason}`);
  }

  async withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    let slot = this.slots.get(key);
    const sellerId = settlementSeller.getStore() ?? null;
    // Reject before matching a consumed nonce or letting the SDK read/delete the record.
    if (slot && slot.sellerId !== sellerId) this.reject("seller_mismatch");
    requireOriginalTronSettlement(slot?.record?.transaction);
    if (slot?.active) this.reject("busy");
    if (this.activeAttempts >= this.maxActiveAttempts) this.reject("concurrency");
    if (!slot) {
      if (this.slots.size >= this.maxSlots) this.reject("capacity");
      slot = { sellerId, active: false };
      this.slots.set(key, slot);
      slotsUsed.set({ network: this.network }, this.slots.size);
    }
    slot.active = true;
    this.activeAttempts++;
    try {
      return await action();
    } finally {
      this.activeAttempts--;
      slot.active = false;
      if (!slot.record) {
        this.slots.delete(key);
        slotsUsed.set({ network: this.network }, this.slots.size);
      }
    }
  }
}
