import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { InvalidAddressError } from "viem";

// Core 2.32 throws plain Errors on dispatch. Match the complete message for
// this request, never arbitrary substrings in node or signing errors.
export function paymentInputError(error: unknown, payload: PaymentPayload, requirements: PaymentRequirements) {
  if (!(error instanceof Error)) return;
  if (error.message === `No facilitator registered for scheme: ${requirements.scheme} and network: ${requirements.network}`)
    return "unsupported_scheme_or_network";
  if (error instanceof InvalidAddressError && requirements.network.startsWith("eip155:")) {
    const addresses: unknown[] = [requirements.asset, requirements.payTo, payload.accepted.asset, payload.accepted.payTo];
    for (const value of [payload.payload.authorization, payload.payload.permit2Authorization]) {
      if (!value || typeof value !== "object") continue;
      const auth = value as Record<string, unknown>;
      addresses.push(auth.from, auth.to, auth.spender);
    }
    if (addresses.some(address => typeof address === "string" && error.shortMessage === `Address "${address}" is invalid.`))
      return "invalid_address";
  }
}

// An "invalid_*" prefix alone is ambiguous: the SDK also uses it for RPC,
// storage and transaction failures. Only map explicit caller-controlled fields.
const invalidInput = new Set([
  "invalid_payload", "invalid_address", "invalid_permit2_signature", "invalid_permit2_spender",
  "invalid_permit2_recipient_mismatch", "permit2_invalid_authorization", "missing_gasfree_payload",
  "invalid_gasfree_signature", "gasfree_expired", "gasfree_amount_mismatch", "gasfree_fee_to_mismatch", "gasfree_payto_mismatch", "gasfree_token_mismatch",
  "invalid_exact_gasfree_network_mismatch", "invalid_exact_gasfree_scheme",
  "sponsor_approval_lifetime_exceeded", "sponsor_pay_to_invalid", "approval_extension_invalid",
  "approval_semantics_invalid", "approval_signature_invalid", "approval_tapos_invalid", "approval_tapos_expired",
  "approval_fee_limit_too_low", "approval_transaction_expiring", "approval_signer_network_mismatch",
  "approval_signer_payer_mismatch", "upto_settlement_exceeds_amount", "upto_amount_exceeds_permitted",
  "permit2_invalid_amount", "permit2_invalid_destination", "permit2_invalid_nonce", "permit2_invalid_owner",
  "permit2_invalid_signature", "permit2_invalid_spender", "permit2_token_mismatch", "permit2_amount_mismatch",
  "permit2_deadline_expired", "permit2_not_yet_valid",
]);
const invalidSchemeFields = new Set([
  "amount", "asset", "asset_transfer_method", "authorization_value", "network_mismatch", "pay_to", "scheme",
  "payload", "payload_type", "payload_signature", "payload_authorization", "payload_authorization_valid_after",
  "payload_authorization_valid_before", "payload_authorization_value_mismatch", "payload_recipient_mismatch",
  "failed_to_parse_signature", "non_canonical_signature", "signature", "token_mismatch", "required_amount",
  "deposit_payload", "refund_payload", "refund_amount_invalid", "refund_authorization_required", "voucher_payload",
  "voucher_signature", "receiver_authorizer_mismatch", "authorizer_address_mismatch", "channel_id_invalid",
  "channel_id_mismatch", "permit2_invalid_signature", "permit2_authorization_required", "erc3009_authorization_required",
]);
const unavailable = new Set([
  "chain_read_failed", "sponsor_storage_unavailable", "sponsor_runtime_unavailable", "sponsor_owner_busy",
  "settlement_store_unavailable", "gasfree_provider_list_unavailable", "permit2_nonce_check_unavailable",
  "permit2_storage_unavailable", "wallet_cli_busy",
]);

/** Keep ordinary protocol outcomes (e.g. an insufficient balance or an already
 * submitted payment) separate from malformed input and infrastructure errors. */
export function paymentFailureStatus(reason: string | undefined): 200 | 400 | 403 | 409 | 500 | 502 | 503 {
  if (!reason) return 200;
  if (reason === "internal_error") return 500;
  if (reason === "unknown_chain_state" || reason === "broadcast_txid_mismatch" ||
      reason === "gasfree_api_no_response" || reason === "gasfree_missing_transaction_hash" ||
      reason === "gasfree_invalid_transaction_hash") return 502;
  if (unavailable.has(reason)) return 503;
  if (reason === "sponsor_recovery_in_progress" || reason === "sponsor_operation_in_progress" ||
      reason === "approval_transaction_reused") return 409;
  if (reason === "sponsor_auth_required" || reason === "sponsor_network_disabled") return 403;
  if (invalidInput.has(reason)) return 400;
  const field = /^invalid_(?:exact|batch_settlement)_(?:tron|evm)_(.+)$/.exec(reason)?.[1];
  if (field === "rpc_read_failed" || field === "voucher_store_unavailable" || field === "verification_state_unavailable") return 503;
  if (field && invalidSchemeFields.has(field)) return 400;
  return 200;
}
