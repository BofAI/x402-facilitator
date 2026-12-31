import { describe, expect, it, vi } from "vitest";
import type { TronWeb } from "tronweb";
import type { Trc20SponsoringOperation } from "@bankofai/x402-tron-extensions";
import { resolveExpiredApproval } from "../src/sponsoring/expired-approval.js";

const txID = "a".repeat(64);
const expiry = 10000;
const head = { block_header: { raw_data: { number: 10, timestamp: expiry + 1 } } };
const receipt = { id: txID, blockNumber: 9, receipt: { result: "SUCCESS" } };
const operation = { approvalTxID: txID, request: { approvalTxID: txID, approvalExpiration: String(expiry) } } as Trc20SponsoringOperation;

describe("solidified evidence for expired Approval", () => {
  it.each([
    ["missing block", {}, {}],
    ["wrong ID", head, { ...receipt, id: "b".repeat(64) }],
    ["future block", head, { ...receipt, blockNumber: 11 }],
    ["missing contract result", head, { ...receipt, receipt: {} }],
    ["unrecognized result", head, { ...receipt, receipt: { result: "PENDING" } }],
    ["RPC error", head, { Error: "unavailable" }],
    ["invalid receipt", head, []],
    ["missing receipt with existing transaction", head, {}, { txID }],
    ["timeout", head, new Error("timeout")],
  ] as const)("keeps the reservation on %s", async (_, block, info, transaction = {}) => {
    const tron = { solidityNode: { request: async (path: string) => {
      if (path === "walletsolidity/getnowblock") return block;
      if (path === "walletsolidity/gettransactionbyid") return transaction;
      if (info instanceof Error) throw info;
      return info;
    } } } as unknown as TronWeb;
    const allowance = vi.fn(async () => true);
    await expect(resolveExpiredApproval(tron, operation, allowance)).rejects.toThrow();
    expect(allowance).not.toHaveBeenCalled();
  });
});
