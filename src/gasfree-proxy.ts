/**
 * Proxy for approved routes on the GasFree Open API:
 *
 *   /mainnet/...  ->  <upstream_mainnet>/tron/...   (HMAC signed)
 *   /nile/...     ->  <upstream_nile>/nile/...      (HMAC signed)
 *
 * The HMAC signature covers method + upstream path + timestamp (no query, no body).
 * Request headers are default-deny whitelisted; the client's Authorization is never
 * forwarded — the proxy injects its own ApiKey credentials server-side.
 */
import { createHmac } from "node:crypto";
import type { Context, Handler, Hono } from "hono";
import { logger } from "./logger.js";

declare module "hono" {
  interface ContextVariableMap {
    gasFreeFailure?: { source: "proxy" | "upstream"; errorCode?: string | number };
  }
}

// ---------------------------------------------------------------------------
// Settings (port of state.py / lifecycle.py)
// ---------------------------------------------------------------------------

export interface GasFreeProxySettings {
  nileCreds: { key: string; secret: string } | null;
  mainnetCreds: { key: string; secret: string } | null;
  upstreamNile: string;
  upstreamMainnet: string;
}

// ---------------------------------------------------------------------------
// HMAC signing (port of signing.py)
// ---------------------------------------------------------------------------

/** HMAC-SHA256(method + path + timestamp), Base64 digest. */
export function generateApiSignature(
  method: string,
  path: string,
  timestamp: number,
  apiSecret: string,
): string {
  const message = `${method.toUpperCase()}${path}${timestamp}`;
  return createHmac("sha256", apiSecret).update(message, "utf8").digest("base64");
}

/** GasFree HMAC auth headers only (Content-Type is not signed). */
export function buildAuthHeaders(
  method: string,
  path: string,
  apiKey: string,
  apiSecret: string,
  timestamp?: number,
): Record<string, string> {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const sig = generateApiSignature(method, path, ts, apiSecret);
  return {
    Timestamp: String(ts),
    Authorization: `ApiKey ${apiKey}:${sig}`,
  };
}

// ---------------------------------------------------------------------------
// Path mapping (port of mapping.py)
// ---------------------------------------------------------------------------

export type Profile = "mainnet" | "nile";

const SUBMIT_PATH = "/api/v1/gasfree/submit";
const CONFIG_PATHS = new Set([
  "/api/v1/config/provider/all",
  "/api/v1/config/token/all",
]);
// Account addresses and trace IDs cannot introduce another URL path segment.
const LOOKUP_PATH = /^\/api\/v1\/(?:address|gasfree)\/[A-Za-z0-9_-]+$/;

/**
 * Allow supported method and path pairs before constructing the upstream path
 * used for both the request URL and HMAC signing.
 */
export function resolveUpstream(
  method: string,
  clientPath: string,
  upstreamMainnet: string,
  upstreamNile: string,
): { base: string; path: string; profile: Profile } | null {
  const match = /^\/(mainnet|nile)(\/.*)$/.exec(clientPath);
  if (!match) return null;

  const [, profile, path] = match;
  // Reserve the submit route before matching the trace ID lookup.
  const allowed = path.toLowerCase() === SUBMIT_PATH
    ? method === "POST" && path === SUBMIT_PATH
    : method === "GET" && (CONFIG_PATHS.has(path) || LOOKUP_PATH.test(path));
  if (!allowed) return null;

  if (profile === "mainnet") {
    return { base: upstreamMainnet.replace(/\/+$/, ""), path: `/tron${path}`, profile };
  }
  return { base: upstreamNile.replace(/\/+$/, ""), path: `/nile${path}`, profile: "nile" };
}

// ---------------------------------------------------------------------------
// Header policy (port of router.py)
// ---------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const ALLOWED_REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "x-request-id",
  "traceparent",
  "tracestate",
]);

const METHODS_TYPICALLY_WITH_BODY = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Upstream request timeout, mirroring v1's httpx.AsyncClient(timeout=60.0). */
const UPSTREAM_TIMEOUT_MS = 60_000;

