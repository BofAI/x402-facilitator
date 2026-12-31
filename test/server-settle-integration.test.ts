/**
 * P2-04: /settle HTTP + repository integration.
 *
 * Covers the end-to-end settle path through createApp: the route parses the body,
 * calls the facilitator, persists the settlement, and returns the SDK result. The
 * v1 ordering invariant — DB save failure never affects the response — is asserted
 * against a failing saveSettlement mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { x402Facilitator } from "@x402/core/facilitator";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/facilitator";
import { encodeAbiParameters, InvalidAddressError } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createApp, type AppDeps } from "../src/server.js";
import { refreshApiKeysCache } from "../src/auth.js";
import { resetRateLimitState } from "../src/rate-limit.js";
import { WalletCliBusyError } from "../src/wallet-cli-process-limit.js";

function buildDeps(): AppDeps {
  return {
    rateLimit: { authenticated: "1000/minute", anonymous: "1000/minute" },
    gasfreeSettings: () => null,
    metricsOnMainPort: false,
    metricsEndpoint: "/metrics",
    maxRequestBodyBytes: 1024 * 1024,
  };
}

let saved: unknown = null;
let saveCallCount = 0;
let saveShouldFail = false;
let lockUnavailable = false;
let authorizationLocked = false;

vi.mock("../src/db/index.js", () => ({
  getPermit2LockPool: () => {
    if (lockUnavailable) throw new Error("DB unavailable");
    return { connect: async () => ({
      on: () => {},
      off: () => {},
      query: async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) {
          const acquired = !authorizationLocked;
          if (acquired) authorizationLocked = true;
          return { rows: [{ acquired }] };
        }
        if (sql.includes("pg_advisory_unlock")) authorizationLocked = false;
        return { rows: [{ released: true }] };
      },
      release: () => {},
    }) };
  },
  getSettlementsByAuthorization: vi.fn(async () => []),
  getSettlementsBySeller: vi.fn(async () => []),
  getSettlementsByTxHash: vi.fn(async () => []),
  getActiveApiKeyAuth: vi.fn(async () => [{ key: "k1", sellerId: "SELLER1" }]),
  saveSettlement: vi.fn(async (input: unknown) => {
    saveCallCount++;
    saved = input;
    if (saveShouldFail) throw new Error("DB write failed");
    return input;
  }),
}));

const V2_REQ = {
  scheme: "exact",
  network: "eip155:97",
  asset: "0xasset",
  amount: "1000",
  payTo: "0xpayee",
  maxTimeoutSeconds: 60,
  extra: {},
};
const V2_BODY = {
  paymentPayload: {
    x402Version: 2,
    payload: { authorization: { from: "0xpayer", nonce: "0xabc" } },
    accepted: V2_REQ,
  },
  paymentRequirements: V2_REQ,
};

const evmRequirements = {
  ...V2_REQ,
  network: "eip155:84532",
  asset: "0x2222222222222222222222222222222222222222",
  payTo: "0x3333333333333333333333333333333333333333",
  extra: { name: "USD Coin", version: "2" },
} as const;
const evmTxHash = `0x${"12".repeat(32)}` as const;

describe("createApp /settle integration (P2-04)", () => {
  beforeEach(async () => {
    resetRateLimitState();
    await refreshApiKeysCache();
    saved = null;
    saveCallCount = 0;
    saveShouldFail = false;
    lockUnavailable = false;
    authorizationLocked = false;
  });
  afterEach(() => vi.restoreAllMocks());

  function makeApp(facilitator: unknown) {
    return createApp(facilitator as unknown as Hono, buildDeps());
  }

  it("returns a retryable result when the EVM Batch authorizer cannot get a Wallet CLI slot", async () => {
    const requirements = { ...V2_REQ, scheme: "batch-settlement" };
    const app = makeApp({ settle: async () => { throw new WalletCliBusyError("queue_full"); } });
    const response = await app.request("/settle", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paymentPayload: { x402Version: 2, accepted: requirements, payload: {} },
        paymentRequirements: requirements,
      }),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("15");
    expect(await response.json()).toEqual({
      success: false, network: requirements.network, transaction: "", errorReason: "wallet_cli_busy",
    });
    expect(saveCallCount).toBe(0);
  });

  it.each([true, false])("handles an EVM Batch refund error with wallet admission rejection=%s", async busy => {
    const requirements = { ...evmRequirements, scheme: "batch-settlement", amount: "0", maxTimeoutSeconds: 0 };
    const payer = "0x1111111111111111111111111111111111111111";
    const address = "0x4444444444444444444444444444444444444444";
    const writeContract = vi.fn(async () => evmTxHash);
    const signTypedData = vi.fn(async () => {
      throw busy ? new WalletCliBusyError("queue_full") : new Error("wallet_cli_busy");
    });
    const scheme = new BatchSettlementEvmScheme({
      getAddresses: () => [address],
      getCode: async () => "0x01",
      readContract: async ({ functionName }) => {
        if (functionName === "tryAggregate") {
          const uint = { type: "uint256" } as const;
          return [
            encodeAbiParameters([uint, uint], [1000n, 0n]),
            encodeAbiParameters([uint, uint], [0n, 0n]),
            encodeAbiParameters([uint], [0n]),
          ].map(returnData => ({ success: true, returnData }));
        }
        throw new Error(`Unexpected contract read: ${functionName}`);
      },
      verifyTypedData: async () => false,
      writeContract,
      sendTransaction: async () => { throw new Error("Unexpected transaction"); },
      waitForTransactionReceipt: async () => ({ status: "success" }),
    }, { address, signTypedData });
    const app = makeApp(new x402Facilitator().register(requirements.network, scheme));
    const response = await app.request("/settle", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paymentRequirements: requirements,
        paymentPayload: { x402Version: 2, accepted: requirements, payload: {
          type: "refund", amount: "50", refundNonce: "0", claims: [],
          voucher: { channelId: `0x${"ab".repeat(32)}`, maxClaimableAmount: "0", signature: "0x1234" },
          channelConfig: {
            payer, payerAuthorizer: payer, receiver: requirements.payTo, receiverAuthorizer: address,
            token: requirements.asset, withdrawDelay: 900, salt: `0x${"12".repeat(32)}`,
          },
        } },
      }),
    });
    expect(signTypedData).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ primaryType: "Refund" }));
    expect(writeContract).not.toHaveBeenCalled();
    expect(response.status).toBe(busy ? 503 : 200);
    expect(response.headers.get("Retry-After")).toBe(busy ? "15" : null);
    expect(await response.json()).toMatchObject({
      success: false, transaction: "", network: requirements.network,
      errorReason: busy ? "wallet_cli_busy" : "invalid_batch_settlement_evm_refund_transaction_failed",
    });
    expect(saveCallCount).toBe(busy ? 0 : 1);
  });

  it("reports TRON pending storage admission failure as HTTP 503 without recording an unsubmitted payment", async () => {
    const requirements = { ...V2_REQ, network: "tron:3448148188", scheme: "exact_gasfree" };
    const result = { success: false, transaction: "", network: requirements.network,
      errorReason: "settlement_store_unavailable" };
    const app = makeApp({ settle: async () => result });
    const response = await app.request("/settle", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paymentPayload: { x402Version: 2, accepted: requirements, payload: {} },
        paymentRequirements: requirements,
      }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(result);
    expect(saveCallCount).toBe(0);
  });

  const permit2Body = () => ({ ...V2_BODY, paymentPayload: { ...V2_BODY.paymentPayload,
    payload: { permit2Authorization: { from: "0x1111111111111111111111111111111111111111", nonce: "1" } } } });
  const settleRequest = (app: ReturnType<typeof makeApp>) => app.request("/settle", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(permit2Body()),
  });

  function makeEvmExactApp() {
    const writeContract = vi.fn(async () => evmTxHash);
    const facilitator = new x402Facilitator().register(evmRequirements.network, new ExactEvmScheme({
      getAddresses: () => [evmRequirements.payTo],
      getCode: async ({ address }) => address === evmRequirements.asset ? "0x01" : "0x",
      readContract: async () => undefined,
      verifyTypedData: async () => false,
      writeContract,
      sendTransaction: async () => { throw new Error("Unexpected transaction"); },
      waitForTransactionReceipt: async () => ({ status: "success" }),
    }));
    const app = createApp(facilitator, buildDeps());
    const request = (path: "/verify" | "/settle", payload: Record<string, unknown>, terms = evmRequirements) => app.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        paymentPayload: { x402Version: 2, accepted: terms, payload },
        paymentRequirements: terms,
      }),
    });
    return { request, writeContract };
  }

  describe.each(["/verify", "/settle"])("HTTP failure classification for %s", route => {
    const post = (facilitator: unknown, terms = evmRequirements) => makeApp(facilitator).request(route, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        paymentPayload: { x402Version: 2, accepted: terms, payload: { authorization: { from: "0xbad" } } },
        paymentRequirements: terms,
      }),
    });
    it("rejects unregistered scheme/network pairs as input errors", async () => {
      const core = new x402Facilitator().register(evmRequirements.network, new ExactEvmScheme({
        getAddresses: () => [evmRequirements.payTo],
      } as never));
      const res = await post(core, { ...evmRequirements, scheme: "bogus" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ [route === "/verify" ? "invalidReason" : "errorReason"]: "unsupported_scheme_or_network" });
    });
    it.each([
      [new InvalidAddressError({ address: "0xbad" }), 400],
      [new InvalidAddressError({ address: "0xserver" }), 500],
      [new Error("RPC failed"), 500],
      [new TypeError("invalid argument"), 500],
    ] as const)("classifies thrown %s without hiding backend faults", async (error, status) => {
      const fail = async () => { throw error; };
      const res = await post({ verify: fail, settle: fail });
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain(error.message);
    });
    it.each([
      ["sponsor_approval_lifetime_exceeded", 400], ["missing_gasfree_payload", 400],
      ["approval_semantics_invalid", 400], ["sponsor_storage_unavailable", 503],
      ["invalid_exact_tron_rpc_read_failed", 503], ["internal_error", 500],
      ["unknown_chain_state", 502], ["settlement_pending", 200],
      ["invalid_gasfree_signature", 400], ["gasfree_expired", 400], ["gasfree_api_no_response", 502],
      ["gasfree_missing_transaction_hash", 502], ["gasfree_invalid_transaction_hash", 502],
    ] as const)("maps %s to %s and retains the protocol body", async (reason, status) => {
      const res = await post({ verify: async () => ({ isValid: false, invalidReason: reason }),
        settle: async () => ({ success: false, errorReason: reason, transaction: "" }) });
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ [route === "/verify" ? "invalidReason" : "errorReason"]: reason });
    });
  });

  it.each(["/verify", "/settle"] as const)("maps invalid EVM asset and numeric input through the real SDK on %s", async route => {
    const { request, writeContract } = makeEvmExactApp();
    const authorization = { from: "0x" + "33".repeat(20), to: evmRequirements.payTo, value: "1",
      validAfter: "0", validBefore: String(Date.now()), nonce: "0x" + "ab".repeat(32) };
    const payload = { signature: "0x" + "00".repeat(65), authorization };
    const invalidNumber = await request(route, { ...payload, authorization: { ...authorization, value: "bad" } });
    expect(invalidNumber.status).toBe(400);
    const invalidAddress = await request(route, payload, { ...evmRequirements, asset: "bad" });
    expect(invalidAddress.status).toBe(400);
    expect(await invalidAddress.json()).toMatchObject({ [route === "/verify" ? "invalidReason" : "errorReason"]: "invalid_address" });
    expect(writeContract).not.toHaveBeenCalled();
  });

  it("accepts the same EIP-3009 signature with decimal or legacy hex uint256 fields", async () => {
    const { request, writeContract } = makeEvmExactApp();
    const account = privateKeyToAccount(generatePrivateKey());
    const now = BigInt(Math.floor(Date.now() / 1000));
    const message = {
      from: account.address,
      to: evmRequirements.payTo,
      value: 1000n,
      validAfter: now - 60n,
      validBefore: now + 600n,
      nonce: `0x${"ab".repeat(32)}` as const,
    };
    const signature = await account.signTypedData({
      domain: { ...evmRequirements.extra, chainId: 84532, verifyingContract: evmRequirements.asset },
      primaryType: "TransferWithAuthorization",
      types: { TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" },
        { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ] },
      message,
    });
    const decimal = { ...message, value: String(message.value), validAfter: String(message.validAfter),
      validBefore: String(message.validBefore) };
    const hex = { ...decimal, value: `0x${message.value.toString(16)}`,
      validAfter: `0x${message.validAfter.toString(16)}`, validBefore: `0x${message.validBefore.toString(16)}` };

    for (const authorization of [decimal, hex]) {
      const response = await request("/verify", { authorization, signature });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ isValid: true, payer: account.address });
    }
    const response = await request("/settle", { authorization: hex, signature });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result, result.errorMessage).toMatchObject({ success: true, transaction: evmTxHash });
    expect(writeContract).toHaveBeenCalledOnce();
    expect(saved).toMatchObject({ nonce: message.nonce, status: "success", errorReason: null });
  });

  it("returns and persists the legacy EVM Exact settlement error for a malformed payload", async () => {
    const { request, writeContract } = makeEvmExactApp();
    const response = await request("/settle", {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, errorReason: "invalid_payload" });
    expect(saved).toMatchObject({ status: "failed", errorReason: "invalid_payload" });
    expect(writeContract).not.toHaveBeenCalled();
  });

  it("rejects a concurrent Permit2 authorization before running a second settlement", async () => {
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let broadcasts = 0;
    const app = makeApp({ settle: async () => { broadcasts++; entered(); if (broadcasts === 1) await waiting;
      return { success: true, transaction: "tx", network: "eip155:97" }; } });
    const first = settleRequest(app);
    await started;
    const second = await settleRequest(app);
    release();
    await first;
    expect(second.status).toBe(503);
    expect(second.headers.get("Retry-After")).toBe("15");
    expect(await second.json()).toMatchObject({ success: false, errorReason: "permit2_authorization_busy" });
    expect(broadcasts).toBe(1);
  });

  it("fails closed before settlement when the Permit2 lock database is unavailable", async () => {
    lockUnavailable = true;
    let broadcasts = 0;
    const app = makeApp({ settle: async () => { broadcasts++; return { success: true }; } });
    const response = await settleRequest(app);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ errorReason: "permit2_storage_unavailable" });
    expect(broadcasts).toBe(0);
  });

  it("releases the Permit2 lock before saving, including a one-connection pool", async () => {
    const app = makeApp({ settle: async () => ({ success: true, transaction: "tx", network: "eip155:97" }) });
    const save = vi.mocked((await import("../src/db/index.js")).saveSettlement);
    save.mockImplementationOnce(async input => {
      expect(authorizationLocked).toBe(false);
      return input as never;
    });
    expect((await settleRequest(app)).status).toBe(200);
  });

  it.each([
    ["permit2_nonce_consumed", 200],
    ["permit2_invalid_authorization", 400],
    ["permit2_nonce_check_unavailable", 503],
    ["permit2_storage_unavailable", 503],
  ])("returns the protocol failure for SDK guard abort %s", async (reason, status) => {
    const app = makeApp({ settle: async () => { throw new Error(`Settlement aborted: ${reason}`); } });
    const response = await settleRequest(app);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ success: false, errorReason: reason, transaction: "" });
    expect(response.headers.get("Retry-After")).toBe(status === 503 ? "15" : null);
    expect(authorizationLocked).toBe(false);
    expect(saveCallCount).toBe(0);
  });

  it.each([
    ["permit2_nonce_consumed", 200],
    ["permit2_invalid_authorization", 400],
    ["permit2_nonce_check_unavailable", 503],
    ["permit2_storage_unavailable", 503],
  ])("preserves the HTTP contract for a structured SDK preflight failure %s", async (reason, status) => {
    const app = makeApp({ settle: async () => ({
      success: false, errorReason: reason, network: V2_REQ.network, transaction: "",
    }) });
    const response = await settleRequest(app);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      success: false, errorReason: reason, network: V2_REQ.network, transaction: "",
    });
    expect(response.headers.get("Retry-After")).toBe(status === 503 ? "15" : null);
    expect(authorizationLocked).toBe(false);
    expect(saveCallCount).toBe(0);
  });

  it("preserves the settlement record when a failure includes a transaction", async () => {
    const app = makeApp({ settle: async () => ({
      success: false, errorReason: "permit2_storage_unavailable", network: V2_REQ.network, transaction: "tx",
    }) });
    const response = await settleRequest(app);
    expect(await response.json()).toMatchObject({ success: false, transaction: "tx" });
    expect(saveCallCount).toBe(1);
    expect(saved).toMatchObject({ status: "failed", txHash: "tx" });
  });

  it("rejects malformed Permit2 identity before entering the SDK", async () => {
    let broadcasts = 0;
    const app = makeApp({ settle: async () => { broadcasts++; return { success: true }; } });
    const body = permit2Body();
    body.paymentPayload.payload.permit2Authorization.nonce = "-1";
    const response = await app.request("/settle", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, errorReason: "permit2_invalid_authorization" });
    expect(broadcasts).toBe(0);
  });

  it("persists the settlement row and returns the SDK result on success", async () => {
    const facilitator = {
      verify: vi.fn(),
      settle: vi.fn(async () => ({
        success: true,
        transaction: "0xtxhash",
        network: "eip155:97",
        payer: "0xpayer",
        amount: "1000",
      })),
      getSupported: vi.fn(() => ({})),
      register: vi.fn(),
      registerExtension: vi.fn(),
    };
    const app = makeApp(facilitator);
    const res = await app.request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-KEY": "k1" },
      body: JSON.stringify(V2_BODY),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, transaction: "0xtxhash" });
    expect(saveCallCount).toBe(1);
    expect(saved).toMatchObject({
      sellerId: "SELLER1",
      network: "eip155:97",
      scheme: "exact",
      asset: "0xasset",
      payer: "0xpayer",
      nonce: "0xabc",
      amount: "1000",
      txHash: "0xtxhash",
      status: "success",
    });
  });

  it("returns the SDK result even when DB save fails (v1 ordering)", async () => {
    saveShouldFail = true;
    const facilitator = {
      verify: vi.fn(),
      settle: vi.fn(async () => ({
        success: true,
        transaction: "0xtxhash",
        network: "eip155:97",
      })),
      getSupported: vi.fn(() => ({})),
      register: vi.fn(),
      registerExtension: vi.fn(),
    };
    const app = makeApp(facilitator);
    const res = await app.request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-KEY": "k1" },
      body: JSON.stringify(V2_BODY),
    });

    // The settle itself succeeded; save failure must not turn a 200 into a 500.
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, transaction: "0xtxhash" });
    expect(saveCallCount).toBe(1);
  });

  it("persists a failed-settlement row with errorReason when settle fails", async () => {
    const facilitator = {
      verify: vi.fn(),
      settle: vi.fn(async () => ({
        success: false,
        transaction: "",
        network: "eip155:97",
        errorReason: "insufficient_balance",
      })),
      getSupported: vi.fn(() => ({})),
      register: vi.fn(),
      registerExtension: vi.fn(),
    };
    const app = makeApp(facilitator);
    const res = await app.request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-KEY": "k1" },
      body: JSON.stringify(V2_BODY),
    });

    expect(res.status).toBe(200);
    expect(saved).toMatchObject({ status: "failed", errorReason: "insufficient_balance" });
  });
});
