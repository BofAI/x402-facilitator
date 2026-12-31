/**
 * Hono HTTP surface for the facilitator. Mirrors v1 minus
 * the removed /fee/quote, and with the payment-record query API redesigned around
 * the on-chain authorization identity (no client-supplied payment id):
 *   GET  /health                                  — liveness, no auth/rate-limit
 *   GET  /supported
 *   POST /verify
 *   POST /settle                                  — rate limited; persists a settlement
 *   GET  /payments/tx/{hash}                       — lookup by settlement tx hash
 *   GET  /payments?network=&nonce=[&asset=&payer=] — lookup by authorization identity
 *   GET  /payments                                 — seller settlement feed (authenticated)
 *   GET  /metrics                                  — when monitoring shares the main port
 *   ALL  /mainnet/* | /nile/*                       — GasFree transparent proxy (HMAC)
 *
 * Middleware: Prometheus (outermost) -> CORS -> API-key auth. /settle adds the
 * dynamic rate limiter. Lookups are seller-scoped when the request is authenticated.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import type { x402Facilitator } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { PaymentPayloadV2Schema, PaymentRequirementsV2Schema } from "@x402/core/schemas";
import { z } from "zod";
import { authMiddleware, type AuthVars } from "./auth.js";
import { rateLimit } from "./rate-limit.js";
import { metricsMiddleware, metricsHandler } from "./metrics.js";
import { registerGasFreeProxy, type GasFreeProxySettings } from "./gasfree-proxy.js";
import { extractPayerNonce } from "./settlement.js";
import {
  getSettlementsByAuthorization,
  getSettlementsBySeller,
  getSettlementsByTxHash,
  getPermit2LockPool,
  saveSettlement,
  type Settlement,
} from "./db/index.js";
import { SETTLEMENT_TEXT_LIMITS } from "./db/schema.js";
import { logger } from "./logger.js";
import { paymentFailureStatus, paymentInputError } from "./payment-errors.js";
import { sponsoringAccessError } from "./sponsoring/access.js";
import type { SponsoringService } from "./sponsoring/service.js";
import { sponsoringForNetwork } from "./sponsoring/services.js";
import { permit2Identity, Permit2ReplayError, permit2ReplayReason, withPermit2SettlementLock } from "./permit2-replay.js";
import { preserveWalletCliRefundBusy, WalletCliBusyError } from "./wallet-cli-process-limit.js";
import { withSettlementSeller } from "./tron-pending-settlement.js";

export interface AppDeps {
  buildInfo?: { version: string; revision?: string };
  sponsoring?: readonly SponsoringService[];
  /** Dynamic rate-limit tiers for /settle. */
  rateLimit: { authenticated: string; anonymous: string };
  /** Current GasFree proxy settings (resolved at startup), or null if disabled. */
  gasfreeSettings: () => GasFreeProxySettings | null;
  /** Expose /metrics on the main app (true when monitoring shares the server port). */
  metricsOnMainPort: boolean;
  /** Metrics path (default /metrics). */
  metricsEndpoint: string;
  /** Max request body size in bytes (default 1 MiB). */
  maxRequestBodyBytes: number;
}

/**
 * Top-level request body for /verify and /settle. The SDK's HTTPFacilitatorClient
 * sends `x402Version` at the top level alongside paymentPayload/paymentRequirements,
 * so it is an allowed (optional) field; everything else unknown is rejected by
 * `.strict()`. Inner payload/requirements use the SDK schemas (strip) so
 * protocol-legitimate requests stay accepted.
 */
const SettleBodySchema = z
  .object({
    // Protocol version the SDK mirrors from paymentPayload.x402Version; we don't
    // branch on it (the SDK schema below enforces the payload's own version),
    // but it must be accepted to match HTTPFacilitatorClient's wire format.
    x402Version: z.number().optional(),
    paymentPayload: z.unknown(),
    paymentRequirements: z.unknown(),
  })
  .strict();

// The SDK channel manager emits a zero timeout for these management actions.
// Keep ordinary payment validation positive-only and constrain this exception
// to matching batch-settlement envelopes; the SDK validates action contents.
const BatchManagementRequirementsSchema = PaymentRequirementsV2Schema.extend({
  scheme: z.literal("batch-settlement"),
  maxTimeoutSeconds: z.number().nonnegative(),
});
const BatchManagementPayloadSchema = PaymentPayloadV2Schema.extend({
  accepted: BatchManagementRequirementsSchema,
  payload: PaymentPayloadV2Schema.shape.payload.refine(
    (payload: PaymentPayload["payload"]) => payload.type === "claim" || payload.type === "settle" || payload.type === "refund",
  ),
});

