/**
 * Builds the x402Facilitator and registers scheme/network handlers from config.
 * Each network's `schemes` list (default: all schemes) selects what to register:
 *   - exact            -> TRON: eip3009/permit2 (+ exact_gasfree when creds resolve)
 *                         EVM:  eip3009/permit2 (+ ERC-20 approval gas sponsoring)
 *   - upto             -> Permit2 up-to-max settlement (TRON + EVM)
 *   - batch-settlement -> channel deposit/voucher/claim/settle/refund (TRON + EVM);
 *                         the facilitator's agent-wallet doubles as receiverAuthorizer
 *
 * The SDK's GasFreeAPIClient performs no HMAC auth of its own; like v1 it is pointed
 * at this service's co-located GasFree proxy (/nile, /mainnet), which signs and
 * forwards to the official relayer. `gasfreeBaseUrlFor` supplies that proxy base per
 * network (or null to skip exact_gasfree registration).
 */
import type { WalletDependencies } from "@bankofai/agent-wallet";
import { x402Facilitator } from "@x402/core/facilitator";
import { registerExactTronScheme } from "@bankofai/x402-tron/exact/facilitator";
import { registerExactGasFreeTronScheme } from "@bankofai/x402-tron/gasfree/facilitator";
import { UptoTronScheme } from "@bankofai/x402-tron/upto/facilitator";
import { BatchSettlementTronScheme } from "@bankofai/x402-tron/batch-settlement/facilitator";
import { ExactEvmScheme } from "./evm-exact.js";
import { UptoEvmScheme } from "@x402/evm/upto/facilitator";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/facilitator";
import {
  createErc20ApprovalGasSponsoringExtension,
  type Erc20ApprovalGasSponsoringSigner,
} from "@x402/extensions";
import { createTrc20ApprovalResourceSponsoringExtension } from "@bankofai/x402-tron-extensions";
import type { GasSponsoringFacilitatorEvmSigner } from "./evm-wallet.js";
import {
  buildTronFacilitatorSigner,
  buildEvmFacilitatorSigner,
  buildTronAuthorizerSigner,
  buildEvmAuthorizerSigner,
} from "./signer.js";
import { requireCanonicalNetwork, familyOf, type CanonicalNetwork } from "./network.js";
import {
  type FacilitatorConfig,
  type Scheme,
  ALL_SCHEMES,
  enabledNetworks,
} from "./config.js";
import { logger, attachFacilitatorLogging } from "./logger.js";
import type { SponsoringService } from "./sponsoring/service.js";
import { routingSponsoringRuntime, sponsoringForNetwork } from "./sponsoring/services.js";
import { registerPermit2ReplayGuard } from "./permit2-replay.js";
import { BoundedTronPendingSettlementStore } from "./tron-pending-settlement.js";

export interface BuildFacilitatorOptions {
  sponsoring?: readonly SponsoringService[];
  walletDependencies?: WalletDependencies;
  /** Returns the co-located GasFree proxy base URL for a TRON network, or null to skip gasfree. */
  gasfreeBaseUrlFor: (network: string) => string | null;
}

/** Per-network registration context shared by the chain handlers. */
interface NetworkSetup {
  facilitator: x402Facilitator;
  /** Raw config network string (gasfree lookup + logging). */
  network: string;
  /** Canonical CAIP-2 the scheme registrars / `register` expect. */
  caip: CanonicalNetwork;
  /** Whether a scheme is enabled for this network. */
  has: (s: Scheme) => boolean;
}

/**
 * Register the enabled schemes for one TRON network. One signer serves every
 * scheme (built once); batch-settlement additionally resolves the receiver-
 * authorizer (same agent-wallet, exposing its typed-data signing role).
 */
async function registerTronNetwork(setup: NetworkSetup, opts: BuildFacilitatorOptions): Promise<void> {
  const { facilitator, network, caip, has } = setup;
  const signer = await buildTronFacilitatorSigner(caip, opts.walletDependencies);
  const settlementOptions = { pendingSettlementStore: new BoundedTronPendingSettlementStore(caip) };
  registerPermit2ReplayGuard(facilitator, caip, signer, { allowTronPendingRecovery: true });

  if (has("exact")) {
    registerExactTronScheme(facilitator, { signer, networks: caip, ...settlementOptions });

    const gasfreeBase = opts.gasfreeBaseUrlFor(caip);
    if (gasfreeBase) {
      // Point the GasFree client at this service's co-located proxy, which adds
      // HMAC auth and forwards to the official relayer.
      registerExactGasFreeTronScheme(facilitator, {
        signer,
        networks: caip,
        apiBaseUrls: { [caip]: gasfreeBase },
        ...settlementOptions,
      });
      logger.info("Registered exact + exact_gasfree", { network, gasfreeBase });
    } else {
      logger.info("Registered exact (GasFree creds absent; gasfree skipped)", { network });
    }
  }

  if (has("upto")) {
    // Register the scheme class directly (TRON upto has no register helper).
    facilitator.register(caip, new UptoTronScheme(signer, settlementOptions));
    logger.info("Registered upto (TRON)", { network });
  }

  if (has("batch-settlement")) {
    // The agent-wallet signs ClaimBatch TIP-712 digests and advertises its
    // address as receiverAuthorizer. Refunds carry the merchant's signatures.
    const authorizerSigner = await buildTronAuthorizerSigner(caip, opts.walletDependencies);
    facilitator.register(caip, new BatchSettlementTronScheme(signer, authorizerSigner, settlementOptions));
    logger.info("Registered batch-settlement (TRON)", {
      network,
      receiverAuthorizer: authorizerSigner.address,
    });
  }
}

