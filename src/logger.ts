import type { x402Facilitator } from "@x402/core/facilitator";
/**
 * Minimal structured logger. Swap for pino/winston in phase 2 if needed.
 */
import { Counter } from "prom-client";
import { LOG_QUEUE_BYTES, RollingLogFile, type LogFileOptions } from "./log-file.js";
import { registry } from "./metrics-registry.js";

export type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold = ORDER.info;

let logFile: RollingLogFile | undefined;

const droppedLines = new Counter({
  name: "logging_dropped_lines_total",
  help: "Log lines dropped when an output was unavailable or its queue was full",
  labelNames: ["sink", "reason"],
  registers: [registry],
});

/**
 * Set the minimum log level that will be emitted.
 *
 * @param level - The minimum level ("debug" | "info" | "warn" | "error").
 */
export function setLogLevel(level: Level): void {
  threshold = ORDER[level] ?? ORDER.info;
}

/**
 * Enable file logging with size-based rotation. The active path is stable
 * across restarts. Call once at startup.
 *
 * @param path - Destination log file path (resolved by the caller).
 * @param options - Maximum active file size and archive count.
 */
export function setLogFile(path: string, options: LogFileOptions = {}): void {
  if (logFile) throw new Error("File logging is already configured");
  logFile = new RollingLogFile(path, options, (reason, count) =>
    droppedLines.inc({ sink: "file", reason }, count));
}

export async function closeLogFile(): Promise<void> {
  const file = logFile;
  logFile = undefined;
  await file?.close();
}

function emit(level: Level, msg: string, meta?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return;
  const line = { ts: new Date().toISOString(), level, msg, ...(meta ?? {}) };
  const text = JSON.stringify(line);
  const isError = level === "error" || level === "warn";
  const stream = isError ? process.stderr : process.stdout;
  const bytes = Buffer.byteLength(text) + 1;
  if (stream.writableLength + bytes <= LOG_QUEUE_BYTES) {
    (isError ? console.error : console.log)(text);
  } else {
    droppedLines.inc({ sink: isError ? "stderr" : "stdout", reason: "capacity" });
  }
  logFile?.append(`${text}\n`, bytes);
}

export const logger = {
  debug: (msg: string, meta?: Record<string, unknown>) => emit("debug", msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => emit("info", msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => emit("warn", msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => emit("error", msg, meta),
};

/**
 * Bridge the `@bankofai/x402-*` SDK's process-global logger onto this app's
 * logger so SDK output lands in the same structured JSON stream and respects
 * {@link setLogLevel}. Pass the result to the SDK's `setLogger(...)` once at
 * startup (see `src/index.ts`).
 *
 * The SDK's `Logger` is `console`-shaped (variadic). Its call sites — including
 * the facilitator verify/settle hooks — use `log.<level>("message", metaObject)`,
 * so the first string becomes `msg` and a trailing plain object becomes `meta`;
 * any other arguments are preserved under `meta.args`.
 *
 * @returns A console-shaped logger forwarding to {@link logger}.
 */
export function toSdkLogger(): {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
} {
  const forward =
    (level: Level) =>
    (...args: unknown[]): void => {
      const [first, ...rest] = args;
      const msg = typeof first === "string" ? first : JSON.stringify(first);
      const isPlainObject = (v: unknown): v is Record<string, unknown> =>
        typeof v === "object" && v !== null && !Array.isArray(v);
      let meta: Record<string, unknown> | undefined;
      if (rest.length === 1 && isPlainObject(rest[0])) {
        meta = rest[0];
      } else if (rest.length > 0) {
        meta = { args: rest };
      }
      emit(level, msg, meta);
    };
  return {
    debug: forward("debug"),
    info: forward("info"),
    warn: forward("warn"),
    error: forward("error"),
  };
}

/** Preserve service lifecycle logging through official Core public hooks. */
export function attachFacilitatorLogging(facilitator: x402Facilitator): x402Facilitator {
  facilitator.onAfterVerify(async ({ requirements, result }) => {
    logger.info("x402 verify", { scheme: requirements.scheme, network: requirements.network, isValid: result.isValid });
  });
  facilitator.onVerifyFailure(async ({ requirements, error }) => {
    logger.warn("x402 verify failed", { scheme: requirements.scheme, network: requirements.network, error: error.message });
  });
  facilitator.onAfterSettle(async ({ requirements, result }) => {
    logger.info("x402 settle", { scheme: requirements.scheme, network: requirements.network, success: result.success, transaction: result.transaction });
  });
  facilitator.onSettleFailure(async ({ requirements, error }) => {
    logger.warn("x402 settle failed", { scheme: requirements.scheme, network: requirements.network, error: error.message });
  });
  return facilitator;
}