function isEvmExact(requirements: PaymentRequirements): boolean {
  return requirements.scheme === "exact" && requirements.network.startsWith("eip155:");
}

function normalizeHexUint256Fields(value: unknown, fields: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const original = value as Record<string, unknown>;
  // EIP-712 signs the uint256 values, independent of their JSON string encoding.
  let normalized = original;
  for (const field of fields) {
    const text = original[field];
    const hex = typeof text === "string" ? /^0x0*([0-9a-f]{1,64})$/i.exec(text) : null;
    if (hex) {
      if (normalized === original) normalized = { ...original };
      normalized[field] = BigInt(`0x${hex[1]}`).toString();
    }
  }
  return normalized;
}

function normalizeEvmExactAuthorization(payload: PaymentPayload, requirements: PaymentRequirements): PaymentPayload {
  if (!isEvmExact(requirements) || payload.accepted.scheme !== requirements.scheme ||
      payload.accepted.network !== requirements.network) {
    return payload;
  }
  const { authorization, permit2Authorization } = payload.payload;
  if ("permit2Authorization" in payload.payload) {
    const permit2 = normalizeHexUint256Fields(permit2Authorization, ["nonce", "deadline"]);
    if (!permit2) return payload;
    const permitted = normalizeHexUint256Fields(permit2.permitted, ["amount"]) ?? permit2.permitted;
    const witness = normalizeHexUint256Fields(permit2.witness, ["validAfter"]) ?? permit2.witness;
    if (permit2 === permit2Authorization && permitted === permit2.permitted && witness === permit2.witness) return payload;
    return { ...payload, payload: { ...payload.payload, permit2Authorization: { ...permit2, permitted, witness } } };
  }
  const normalized = normalizeHexUint256Fields(authorization, ["value", "validAfter", "validBefore"]);
  return normalized && normalized !== authorization
    ? { ...payload, payload: { ...payload.payload, authorization: normalized } } : payload;
}

function isMalformedEvmExact(requirements: PaymentRequirements, reason: string | undefined): boolean {
  return reason === "invalid_exact_evm_payload" && isEvmExact(requirements);
}

/** Validate and narrow a request body into typed PaymentPayload/Requirements. */
function parseSettleBody(raw: unknown):
  | { success: true; paymentPayload: PaymentPayload; paymentRequirements: PaymentRequirements }
  | { success: false } {
  if (!SettleBodySchema.safeParse(raw).success) return { success: false };
  const obj = raw as { paymentPayload: unknown; paymentRequirements: unknown };
  let pp = PaymentPayloadV2Schema.safeParse(obj.paymentPayload);
  let pr = PaymentRequirementsV2Schema.safeParse(obj.paymentRequirements);
  if (!pp.success || !pr.success) {
    pp = BatchManagementPayloadSchema.safeParse(obj.paymentPayload);
    pr = BatchManagementRequirementsSchema.safeParse(obj.paymentRequirements);
  }
  if (!pp.success || !pr.success) return { success: false };
  // The casts bridge the SDK's slightly looser inferred types (optional extra).
  return {
    success: true,
    paymentPayload: pp.data as PaymentPayload,
    paymentRequirements: pr.data as PaymentRequirements,
  };
}

const FEED_DEFAULT_LIMIT = 50;
const FEED_MAX_LIMIT = 200;

/** Omit metadata PostgreSQL cannot store without changing the payment response. */
function settlementText(value: string | null | undefined, maxLength: number): string | null {
  return value != null && value.length <= maxLength && !value.includes("\0") ? value : null;
}

function databaseSqlState(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause ?? error : error;
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return undefined;
  return typeof cause.code === "string" && /^[A-Z0-9]{5}$/.test(cause.code) ? cause.code : undefined;
}

/** Public JSON shape for a settlement row. */
function toResponse(s: Settlement) {
  return {
    network: s.network,
    scheme: s.scheme,
    asset: s.asset,
    payer: s.payer,
    nonce: s.nonce,
    amount: s.amount,
    txHash: s.txHash,
    status: s.status,
    errorReason: s.errorReason,
    createdAt: s.createdAt,
  };
}

/**
 * Unified non-protocol error envelope. Protocol responses (/verify, /settle) keep
 * the SDK contract (invalidReason / errorReason); all other errors use this shape
 * so clients get a stable `code` + `message` pair (P2-03).
 */
