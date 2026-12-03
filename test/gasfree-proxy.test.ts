/**
 * Verifies HMAC signing, path mapping and header policy compatibility with v1.
 */
import { createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../src/logger.js";
import { metricsMiddleware, registry } from "../src/metrics.js";
import {
  generateApiSignature,
  resolveUpstream,
  registerGasFreeProxy,
  type GasFreeProxySettings,
} from "../src/gasfree-proxy.js";

function nodeStyleSignature(method: string, path: string, ts: number, secret: string): string {
  return createHmac("sha256", secret).update(`${method.toUpperCase()}${path}${ts}`, "utf8").digest("base64");
}

const NILE_SETTINGS: GasFreeProxySettings = {
  nileCreds: { key: "gf-key", secret: "gf-secret" },
  mainnetCreds: null,
  upstreamNile: "https://open-test.gasfree.io",
  upstreamMainnet: "https://open.gasfree.io",
};

const BOTH_NETWORKS: GasFreeProxySettings = {
  ...NILE_SETTINGS,
  mainnetCreds: { key: "mainnet-key", secret: "mainnet-test-secret" },
};

/** Build an app with the proxy registered and a captured fetch mock. */
function appWith(settings: GasFreeProxySettings, response: Response, ...middleware: MiddlewareHandler[]) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  const app = new Hono();
  for (const handler of middleware) app.use("*", handler);
  registerGasFreeProxy(app, () => settings);
  return { app, fetchMock };
}

function sentHeaders(fetchMock: ReturnType<typeof vi.fn>): Record<string, string> {
  const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers)) out[k.toLowerCase()] = v;
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("generateApiSignature", () => {
  it.each([
    ["GET", "/nile/api/v1/config/token/all", 1700000000, "test-secret"],
    ["POST", "/tron/api/v1/gasfree/submit", 1735689600, "rPX7NXuJQUhbnS_ApFoB79WnKWzzXTwHqbovgGdKwmg"],
  ] as const)("matches node-style HMAC (%s %s)", (method, path, ts, secret) => {
    expect(generateApiSignature(method, path, ts, secret)).toBe(nodeStyleSignature(method, path, ts, secret));
  });
});

describe("resolveUpstream", () => {
  it.each([
    ["GET", "/api/v1/config/provider/all"],
    ["GET", "/api/v1/config/token/all"],
    ["GET", "/api/v1/address/TKjDQRKPJq5DjGAtWe7GNHWPHGqdK9LmJv"],
    ["GET", "/api/v1/gasfree/example-trace-id"],
    ["POST", "/api/v1/gasfree/submit"],
  ])("maps %s %s on both networks", (method, path) => {
    const mainnetBase = "https://mainnet.gasfree.test";
    const nileBase = "https://nile.gasfree.test";
    expect(resolveUpstream(method, `/mainnet${path}`, mainnetBase, nileBase)).toEqual({
      base: mainnetBase, path: `/tron${path}`, profile: "mainnet",
    });
    expect(resolveUpstream(method, `/nile${path}`, mainnetBase, nileBase)).toEqual({
      base: nileBase, path: `/nile${path}`, profile: "nile",
    });
  });
});

