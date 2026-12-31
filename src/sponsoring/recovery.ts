import type { Trc20ResourceLeg, Trc20ResourceSponsoringChain, Trc20SponsoringOperation, Trc20SponsoringCoordinator } from "@bankofai/x402-tron-extensions";
import { ApprovalPendingError, RecoverableChainError, ReclaimValidationError } from "./recovery-errors.js";

/** Timed-out business actions cannot hold resources hostage. Only query pairs
 * present in the local operation, and never reclaim more than its reservation. */
export async function recoverExpiredOperation(
  operation: Trc20SponsoringOperation,
  store: Pick<Trc20SponsoringCoordinator, "get" | "save">,
  chain: Trc20ResourceSponsoringChain,
  delegated: (operation: Trc20SponsoringOperation, leg: Trc20ResourceLeg) => Promise<bigint>,
  businessDeadline = 0,
): Promise<Trc20SponsoringOperation> {
  let current = (await store.get(operation.key))!;
  const errors: unknown[] = [];
  const pendingConfirmations: string[] = [];
  // Isolate chain failures, but let persistence failures stop all further writes.
  async function attempt<T>(action: () => Promise<T>): Promise<T | undefined> {
    try { return await action(); }
    catch (error) {
      if (!(error instanceof RecoverableChainError)) throw error;
      errors.push(error);
      return undefined;
    }
  }
  // An Approval may expire before the 8-minute business deadline. In that
  // window only resolve its receipt, never start early forced reclamation.
  const reclaimable = Date.now() >= businessDeadline ? current.plan.legs : [];
  for (const leg of reclaimable) {
    const outstanding = await attempt(() => delegated(current, leg));
    if (outstanding === undefined) continue;
    if (outstanding < 0n || outstanding > leg.stakeSun) throw new Error("sponsor_capacity_inconsistent");
    if (outstanding === 0n) continue;
    let action = current.actions.find(action => action.kind === "undelegate" && action.resource === leg.resource);
    if (action?.status === "confirmed") throw new Error("sponsor_capacity_inconsistent");
    if (!action || action.status === "failed") {
      let prepared;
      try { prepared = await attempt(() => chain.prepareUndelegate(current.request, { ...leg, stakeSun: outstanding })); }
      catch (error) {
        if (error instanceof ApprovalPendingError) continue;
        throw error;
      }
      if (!prepared) continue;
      action = { ...prepared, kind: "undelegate", resource: leg.resource, status: "prepared" };
      current = await store.save({ ...current, status: "failed_recovering", recoveryStartedAtMs: current.recoveryStartedAtMs ?? Date.now(),
        actions: [...current.actions.filter(item => item.kind !== "undelegate" || item.resource !== leg.resource), action] });
    }
    if (action.status === "prepared") {
      let broadcastError: RecoverableChainError | ReclaimValidationError | undefined;
      try {
        const txID = await chain.broadcast(action);
        if (txID !== action.txID) throw new RecoverableChainError(new Error("broadcast_txid_mismatch"));
      } catch (error) {
        if (!(error instanceof RecoverableChainError) && !(error instanceof ReclaimValidationError)) throw error;
        broadcastError = error;
      }
      // The original txID may have reached TRON in this or an earlier process.
      action = { ...action, status: "unknown" };
      current = await store.save({ ...current, actions: current.actions.map(item => item.txID === action!.txID ? action! : item) });
      if (broadcastError instanceof ReclaimValidationError) throw broadcastError;
      if (broadcastError) { errors.push(broadcastError); continue; }
    }
    pendingConfirmations.push(action.txID);
  }
  // Receipt polling must not delay submission of the other resource's reclaim.
  for (const txID of pendingConfirmations) {
    const status = await attempt(() => chain.confirm(txID));
    if (status === undefined) continue;
    current = await store.save({ ...current, actions: current.actions.map(item => item.txID === txID ? { ...item, status } : item) });
  }
  // The SDK prepares Approval before delegation. A crash or a lost reply can
  // leave any of these non-terminal states in an older ledger.
  const approval = current.actions.find(action => action.kind === "approval" &&
    action.status !== "confirmed" && action.status !== "failed");
  if (approval && Number(current.request.approvalExpiration) <= Date.now()) {
    if (approval.txID !== current.approvalTxID) throw new Error("sponsor_action_mismatch");
    const status = await attempt(() => chain.confirm(approval.txID)) ?? "unknown";
    // Keep prepared actions pending even when a solid read fails. SDK 2.1.6
    // otherwise treats an expired prepared approval as failed on local time.
    if (status !== approval.status) current = await store.save({ ...current,
      actions: current.actions.map(action => action === approval ? { ...action, status } : action) });
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new RecoverableChainError(new AggregateError(errors, "sponsor_recovery_incomplete"));
  return current;
}