/** Max upstream response body size (16 MiB); protects against runaway responses. */
const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Hard reject before reading any body when the upstream advertises a larger payload. */
const MAX_UPSTREAM_CONTENT_LENGTH = MAX_UPSTREAM_RESPONSE_BYTES;

const RESPONSE_STRIP_NAMES = new Set([
  "transfer-encoding",
  "connection",
  "content-length",
  "content-encoding",
]);

/** Collect the whitelisted request headers the client may send upstream. */
function collectAllowedRequestHeaders(
  headers: Headers,
  method: string,
  hasBody: boolean,
): Record<string, string> {
  const forwardContentType = hasBody && METHODS_TYPICALLY_WITH_BODY.has(method.toUpperCase());
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lk = key.toLowerCase();
    if (HOP_BY_HOP.has(lk) || lk === "host" || lk === "content-length") return;
    if (!ALLOWED_REQUEST_HEADERS.has(lk)) return;
    if (lk === "content-type" && !forwardContentType) return;
    out[key] = value;
  });
  return out;
}

/** Non-empty body must be application/json for GasFree; preserve client charset if already JSON. */
function ensureJsonContentType(pairs: Record<string, string>, hasBody: boolean): void {
  if (!hasBody) return;
  let clientCt: string | undefined;
  for (const [k, v] of Object.entries(pairs)) {
    if (k.toLowerCase() === "content-type") {
      clientCt = v;
      delete pairs[k];
    }
  }
  if (clientCt && clientCt.split(";")[0].trim().toLowerCase() === "application/json") {
    pairs["Content-Type"] = clientCt;
  } else {
    pairs["Content-Type"] = "application/json";
  }
}