describe("proxy request", () => {
  it.each([
    ["GET", "/mainnet"],
    ["GET", "/nile/api/v1/example/unknown"],
    ["GET", "/mainnet/api/v1/example/unknown"],
    ["HEAD", "/nile/api/v1/config/token/all"],
    ["PUT", "/nile/api/v1/config/token/all"],
    ["POST", "/mainnet/api/v1/config/provider/all"],
    ["GET", "/mainnet/api/v1/gasfree/submit"],
    ["GET", "/nile/api/v1/gasfree/example/trace"],
    ["GET", "/nile/api/v1/gasfree/example%20trace"],
    ["GET", "/mainnet/api/v1//config/provider/all"],
    ["GET", "/mainnet/api/v1/config/provider/all/"],
  ])("returns 404 locally for %s %s", async (method, path) => {
    const { app, fetchMock } = appWith(BOTH_NETWORKS, new Response("{}"));
    const response = await app.request(path, { method });

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the validated path for both the mainnet signature and upstream request", async () => {
    const { app, fetchMock } = appWith(BOTH_NETWORKS, new Response("{}"));
    const path = "/api/v1/gasfree/example-trace-id";
    const response = await app.request(`/mainnet${path}?limit=1`);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${BOTH_NETWORKS.upstreamMainnet}/tron${path}?limit=1`,
      expect.objectContaining({ method: "GET", redirect: "error" }),
    );
    const headers = sentHeaders(fetchMock);
    const signature = nodeStyleSignature("GET", `/tron${path}`, Number(headers["timestamp"]), "mainnet-test-secret");
    expect(headers["authorization"]).toBe(`ApiKey mainnet-key:${signature}`);
  });

  it("forwards GasFree auth and strips client Authorization / secrets", async () => {
    const resp = new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    const { app, fetchMock } = appWith(NILE_SETTINGS, resp);

    await app.request("/nile/api/v1/config/token/all", {
      headers: {
        Authorization: "Bearer user-token",
        Accept: "application/json",
        "X-API-KEY": "facilitator-secret-must-not-leak",
        Cookie: "session=evil",
        "X-Custom": "1",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://open-test.gasfree.io/nile/api/v1/config/token/all");
    const h = sentHeaders(fetchMock);
    expect(h["authorization"]).toMatch(/^ApiKey gf-key:/);
    expect(h["timestamp"]).toBeDefined();
    expect(h["accept"]).toBe("application/json");
    expect(h["authorization"]).not.toContain("Bearer");
    expect(h["x-api-key"]).toBeUndefined();
    expect(h["cookie"]).toBeUndefined();
    expect(h["x-custom"]).toBeUndefined();
    expect(h["content-type"]).toBeUndefined();
  });

  it("sets application/json content-type when POST has a body", async () => {
    const resp = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const { app, fetchMock } = appWith(NILE_SETTINGS, resp);
    await app.request("/nile/api/v1/gasfree/submit", { method: "POST", body: "{}" });
    expect(sentHeaders(fetchMock)["content-type"]).toBe("application/json");
  });

  it("preserves client JSON charset on POST", async () => {
    const resp = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const { app, fetchMock } = appWith(NILE_SETTINGS, resp);
    const ct = "application/json; charset=utf-8";
    await app.request("/nile/api/v1/gasfree/submit", { method: "POST", body: "{}", headers: { "Content-Type": ct } });
    expect(sentHeaders(fetchMock)["content-type"]).toBe(ct);
  });

  it("overrides non-JSON content-type when POST has a body", async () => {
    const resp = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const { app, fetchMock } = appWith(NILE_SETTINGS, resp);
    await app.request("/nile/api/v1/gasfree/submit", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "text/plain" },
    });
    expect(sentHeaders(fetchMock)["content-type"]).toBe("application/json");
  });

  it("strips content-encoding from the upstream response", async () => {
    const resp = new Response(gzipSync(Buffer.from('{"ok":true}')), {
      status: 200,
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    const { app } = appWith(NILE_SETTINGS, resp);
    const r = await app.request("/nile/api/v1/config/token/all");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-encoding")).toBeNull();
  });

  it("returns 503 when credentials are missing for the resolved network", async () => {
    const resp = new Response("{}", { status: 200 });
    const { app } = appWith(NILE_SETTINGS, resp);
    const r = await app.request("/mainnet/api/v1/config/token/all");
    expect(r.status).toBe(503);
  });

  it("returns 404 for an unknown prefix", async () => {
    const resp = new Response("{}", { status: 200 });
    const { app } = appWith(NILE_SETTINGS, resp);
    const r = await app.request("/unknown/path");
    expect(r.status).toBe(404);
  });
});

describe("GasFree HTTP error metrics and logs", () => {
  beforeEach(() => registry.resetMetrics());

  it.each([
    [401, "4xx"],
    [429, "4xx"],
    [503, "5xx"],
  ] as const)("uses the same labels for an upstream %i response and its log", async (statusCode, status) => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const upstreamBody = { code: 10102, reason: "request_rejected", message: "GasFree rejected the request" };
    const { app } = appWith(BOTH_NETWORKS, Response.json(upstreamBody, { status: statusCode }), metricsMiddleware);
    const response = await app.request("/mainnet/api/v1/config/provider/all?trace=private-query", {
      headers: { "X-Request-ID": "gasfree-request-1", Authorization: "Bearer private-auth" },
    });

    expect(response.status).toBe(statusCode);
    expect(await response.json()).toEqual(upstreamBody);
    expect(await registry.metrics()).toContain(`http_requests_total{method="GET",status="${status}",handler="/mainnet/*"} 1`);
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", {
      method: "GET", handler: "/mainnet/*", status, statusCode, source: "upstream",
      errorCode: 10102, requestId: "gasfree-request-1", durationMs: expect.any(Number),
      errorReason: "request_rejected", errorMessage: "GasFree rejected the request",
      request: { path: "/mainnet/api/v1/config/provider/all", queryKeys: ["trace"] },
    });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-query|private-auth/);
  });

  it("records GasFree submit fields and redacts credentials and signatures echoed by upstream", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const submit = {
      user: "TJRabPrwbZy45sbavfcjinPJC18kjpRTv8",
      value: "1000000", maxFee: "100", nonce: 5, deadline: 1796285000, version: 1,
      requestId: "x402-submit-1", sig: "signed-transfer-sentinel", privateKey: "body-private-key",
    };
    const body = JSON.stringify(submit);
    const upstreamBody = {
      code: 123,
      reason: "INVALID_SIGNATURE",
      message: "Signature mismatch: signed-transfer-sentinel; API key mainnet-key; Bearer user-auth-sentinel; query-token-sentinel",
      data: { privateKey: "upstream-private-key" },
    };
    const { app, fetchMock } = appWith(BOTH_NETWORKS, Response.json(upstreamBody, { status: 400 }), metricsMiddleware);
    const response = await app.request("/mainnet/api/v1/gasfree/submit?token=query-token-sentinel", {
      method: "POST", body,
      headers: { Authorization: "Bearer user-auth-sentinel", "Content-Length": String(Buffer.byteLength(body)) },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(upstreamBody);
    expect(Buffer.from(fetchMock.mock.calls[0][1].body).toString()).toBe(body);
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      errorCode: 123, errorReason: "INVALID_SIGNATURE", errorMessage: expect.stringContaining("Signature mismatch"),
      request: {
        path: "/mainnet/api/v1/gasfree/submit", queryKeys: ["token"], contentLength: Buffer.byteLength(body),
        body: {
          user: submit.user, value: submit.value, maxFee: submit.maxFee, nonce: submit.nonce,
          deadline: submit.deadline, version: submit.version, requestId: submit.requestId,
        },
      },
    }));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /signed-transfer-sentinel|mainnet-key|user-auth-sentinel|body-private-key|query-token-sentinel|upstream-private-key/,
    );
  });

  it("logs a locally rejected route under the same 4xx metric without calling upstream", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { app, fetchMock } = appWith(BOTH_NETWORKS, Response.json({}), metricsMiddleware);
    const response = await app.request("/nile/unsupported-path");

    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await registry.metrics()).toContain('http_requests_total{method="GET",status="4xx",handler="/nile/*"} 1');
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      method: "GET", handler: "/nile/*", status: "4xx", statusCode: 404,
      source: "proxy", errorCode: "route_not_found",
      errorMessage: "Unsupported GasFree method or path",
      request: { path: "/nile/unsupported-path", queryKeys: [] },
      requestId: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
    }));
  });

  it("keeps an upstream 413 distinct from a local body limit rejection", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { app } = appWith(BOTH_NETWORKS, new Response("payload too large", { status: 413 }), metricsMiddleware);
    const response = await app.request("/nile/api/v1/config/token/all");

    expect(response.status).toBe(413);
    expect(await response.text()).toBe("payload too large");
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      handler: "/nile/*", status: "4xx", statusCode: 413, source: "upstream",
      errorMessage: "payload too large",
    }));
    expect(warn.mock.calls[0][1]?.errorCode).toBeUndefined();
  });

  it("uses the HTTP status for upstream HTML errors", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const upstreamBody = "<html>Internal error page</html>";
    const upstream = new Response(upstreamBody, { status: 503, headers: { "Content-Type": "text/html" } });
    const { app } = appWith(BOTH_NETWORKS, upstream, metricsMiddleware);
    const response = await app.request("/nile/api/v1/config/token/all");

    expect(await response.text()).toBe(upstreamBody);
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      statusCode: 503, source: "upstream", errorMessage: "Service Unavailable",
    }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(upstreamBody);
  });

  it("attributes a body limit rejection to the matched GasFree route before forwarding", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { app, fetchMock } = appWith(BOTH_NETWORKS, Response.json({}), metricsMiddleware, bodyLimit({ maxSize: 1 }));
    const response = await app.request("/nile/api/v1/gasfree/submit", {
      method: "POST", body: "{}", headers: { "Content-Length": "2" },
    });

    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await registry.metrics()).toContain('http_requests_total{method="POST",status="4xx",handler="/nile/*"} 1');
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      method: "POST", handler: "/nile/*", status: "4xx", statusCode: 413,
      source: "middleware", errorCode: "body_too_large",
      errorMessage: "Request body too large",
      request: { path: "/nile/api/v1/gasfree/submit", queryKeys: [], contentLength: 2 },
    }));
  });

  it.each([
    [200, "2xx", "{}"],
    [304, "3xx", null],
  ] as const)("keeps a GasFree %i response out of the error log", async (statusCode, status, body) => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { app } = appWith(BOTH_NETWORKS, new Response(body, { status: statusCode }), metricsMiddleware);
    const response = await app.request("/mainnet/api/v1/config/token/all");

    expect(response.status).toBe(statusCode);
    expect(await registry.metrics()).toContain(`http_requests_total{method="GET",status="${status}",handler="/mainnet/*"} 1`);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("GasFree proxy upstream transport and response errors", () => {
  function appWithFetch(fetchImpl: () => Promise<Response>) {
    vi.stubGlobal("fetch", vi.fn(fetchImpl));
    const app = new Hono();
    app.use("*", metricsMiddleware);
    registerGasFreeProxy(app, () => NILE_SETTINGS);
    return app;
  }

  it("logs the redacted connection cause with the originating request", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const cause = Object.assign(new Error("connect ECONNREFUSED https://upstream.invalid/gf-secret"), {
      code: "ECONNREFUSED",
    });
    const app = appWithFetch(async () => { throw new TypeError("fetch failed", { cause }); });
    const res = await app.request("/nile/api/v1/config/token/all", {
      headers: { "X-Request-ID": "gasfree-connection-1" },
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "bad_gateway", message: "Upstream request failed" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      errorCode: "upstream_request_failed",
      requestId: "gasfree-connection-1",
      upstream: { errorType: "TypeError", errorCode: "ECONNREFUSED", errorMessage: "connect ECONNREFUSED [redacted URL]" },
    }));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/upstream\.invalid|gf-secret/);
  });

  it("logs the configured timeout on the same 502 warning", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const app = appWithFetch(async () => { throw new DOMException("Request took too long", "TimeoutError"); });
    const res = await app.request("/nile/api/v1/config/token/all", {
      headers: { "X-Request-ID": "gasfree-timeout-1" },
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "bad_gateway", message: "Upstream request timed out" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      errorCode: "upstream_timeout",
      requestId: "gasfree-timeout-1",
      upstream: { errorType: "TimeoutError", errorMessage: "Request took too long", timeoutMs: 60_000 },
    }));
  });

  it("returns 502 when the upstream body stream throws (unreadable body)", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const badResp = new Response("ok", { status: 200, headers: { "Content-Encoding": "gzip" } });
    // Force the streaming reader to throw, simulating a body that becomes
    // unreadable mid-transfer (the guard streams, it does not call arrayBuffer()).
    vi.spyOn(badResp, "body", "get").mockReturnValue({
      getReader: () => ({ read: () => Promise.reject(new Error("unexpected end of stream")), cancel: () => Promise.resolve() }),
    });
    const app = appWithFetch(async () => badResp);
    const res = await app.request("/nile/api/v1/config/token/all");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "bad_gateway", message: "Upstream response could not be read" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      errorCode: "upstream_response_read_failed",
      upstream: {
        statusCode: 200, receivedBytes: 0, contentEncoding: "gzip",
        errorType: "Error", errorMessage: "unexpected end of stream",
      },
    }));
  });

  it("returns 502 before reading when Content-Length exceeds the limit", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    // A hostile upstream advertises a huge payload; the body must never be read.
    const resp = new Response(new Uint8Array(0), {
      status: 200,
      headers: { "content-length": String(16 * 1024 * 1024 + 1) },
    });
    const readerSpy = vi.spyOn(resp, "body", "get");
    const app = appWithFetch(async () => resp);
    const res = await app.request("/nile/api/v1/config/token/all");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "bad_gateway", message: "Upstream response too large" });
    // Body was never streamed because the Content-Length pre-check rejected first.
    expect(readerSpy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      statusCode: 502, errorCode: "upstream_response_too_large",
      upstream: { statusCode: 200, declaredBytes: 16 * 1024 * 1024 + 1, limitBytes: 16 * 1024 * 1024 },
    }));
  });

  it("returns 502 when upstream response exceeds the size limit", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const oversized = new Uint8Array(16 * 1024 * 1024 + 1);
    const resp = new Response(oversized, { status: 200 });
    const app = appWithFetch(async () => resp);
    const res = await app.request("/nile/api/v1/config/token/all");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "bad_gateway", message: "Upstream response too large" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("GasFree HTTP request failed", expect.objectContaining({
      statusCode: 502, errorCode: "upstream_response_too_large",
      upstream: { statusCode: 200, receivedBytes: oversized.byteLength, limitBytes: 16 * 1024 * 1024 },
    }));
  });

  it("still passes through a normal 200 response", async () => {
    const resp = new Response(gzipSync(Buffer.from('{"ok":true}')), {
      status: 200,
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    const app = appWithFetch(async () => resp);
    const res = await app.request("/nile/api/v1/config/token/all");
    expect(res.status).toBe(200);
  });

  it("does not echo upstream headers on a 502 read error", async () => {
    const badResp = new Response("ok", {
      status: 200,
      headers: { "x-sensitive": "leak", "content-encoding": "gzip" },
    });
    vi.spyOn(badResp, "body", "get").mockReturnValue({
      getReader: () => ({ read: () => Promise.reject(new Error("decode failed")), cancel: () => Promise.resolve() }),
    });
    const app = appWithFetch(async () => badResp);
    const res = await app.request("/nile/api/v1/config/token/all");
    expect(res.status).toBe(502);
    expect(res.headers.get("x-sensitive")).toBeNull();
    expect(res.headers.get("content-encoding")).toBeNull();
  });
});
