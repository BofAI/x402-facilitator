import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { GasFreeAPIClient } from "@bankofai/x402-tron/gasfree";
import { ExactGasFreeTronScheme } from "@bankofai/x402-tron/gasfree/facilitator";
import { BoundedTronPendingSettlementStore, withSettlementSeller } from "../src/tron-pending-settlement.js";

const network = "tron:3448148188";
const address = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
const transaction = "a".repeat(64);
const requirements: PaymentRequirements = {
  scheme: "exact_gasfree", network, asset: address, amount: "1", payTo: address,
  maxTimeoutSeconds: 60, extra: {},
};
const payment = (nonce: number): PaymentPayload => ({
  x402Version: 2, accepted: requirements, payload: {
    signature: "mock-signature", gasfreeAddress: address, gasfree: {
      token: address, serviceProvider: address, user: address, receiver: address,
      value: "1", maxFee: "1", version: "1", deadline: "2000000000", nonce: String(nonce),
    },
  },
});

afterEach(() => vi.restoreAllMocks());

describe("bounded TRON settlement tracking", () => {
  it("rejects a new payment before submission when full and resumes the original relayer trace", async () => {
    const store = new BoundedTronPendingSettlementStore(network, 1, 1);
    const client = new GasFreeAPIClient("http://127.0.0.1:1");
    const submit = vi.spyOn(client, "submit").mockResolvedValue("test-trace");
    const poll = vi.spyOn(client, "waitForSuccess")
      .mockResolvedValue({ txnHash: transaction } as Awaited<ReturnType<typeof client.waitForSuccess>>)
      .mockRejectedValueOnce(new Error("mock timeout"));
    const signer = { readContract: async () => 100n } as ConstructorParameters<typeof ExactGasFreeTronScheme>[0];
    const scheme = new ExactGasFreeTronScheme(signer, { [network]: client }, { pendingSettlementStore: store });
    vi.spyOn(scheme, "verify").mockResolvedValue({ isValid: true, payer: address });

    expect(await scheme.settle(payment(1), requirements)).toMatchObject({ errorReason: "settlement_pending" });
    expect(await scheme.settle(payment(2), requirements)).toMatchObject({ errorReason: "settlement_store_unavailable" });
    const otherSeller = await withSettlementSeller("different-seller", () => scheme.settle(payment(1), requirements));
    expect(otherSeller).toMatchObject({ success: false, transaction: "", errorReason: "settlement_store_unavailable" });
    expect(otherSeller.extra?.gasfreeTraceId).toBeUndefined();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);

    expect(await scheme.settle(payment(1), requirements)).toMatchObject({ success: true, transaction });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenNthCalledWith(2, "test-trace");
    expect(await scheme.settle(payment(2), requirements)).toMatchObject({ success: true });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("releases an in-flight slot after an exception and never queues duplicate requests", async () => {
    const store = new BoundedTronPendingSettlementStore(network, 2, 1);
    const held = Promise.withResolvers<never>();
    const first = store.withLock("first", () => held.promise);
    const next = vi.fn(async () => "admitted");
    await expect(store.withLock("first", next)).rejects.toThrow();
    await expect(store.withLock("second", next)).rejects.toThrow();
    expect(next).not.toHaveBeenCalled();
    held.reject(new Error("failed before submission"));
    await expect(first).rejects.toThrow("failed before submission");
    await expect(store.withLock("second", next)).resolves.toBe("admitted");
  });
});