/** Auth headers override same-named client headers (case-insensitive). */
function mergeRequestHeaders(
  allowed: Record<string, string>,
  auth: Record<string, string>,
): Record<string, string> {
  const authKeysLower = new Set(Object.keys(auth).map((k) => k.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(allowed)) {
    if (!authKeysLower.has(k.toLowerCase())) out[k] = v;
  }
  return { ...out, ...auth };
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function proxyFailure(c: Context, status: number, errorCode: string, body: unknown): Response {
  c.set("gasFreeFailure", { source: "proxy", errorCode });
  return json(status, body);
}

// GasFree error envelopes use a numeric code. Keep the upstream message and
// any other response data out of the request log.
function upstreamErrorCode(body: Uint8Array): number | undefined {
  if (body.byteLength === 0 || body.byteLength > 4096) return undefined;
  try {
    const code: unknown = JSON.parse(new TextDecoder().decode(body))?.code;
    return typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Concatenate Uint8Array chunks into a single buffer. */
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function proxyRequest(c: Context, settings: GasFreeProxySettings | null): Promise<Response> {
  if (settings === null) {
    return proxyFailure(c, 503, "proxy_not_initialized", { detail: "gasfree_open_proxy not initialized" });
  }

  const req = c.req.raw;
  const reqUrl = new URL(req.url);
  const resolved = resolveUpstream(req.method, reqUrl.pathname, settings.upstreamMainnet, settings.upstreamNile);
  if (resolved === null) {
    return proxyFailure(c, 404, "route_not_found", {
      error: "route_not_found",
      message: "Unsupported GasFree method or path",
    });
  }

  const creds = resolved.profile === "mainnet" ? settings.mainnetCreds : settings.nileCreds;
  if (creds === null) {
    return proxyFailure(c, 503, "credentials_not_configured", {
      detail:
        "GasFree API credentials not configured for this environment (tron:mainnet or tron:nile)",
    });
  }

  const auth = buildAuthHeaders(req.method, resolved.path, creds.key, creds.secret);

  const upstreamUrl = `${resolved.base}${resolved.path}${reqUrl.search}`;

  const bodyBytes = METHODS_TYPICALLY_WITH_BODY.has(req.method.toUpperCase())
    ? new Uint8Array(await req.arrayBuffer())
    : new Uint8Array(0);
  const hasBody = bodyBytes.byteLength > 0;

  const allowed = collectAllowedRequestHeaders(req.headers, req.method, hasBody);
  const headers = mergeRequestHeaders(allowed, auth);
  ensureJsonContentType(headers, hasBody);

  let upstreamResp: Response;
  try {
    upstreamResp = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: hasBody ? bodyBytes : undefined,
      redirect: "error",
      // undici has no default timeout; bound it so a stalled upstream cannot pin
      // the connection indefinitely (v1 used httpx timeout=60s).
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    logger.warn("GasFree open proxy upstream error", { err: String(err), timedOut });
    return proxyFailure(c, 502, timedOut ? "upstream_timeout" : "upstream_request_failed", {
      code: "bad_gateway",
      message: timedOut ? "Upstream request timed out" : "Upstream request failed",
    });
  }

  const status = upstreamResp.status;
  const bodyless = status < 200 || status === 204 || status === 304;

  // Pre-reject when the upstream advertises a payload larger than the limit,
  // before buffering any of it. A malicious/errant upstream setting a huge
  // Content-Length never gets read into memory.
  const declared = upstreamResp.headers.get("content-length");
  if (!bodyless && declared) {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_UPSTREAM_CONTENT_LENGTH) {
      logger.warn("GasFree upstream response exceeded Content-Length limit", {
        status,
        bytes: declaredBytes,
        limit: MAX_UPSTREAM_CONTENT_LENGTH,
      });
      return proxyFailure(c, 502, "upstream_response_too_large", {
        code: "bad_gateway",
        message: "Upstream response too large",
      });
    }
  }

  try {
    // Stream the body and accumulate byte length so we can abort as soon as the
    // limit is exceeded, rather than buffering the entire (potentially huge)
    // response first. undici decompresses gzip/br transparently as it streams,
    // and a successful fetch does not guarantee the body is readable, so
    // reading, decompression, and encoding errors are all captured here.
    const reader = upstreamResp.body?.getReader();
    if (!bodyless && !reader) {
      throw new Error("upstream body is not readable");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_UPSTREAM_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          logger.warn("GasFree upstream response exceeded size limit while streaming", {
            status,
            bytes: total,
            limit: MAX_UPSTREAM_RESPONSE_BYTES,
          });
          return proxyFailure(c, 502, "upstream_response_too_large", {
            code: "bad_gateway",
            message: "Upstream response too large",
          });
        }
        chunks.push(value);
      }
    }
    const respBody = bodyless ? new Uint8Array(0) : concatBytes(chunks);

    const outHeaders = new Headers();
    upstreamResp.headers.forEach((value, key) => {
      if (!RESPONSE_STRIP_NAMES.has(key.toLowerCase())) outHeaders.append(key, value);
    });
    const response = new Response(bodyless ? null : respBody, { status, headers: outHeaders });
    if (status >= 400 && status < 600) {
      c.set("gasFreeFailure", { source: "upstream", errorCode: upstreamErrorCode(respBody) });
    }
    return response;
  } catch (err) {
    logger.warn("GasFree open proxy upstream response read error", {
      status,
      contentEncoding: upstreamResp.headers.get("content-encoding") ?? null,
      err: String(err),
    });
    return proxyFailure(c, 502, "upstream_response_read_failed", {
      code: "bad_gateway",
      message: "Upstream response could not be read",
    });
  }
}

/**
 * Register the GasFree proxy namespaces on a Hono app.
 *
 * @param app - The hono app.
 * @param getSettings - Returns current proxy settings (resolved at startup), or null if uninitialized.
 */
export function registerGasFreeProxy(app: Hono, getSettings: () => GasFreeProxySettings | null): void {
  const handler: Handler = (c) => proxyRequest(c, getSettings());
  for (const prefix of ["/mainnet", "/nile"]) {
    app.all(prefix, handler);
    app.all(`${prefix}/*`, handler);
  }
}