function errorResponse(c: Context, status: 400 | 404 | 413 | 503, code: string, message: string): Response {
  return c.json({ code, message }, status);
}

function failureStatus(c: Context, reason: string | undefined, sponsor?: SponsoringService) {
  let status = paymentFailureStatus(reason);
  if (reason === "sponsor_recovery_in_progress" && sponsor && sponsor.readiness().mode !== "RECOVERING")
    status = 503;
  if (status === 503 || reason === "sponsor_recovery_in_progress") c.header("Retry-After", "15");
  return status;
}

/** Keep Permit2 guard failures consistent across thrown and structured Core results. */
function permit2FailureResponse(c: Context, reason: string | undefined, network: string): Response | undefined {
  switch (reason) {
    case "permit2_authorization_busy":
    case "permit2_storage_unavailable":
    case "permit2_nonce_check_unavailable":
      c.header("Retry-After", "15");
      return c.json({ success: false, errorReason: reason, network, transaction: "" }, 503);
    case "permit2_invalid_authorization":
      return c.json({ success: false, errorReason: reason, network, transaction: "" }, 400);
    case "permit2_nonce_consumed":
      return c.json({ success: false, errorReason: reason, network, transaction: "" }, 200);
  }
}

function requireFreshApiKeyCache(
  onUnavailable: (c: Context<{ Variables: AuthVars }>) => Response,
): MiddlewareHandler<{ Variables: AuthVars }> {
  return async (c, next) => {
    if (c.get("apiKeyCacheUnavailable")) return onUnavailable(c);
    await next();
  };
}

const requirePaymentLookupAuthCache = requireFreshApiKeyCache((c) =>
  errorResponse(c, 503, "api_key_auth_unavailable", "API key authentication is temporarily unavailable"));

/**
 * Create the Hono app for a configured facilitator.
 *
 * @param facilitator - The configured x402Facilitator.
 * @param deps - HTTP-layer dependencies (rate limits, GasFree settings, metrics).
 * @returns A Hono app instance.
 */