/**
 * Register the enabled schemes for one EVM network. Symmetric with the TRON
 * handler; EVM has no gasfree variant.
 */
async function registerEvmNetwork(setup: NetworkSetup, opts: BuildFacilitatorOptions): Promise<GasSponsoringFacilitatorEvmSigner> {
  const { facilitator, network, caip, has } = setup;
  const signer = await buildEvmFacilitatorSigner(caip, opts.walletDependencies);
  registerPermit2ReplayGuard(facilitator, caip, {
    readContract: args => signer.readContract({ ...args, address: args.address as `0x${string}` }),
  });

  if (has("exact")) {
    // The official helper also enables v1 on every legacy network. This HTTP
    // service accepts v2 only and must advertise exactly its configured networks.
    facilitator.register(caip, new ExactEvmScheme(signer));
    logger.info("Registered exact (EVM)", { network });
  }

  if (has("upto")) {
    // No register helper on EVM upto — register the scheme class directly.
    facilitator.register(caip, new UptoEvmScheme(signer));
    logger.info("Registered upto (EVM)", { network });
  }

  if (has("batch-settlement")) {
    const authorizerSigner = await buildEvmAuthorizerSigner(caip, opts.walletDependencies);
    facilitator.register(caip, new BatchSettlementEvmScheme(signer, authorizerSigner));
    logger.info("Registered batch-settlement (EVM)", {
      network,
      receiverAuthorizer: authorizerSigner.address,
    });
  }

  return signer;
}

function registerEvmGasSponsoringExtension(
  facilitator: x402Facilitator,
  signers: Record<string, GasSponsoringFacilitatorEvmSigner>,
): void {
  const signerEntries = Object.entries(signers);
  if (signerEntries.length === 0) return;
  const [firstNetwork, firstSigner] = signerEntries[0];

  facilitator.registerExtension(
    createErc20ApprovalGasSponsoringExtension(
      // The SDK requires a fallback signer, but it must never be reached: the
      // resolver below throws for any network without an explicit signer
      // mapping rather than silently using an insertion-ordered default.
      firstSigner as Erc20ApprovalGasSponsoringSigner,
      (network: string) => {
        const resolved = signers[network] as Erc20ApprovalGasSponsoringSigner | undefined;
        if (!resolved) {
          throw new Error(
            `No gas-sponsoring signer registered for network ${network}`,
          );
        }
        return resolved;
      },
    ),
  );
  logger.info("Registered ERC-20 approval gas-sponsoring extension (EVM)", {
    networks: Object.keys(signers),
    defaultNetwork: firstNetwork,
  });
}

/**
 * Build and fully register an x402Facilitator from the loaded config.
 *
 * @param cfg - The facilitator configuration.
 * @param opts - Build options (GasFree proxy wiring).
 * @returns A configured x402Facilitator instance.
 */
export async function buildFacilitator(
  cfg: FacilitatorConfig,
  opts: BuildFacilitatorOptions,
): Promise<x402Facilitator> {
  const facilitator = attachFacilitatorLogging(new x402Facilitator());
  // Keep incomplete client authorizations in the verification error contract.
  // Genuine RPC failures and the SDK's explicit rejection reasons pass through.
  facilitator.onVerifyFailure(async ({ paymentPayload, requirements, error }) => {
    if (!(error instanceof TypeError) || requirements.scheme !== "exact" ||
      !requirements.network.startsWith("tron:")) return;
    const authorization = paymentPayload.payload.permit2Authorization ?? paymentPayload.payload.authorization;
    if (!authorization || typeof authorization !== "object" || Array.isArray(authorization)) {
      return { recovered: true, result: { isValid: false,
        invalidReason: "invalid_exact_tron_payload_authorization" } };
    }
  });
  const networks = cfg.facilitator.networks ?? {};
  const evmGasSponsoringSigners: Record<string, GasSponsoringFacilitatorEvmSigner> = {};

  for (const network of enabledNetworks(cfg)) {
    const net = networks[network];
    // Config uses canonical CAIP-2 identifiers directly; validation does not
    // rewrite the value before handing it to the SDK.
    const caip = requireCanonicalNetwork(network);

    const setup: NetworkSetup = {
      facilitator,
      network,
      caip,
      // Schemes default to all schemes when omitted.
      has: (s: Scheme) => (net?.schemes ?? ALL_SCHEMES).includes(s),
    };

    const family = familyOf(caip);
    if (family === "tron") {
      await registerTronNetwork(setup, opts);
    } else if (family === "evm") {
      evmGasSponsoringSigners[setup.caip] = await registerEvmNetwork(setup, opts);
    } else {
      logger.warn("Unsupported network; skipped", { network });
    }
  }

  registerEvmGasSponsoringExtension(facilitator, evmGasSponsoringSigners);

  if (opts.sponsoring?.length) {
    const services = opts.sponsoring;
    facilitator.registerExtension(createTrc20ApprovalResourceSponsoringExtension(routingSponsoringRuntime(services),
      network => sponsoringForNetwork(services, network)?.runtime));
  }

  return facilitator;
}
