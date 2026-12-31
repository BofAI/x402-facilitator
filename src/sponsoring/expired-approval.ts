import type { TronWeb } from "tronweb";
import type { Trc20ResourceSponsoringChain, Trc20SponsoringOperation } from "@bankofai/x402-tron-extensions";
import { recoverableChainBoundary } from "./recovery-errors.js";

const contractFailures = new Set(["REVERT", "BAD_JUMP_DESTINATION", "OUT_OF_MEMORY", "PRECOMPILED_CONTRACT",
  "STACK_TOO_SMALL", "STACK_TOO_LARGE", "ILLEGAL_OPERATION", "STACK_OVERFLOW", "OUT_OF_ENERGY",
  "OUT_OF_TIME", "JVM_STACK_OVER_FLOW", "TRANSFER_FAILED", "INVALID_CODE"]);

function empty(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0;
}

/** Worker only. A wall-clock timeout stops execution but cannot prove non-inclusion.
 * Read the solid head BEFORE checking absence, so a just-mined Approval cannot
 * slip between a negative lookup and the expiry check. */
export async function resolveExpiredApproval(tron: TronWeb, operation: Trc20SponsoringOperation,
  allowanceSufficient: Trc20ResourceSponsoringChain["allowanceSufficient"]): ReturnType<Trc20ResourceSponsoringChain["confirm"]> {
  const txID = operation.approvalTxID;
  const expiry = Number(operation.request.approvalExpiration);
  if (!Number.isSafeInteger(expiry) || expiry <= 0 || !/^[a-f\d]{64}$/i.test(txID) ||
      operation.request.approvalTxID.toLowerCase() !== txID.toLowerCase()) throw new Error("sponsor_invalid_approval");
  return recoverableChainBoundary(async () => {
    const block = await tron.solidityNode.request<{ Error?: string; block_header?: { raw_data?: { number: number; timestamp: number } } }>(
      "walletsolidity/getnowblock", {}, "post");
    const head = block?.block_header?.raw_data;
    if (!head || block.Error || !Number.isSafeInteger(head.number) || head.number <= 0 ||
        !Number.isSafeInteger(head.timestamp) || head.timestamp <= 0) throw new Error("sponsor_invalid_solid_block");
    if (head.timestamp <= expiry) return "unknown";
    const info = await tron.solidityNode.request<{ id: string; blockNumber: number; receipt?: { result?: string }; Error?: string; result?: string }>(
      "walletsolidity/gettransactioninfobyid", { value: txID }, "post");
    if (empty(info)) {
      const tx = await tron.solidityNode.request("walletsolidity/gettransactionbyid", { value: txID }, "post");
      if (empty(tx)) return "failed";
      throw new Error("sponsor_approval_receipt_unavailable");
    }
    const result = info?.receipt?.result;
    if (info?.Error || info?.id?.toLowerCase() !== txID.toLowerCase() || !Number.isSafeInteger(info.blockNumber) ||
        info.blockNumber <= 0 || info.blockNumber > head.number || !result) throw new Error("sponsor_invalid_approval_receipt");
    if (contractFailures.has(result)) return "failed";
    if (result !== "SUCCESS" || (info.result !== undefined && info.result !== "SUCCESS"))
      throw new Error("sponsor_invalid_approval_result");
    // A historical receipt alone cannot authorize spending today.
    return await allowanceSufficient(operation.request) ? "confirmed" : "failed";
  });
}
