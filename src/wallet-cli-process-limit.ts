import { AsyncLocalStorage } from "node:async_hooks";
import { WalletCliExecutionError } from "@bankofai/agent-wallet";
import { WalletCliClient, type WalletCliClientOptions, type WalletCliRunContract } from "@bankofai/agent-wallet/advanced";
import type { SettleResponse } from "@x402/core/types";
import { Counter, Gauge } from "prom-client";
import { registry } from "./metrics-registry.js";

const MAX_QUEUED = 4;
const QUEUE_WAIT_MS = 30_000;
const refundAdmission = new AsyncLocalStorage<{ busy?: WalletCliBusyError }>();

const active = new Gauge({
  name: "wallet_cli_active_operations",
  help: "Wallet CLI commands holding a process slot",
  registers: [registry],
});

const queued = new Gauge({
  name: "wallet_cli_queued_operations",
  help: "Wallet CLI commands waiting for a process slot",
  registers: [registry],
});

const rejected = new Counter({
  name: "wallet_cli_admission_rejections_total",
  help: "Wallet CLI commands rejected before starting a child process",
  labelNames: ["reason"],
  registers: [registry],
});

export class WalletCliBusyError extends Error {
  constructor(reason: "queue_full" | "queue_timeout") {
    super("wallet_cli_busy");
    rejected.inc({ reason });
    const admission = refundAdmission.getStore();
    if (admission) admission.busy = this;
  }
}

/** The EVM SDK wraps refund authorizer failures in a regular settlement result. */
export async function preserveWalletCliRefundBusy(settle: () => Promise<SettleResponse>): Promise<SettleResponse> {
  const admission: { busy?: WalletCliBusyError } = {};
  const result = await refundAdmission.run(admission, settle);
  if (admission.busy && !result.success && !result.transaction &&
      result.errorReason === "invalid_batch_settlement_evm_refund_transaction_failed" &&
      result.errorMessage === admission.busy.message) {
    throw admission.busy;
  }
  return result;
}

const aborted = () => new WalletCliExecutionError("wallet-cli operation was aborted", "aborted");

/** Use one client per Facilitator so all networks share the same process slots
 * and a single SDK metadata handshake. */
export class LimitedWalletCliClient extends WalletCliClient {
  private inFlight = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(options: WalletCliClientOptions, private readonly maxConcurrent: number) {
    super(options);
  }

  override async run<T>(args: string[], contract: WalletCliRunContract<T>) {
    await this.acquire(contract.signal);
    try {
      return await super.run(args, contract);
    } finally {
      const next = this.waiting.shift();
      if (next) {
        queued.set(this.waiting.length);
        next();
      } else {
        active.set(--this.inFlight);
      }
    }
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw aborted();
    if (this.inFlight < this.maxConcurrent) {
      active.set(++this.inFlight);
      return;
    }
    if (this.waiting.length >= MAX_QUEUED) throw new WalletCliBusyError("queue_full");

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const ready = () => {
        cleanup();
        resolve();
      };
      const cancel = (error: Error) => {
        const index = this.waiting.indexOf(ready);
        if (index === -1) return;
        this.waiting.splice(index, 1);
        queued.set(this.waiting.length);
        cleanup();
        reject(error);
      };
      const onAbort = () => cancel(aborted());
      const timer = setTimeout(() => cancel(new WalletCliBusyError("queue_timeout")), QUEUE_WAIT_MS);
      timer.unref();
      this.waiting.push(ready);
      queued.set(this.waiting.length);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
