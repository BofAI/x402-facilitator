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

type SubmitLogFields = Record<string, string | number>;

interface UpstreamFailureDetails {
  statusCode?: number;
  errorType?: string;
  errorCode?: string;
  errorMessage?: string;
  timeoutMs?: number;
  declaredBytes?: number;
  receivedBytes?: number;
  limitBytes?: number;
  contentEncoding?: string;
}

declare module "hono" {
  interface ContextVariableMap {
    gasFreeFailure?: {
      source: "proxy" | "upstream";
      errorCode?: string | number;
      errorReason?: string;
      errorMessage?: string;
      requestBody?: SubmitLogFields;
      upstream?: UpstreamFailureDetails;
    };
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

function proxyFailure(
  c: Context,
  status: number,
  errorCode: string,
  body: { detail: string } | { message: string; code?: string; error?: string },
  details?: { requestBody?: SubmitLogFields; upstream?: UpstreamFailureDetails },
): Response {
  c.set("gasFreeFailure", {
    source: "proxy", errorCode, errorMessage: "detail" in body ? body.detail : body.message, ...details,
  });
  return json(status, body);
}

const MAX_LOG_BODY_BYTES = 4096;
const textDecoder = new TextDecoder();

function parseLogJson(body: Uint8Array): Record<string, unknown> | undefined {
  if (body.byteLength === 0 || body.byteLength > MAX_LOG_BODY_BYTES) return undefined;
  try {
    const payload: unknown = JSON.parse(textDecoder.decode(body));
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      return payload as Record<string, unknown>;
    }
  } catch {
    // The proxy can pass through non-JSON responses.
  }
}

const TRON_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const DECIMAL = /^\d{1,78}$/;
const SUBMIT_LOG_FIELDS = {
  user: TRON_ADDRESS, receiver: TRON_ADDRESS, token: TRON_ADDRESS, serviceProvider: TRON_ADDRESS,
  value: DECIMAL, maxFee: DECIMAL, nonce: DECIMAL, deadline: DECIMAL, version: DECIMAL,
  requestId: /^[A-Za-z0-9_-]{1,80}$/,
};

function submitLogFields(payload: Record<string, unknown> | undefined): SubmitLogFields | undefined {
  if (!payload) return undefined;
  const fields: SubmitLogFields = {};
  for (const [field, pattern] of Object.entries(SUBMIT_LOG_FIELDS)) {
    const value = payload[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && pattern.test(String(value))) {
      fields[field] = value;
    } else if (typeof value === "string" && pattern.test(value)) {
      fields[field] = value;
    }
  }
  return fields;
}

/** Summarize an upstream error that may echo submitted values. */
function errorText(value: unknown, secrets: unknown[]): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) text = text.replaceAll(secret, "[redacted]");
  }
  return text
    .replace(/https?:\/\/\S+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic|ApiKey)\s+[A-Z0-9._+/:=-]+/gi, "[redacted]")
    .replace(/(\b(?:authorization|cookie|x-api-key|api[_-]?key|password|secret|private[_-]?key|token|sig(?:nature)?)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, "$1[redacted]")
    .replace(/\b(?:0x)?[a-f0-9]{64,}\b/gi, "[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 512) || undefined;
}

function upstreamException(error: unknown, secrets: unknown[]): UpstreamFailureDetails {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  return {
    errorType: error instanceof Error ? errorText(error.name, secrets) : undefined,
    errorCode: typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? errorText(code, secrets) : undefined,
    errorMessage: errorText(cause instanceof Error ? cause.message : String(cause), secrets),
    timeoutMs: error instanceof Error && error.name === "TimeoutError" ? UPSTREAM_TIMEOUT_MS : undefined,
  };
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

  // POST is only allowed for GasFree submit. Decode its body only on failure.
  const submitPayload = () => req.method === "POST" ? parseLogJson(bodyBytes) : undefined;
  const gatewayFailure = (code: string, message: string, upstream: UpstreamFailureDetails, payload = submitPayload()) =>
    proxyFailure(c, 502, code, { code: "bad_gateway", message }, { upstream, requestBody: submitLogFields(payload) });
  const requestSecrets = (payload: Record<string, unknown> | undefined) => [
    auth.Authorization, auth.Authorization.split(":").at(-1), creds.key, creds.secret,
    req.headers.get("authorization"), req.headers.get("x-api-key"), req.headers.get("cookie"),
    payload?.sig, payload?.signature,
    ...Array.from(reqUrl.searchParams.values()).filter((value) => value.length >= 8),
  ];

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
    const payload = submitPayload();
    const details = upstreamException(err, requestSecrets(payload));
    return details.timeoutMs
      ? gatewayFailure("upstream_timeout", "Upstream request timed out", details, payload)
      : gatewayFailure("upstream_request_failed", "Upstream request failed", details, payload);
  }

  const status = upstreamResp.status;
  const bodyless = status < 200 || status === 204 || status === 304;

  // Pre-reject when the upstream advertises a payload larger than the limit,
  // before buffering any of it. A malicious/errant upstream setting a huge
  // Content-Length never gets read into memory.
  const declaredBytes = Number(upstreamResp.headers.get("content-length") ?? NaN);
  if (!bodyless && Number.isFinite(declaredBytes) && declaredBytes > MAX_UPSTREAM_CONTENT_LENGTH) {
    return gatewayFailure("upstream_response_too_large", "Upstream response too large", {
      statusCode: status, declaredBytes, limitBytes: MAX_UPSTREAM_CONTENT_LENGTH,
    });
  }

  let total = 0;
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
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_UPSTREAM_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          return gatewayFailure("upstream_response_too_large", "Upstream response too large", {
            statusCode: status, receivedBytes: total, limitBytes: MAX_UPSTREAM_RESPONSE_BYTES,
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
      const payload = submitPayload();
      const secrets = requestSecrets(payload);
      const error = parseLogJson(respBody);
      const code = error?.code;
      const mediaType = upstreamResp.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      const plainMessage = !error && mediaType === "text/plain" && respBody.byteLength <= MAX_LOG_BODY_BYTES
        ? textDecoder.decode(respBody)
        : undefined;
      c.set("gasFreeFailure", {
        source: "upstream",
        errorCode: typeof code === "number" && Number.isSafeInteger(code) ? code : undefined,
        errorReason: errorText(error?.reason, secrets),
        errorMessage: errorText(error?.message, secrets) ?? errorText(error?.detail, secrets) ?? errorText(plainMessage, secrets),
        requestBody: submitLogFields(payload),
      });
    }
    return response;
  } catch (err) {
    const payload = submitPayload();
    const secrets = requestSecrets(payload);
    return gatewayFailure("upstream_response_read_failed", "Upstream response could not be read", {
      ...upstreamException(err, secrets),
      statusCode: status,
      declaredBytes: Number.isFinite(declaredBytes) && declaredBytes >= 0 ? declaredBytes : undefined,
      receivedBytes: total,
      contentEncoding: errorText(upstreamResp.headers.get("content-encoding"), secrets),
    }, payload);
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