export function createApp(facilitator: x402Facilitator, deps: AppDeps): Hono<{ Variables: AuthVars }> {
  const app = new Hono<{ Variables: AuthVars }>();

  const { buildInfo } = deps;
  if (buildInfo) {
    app.use("*", async (c, next) => {
      await next();
      c.header("X-Facilitator-Version", buildInfo.version);
      c.header("X-Facilitator-Revision", buildInfo.revision);
    });
  }
  app.use("*", metricsMiddleware);
  app.use("*", cors({ origin: "*", allowMethods: ["*"], allowHeaders: ["*"], credentials: false }));
  app.use("*", authMiddleware);
  app.use("*", bodyLimit({
    maxSize: deps.maxRequestBodyBytes,
    onError: (c: Context) => errorResponse(c, 413, "body_too_large", "Request body too large"),
  }));

  // Liveness probe.
  app.get("/health", (c) => c.json({ status: "ok" }));

  if (deps.metricsOnMainPort) {
    app.get(deps.metricsEndpoint, metricsHandler);
  }

  app.get("/supported", (c) => c.json(facilitator.getSupported()));
  app.get("/sponsoring/ready", (c) => {
    const services = deps.sponsoring ?? [];
    const network = c.req.query("network");
    const states = services.map(service => service.readiness());
    const unavailable = states.find(item => !item.ready && item.mode !== "RECOVERING");
    const ready = states.length > 0 && states.every(item => item.ready);
    const state = network !== undefined
      ? sponsoringForNetwork(services, network)?.readiness() ?? { ready: false, mode: "DISABLED", network }
      : states.length === 1 ? states[0]
      : { ready, mode: states.length === 0 ? "DISABLED" : ready ? "READY" : unavailable?.mode ?? "RECOVERING",
        networks: states };
    c.header("Cache-Control", "no-store");
    if (state.ready) return c.json(state, 200);
    if (state.mode === "DISABLED") return c.json(state, 404);
    c.header("Retry-After", "15");
    return c.json(state, state.mode === "RECOVERING" ? 409 : 503);
  });

  const requireVerifyAuthCache = requireFreshApiKeyCache((c) =>
    c.json({ isValid: false, invalidReason: "api_key_auth_unavailable" }, 503));
  app.post("/verify", requireVerifyAuthCache, rateLimit(deps.rateLimit, "verify"), async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ isValid: false, invalidReason: "invalid_json" }, 400);
    }
    const parsed = parseSettleBody(raw);
    if (!parsed.success) {
      logger.warn("verify body rejected");
      return c.json({ isValid: false, invalidReason: "missing_parameters" }, 400);
    }
    try {
      const sponsor = sponsoringForNetwork(deps.sponsoring ?? [], parsed.paymentRequirements.network);
      const reason = sponsoringAccessError(parsed.paymentPayload.extensions, parsed.paymentRequirements,
        c.get("isAuthenticated") === true, sponsor?.access());
      if (reason) return c.json({ isValid: false, invalidReason: reason }, failureStatus(c, reason, sponsor));
      const { paymentPayload, paymentRequirements } = parsed;
      const result = await facilitator.verify(normalizeEvmExactAuthorization(paymentPayload, paymentRequirements), paymentRequirements);
      if (result.isValid) return c.json(result);
      const invalidReason = isMalformedEvmExact(paymentRequirements, result.invalidReason) ? "invalid_payload" : result.invalidReason;
      logger.warn("verify invalid", { reason: invalidReason });
      return c.json({ ...result, invalidReason }, failureStatus(c, invalidReason, sponsor));
    } catch (err) {
      const invalidReason = paymentInputError(err, parsed.paymentPayload, parsed.paymentRequirements);
      if (invalidReason) return c.json({ isValid: false, invalidReason }, 400);
      if (err instanceof WalletCliBusyError) {
        c.header("Retry-After", "15");
        return c.json({ isValid: false, invalidReason: "wallet_cli_busy" }, 503);
      }
      logger.error("verify error", { err: String(err) });
      return c.json({ isValid: false, invalidReason: "internal_error" }, 500);
    }
  });

  // /settle: rate limited; settles first, then persists one settlement row keyed on
  // the authorization identity. Save failure never affects the response (v1 ordering).
  const requireSettleAuthCache = requireFreshApiKeyCache((c) =>
    c.json({ success: false, errorReason: "api_key_auth_unavailable" }, 503));
  app.post("/settle", requireSettleAuthCache, rateLimit(deps.rateLimit, "settle"), async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ success: false, errorReason: "invalid_json" }, 400);
    }
    const parsed = parseSettleBody(raw);
    if (!parsed.success) {
      logger.warn("settle body rejected");
      return c.json({ success: false, errorReason: "missing_parameters" }, 400);
    }
    const { paymentPayload, paymentRequirements } = parsed;
    const sponsor = sponsoringForNetwork(deps.sponsoring ?? [], paymentRequirements.network);
    const sponsorError = sponsoringAccessError(paymentPayload.extensions, paymentRequirements,
      c.get("isAuthenticated") === true, sponsor?.access());
    if (sponsorError) return c.json({ success: false, errorReason: sponsorError }, failureStatus(c, sponsorError, sponsor));
    const requirements = paymentRequirements;
    const accepted = paymentPayload.accepted;
    const network = requirements.network ?? accepted?.network ?? "";
    const scheme = requirements.scheme ?? accepted?.scheme ?? "";
    const asset = settlementText(requirements.asset ?? accepted?.asset, SETTLEMENT_TEXT_LIMITS.asset);
    const payerNonce = extractPayerNonce(paymentPayload.payload, scheme);
    const nonce = settlementText(payerNonce?.nonce, SETTLEMENT_TEXT_LIMITS.nonce);
    // The ledger uses the submitted nonce spelling. The SDK needs decimal uint256 fields.
    const sdkPayload = normalizeEvmExactAuthorization(paymentPayload, paymentRequirements);

    const sellerId = c.get("sellerId");
    let result;
    try {
      const settle = () => withSettlementSeller(sellerId, () => facilitator.settle(sdkPayload, paymentRequirements));
      const identity = permit2Identity(paymentPayload, paymentRequirements);
      if (identity) {
        let pool;
        try { pool = getPermit2LockPool(); }
        catch { throw new Permit2ReplayError("permit2_storage_unavailable"); }
        result = await withPermit2SettlementLock(pool, identity, settle);
      } else if (network.startsWith("eip155:") && scheme === "batch-settlement" && sdkPayload.payload.type === "refund") {
        result = await preserveWalletCliRefundBusy(settle);
      } else {
        result = await settle();
      }
    } catch (err) {
      const errorReason = paymentInputError(err, paymentPayload, requirements);
      if (errorReason) return c.json({ success: false, network, transaction: "", errorReason }, 400);
      const response = permit2FailureResponse(c, permit2ReplayReason(err), network);
      if (response) return response;
      if (err instanceof WalletCliBusyError) {
        c.header("Retry-After", "15");
        return c.json({ success: false, network, transaction: "", errorReason: "wallet_cli_busy" }, 503);
      }
      logger.error("settle error", { err: String(err), network, nonce });
      return c.json({ success: false, errorReason: "internal_error" }, 500);
    }

    if (!result.success && isMalformedEvmExact(requirements, result.errorReason)) {
      result = { ...result, errorReason: "invalid_payload" };
    }
    const tronStoreUnavailable = !result.success && network.startsWith("tron:") &&
      result.errorReason === "settlement_store_unavailable";
    if (tronStoreUnavailable) {
      c.header("Retry-After", "15");
      if (!result.transaction && !result.extra?.gasfreeTraceId) return c.json(result, 503);
    }
    // A preflight abort has no settlement to record. Keep failures with a
    // transaction hash on the regular audit path.
    if (!result.success && !result.transaction) {
      const response = permit2FailureResponse(c, result.errorReason, network);
      if (response) return response;
    }
    const txHash = settlementText(result.transaction || null, SETTLEMENT_TEXT_LIMITS.txHash);
    const errorReason = settlementText(result.errorReason, SETTLEMENT_TEXT_LIMITS.errorReason);
    if (!result.success) {
      logger.warn("settle failed", { network, nonce, txHash, reason: errorReason });
    }
    try {
      await saveSettlement({
        sellerId,
        network,
        scheme,
        asset,
        payer: settlementText(result.payer ?? payerNonce?.payer, SETTLEMENT_TEXT_LIMITS.payer),
        nonce,
        // Prefer the actually-settled amount (upto/batch); fall back to the
        // requirements amount (exact, where SettleResponse omits it).
        amount: settlementText(result.amount ?? requirements.amount, SETTLEMENT_TEXT_LIMITS.amount),
        txHash,
        status: result.success ? "success" : "failed",
        errorReason,
      });
      logger.info("settlement saved", { sellerId, network, nonce, txHash });
    } catch (err) {
      // Drizzle's error message may contain the raw SQL parameters.
      logger.error("failed to save settlement (settle result still returned)", {
        errorName: err instanceof Error ? err.name : "UnknownError",
        sqlState: databaseSqlState(err),
        network,
        nonce,
      });
    }

    return c.json(result, result.success ? 200 : failureStatus(c, result.errorReason, sponsor));
  });

  // Lookup by settlement tx hash.
  app.get("/payments/tx/:hash", requirePaymentLookupAuthCache, async (c) => {
    const sellerId = c.get("sellerId");
    const rows = await getSettlementsByTxHash(c.req.param("hash"), sellerId);
    if (rows.length === 0) return errorResponse(c, 404, "not_found", "Settlement not found");
    return c.json(rows.map(toResponse));
  });

  // Lookup by authorization identity (?network=&nonce=[&asset=&payer=]), or — with no
  // such params — the authenticated seller's settlement feed (?limit=&offset=).
  app.get("/payments", requirePaymentLookupAuthCache, async (c) => {
    const sellerId = c.get("sellerId");
    const network = c.req.query("network");
    const nonce = c.req.query("nonce");
    const asset = c.req.query("asset");
    const payer = c.req.query("payer");

    if (network && nonce) {
      const rows = await getSettlementsByAuthorization({
        network,
        nonce,
        asset: asset ?? null,
        payer: payer ?? null,
        sellerId,
      });
      if (rows.length === 0) return errorResponse(c, 404, "not_found", "Settlement not found");
      return c.json(rows.map(toResponse));
    }

    // Partial identity params (any of network/nonce/asset/payer without the
    // required network+nonce pair) never degrade into the seller feed — return
    // 400 so the caller can correct the query rather than receive over-broad data.
    if (network || nonce || asset || payer) {
      return errorResponse(c, 400, "invalid_identity_query", "Identity lookup requires both ?network= and ?nonce=");
    }

    if (!sellerId) {
      return errorResponse(c, 400, "missing_identity_or_auth", "Provide ?network= and ?nonce=, or authenticate to list your settlements");
    }
    const limit = Math.min(FEED_MAX_LIMIT, Math.max(1, Number(c.req.query("limit")) || FEED_DEFAULT_LIMIT));
    const offset = Math.max(0, Number(c.req.query("offset")) || 0);
    const rows = await getSettlementsBySeller(sellerId, limit, offset);
    return c.json(rows.map(toResponse));
  });

  // GasFree transparent proxy (/mainnet, /nile).
  registerGasFreeProxy(app as unknown as Hono, deps.gasfreeSettings);

  return app;
}
