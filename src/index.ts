/**
 * x402 Facilitator v2 entry point.
 *
 * Startup is staged via buildRuntimeConfig (src/runtime.ts):
 *   load config -> logging -> secrets -> DB -> auth -> GasFree -> serve HTTP.
 * Each stage has its own error context; the assembled RuntimeConfig carries
 * everything createApp / buildFacilitator need, so index.ts only wires the
 * HTTP servers and the shutdown handler.
 */
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { getWalletCliPasswordSource, loadConfig } from "./config.js";
import { disposeDatabase, getDatabasePool } from "./db/index.js";
import { stopApiKeyRefresher } from "./auth.js";
import { buildFacilitator } from "./facilitator.js";
import { createApp } from "./server.js";
import { metricsHandler } from "./metrics.js";
import { buildRuntimeConfig } from "./runtime.js";
import { closeLogFile, logger } from "./logger.js";
import { createSponsoringService } from "./sponsoring/service.js";
import { createSponsoringServices, closeSponsoringServices } from "./sponsoring/services.js";
import { buildTronFacilitatorSigner } from "./signer.js";
import { requireCanonicalNetwork } from "./network.js";
import { CachedWalletPassword, walletCliDependencies } from "./wallet-cli-password.js";

async function flushLogs(): Promise<void> {
  await Promise.race([closeLogFile().catch(() => {}), sleep(2000, undefined, { ref: false })]);
}

async function main(): Promise<void> {
  const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
  const revision = process.env.FACILITATOR_BUILD_REVISION;
  const buildInfo = {
    version,
    ...(/^[a-f0-9]{40}$/.test(revision ?? "") ? { revision } : {}),
  };
  const cfg = loadConfig();
  const readWalletPassword = getWalletCliPasswordSource(cfg);
  const rt = await buildRuntimeConfig(cfg);
  const walletPassword = readWalletPassword
    ? new CachedWalletPassword(readWalletPassword)
    : undefined;
  // Fetch while the startup credential is valid, before accepting signing requests.
  if (walletPassword) await (await walletPassword.acquire()).dispose();
  const walletDependencies = walletCliDependencies(walletPassword, cfg.wallet_cli?.max_concurrent);

  const sponsoring = await createSponsoringServices(rt.sponsoringConfigs, async config =>
    createSponsoringService(config, await buildTronFacilitatorSigner(requireCanonicalNetwork(config.network), walletDependencies),
      { pool: getDatabasePool(), walletDependencies }));

  const facilitator = await buildFacilitator(cfg, {
    gasfreeBaseUrlFor: rt.gasfreeBaseUrlFor,
    walletDependencies,
    sponsoring,
  });
  logger.info("Facilitator initialized", { ...buildInfo, networks: Object.keys(cfg.facilitator.networks ?? {}) });

  const app = createApp(facilitator, {
    buildInfo,
    rateLimit: rt.rateLimit,
    gasfreeSettings: () => rt.gasfreeSettings,
    metricsOnMainPort: rt.metricsOnMainPort,
    metricsEndpoint: rt.metricsEndpoint,
    maxRequestBodyBytes: rt.maxRequestBodyBytes,
    sponsoring,
  });
  for (const service of sponsoring) service.start();

  const servers: ServerType[] = [];
  servers.push(
    serve({ fetch: app.fetch, hostname: rt.host, port: rt.port }, (info) => {
      logger.info("X402 Facilitator listening", { host: info.address, port: info.port });
    }),
  );

  // Separate metrics server when monitoring uses a different port.
  if (!rt.metricsOnMainPort) {
    const metricsApp = new Hono();
    metricsApp.get(rt.metricsEndpoint, metricsHandler);
    servers.push(
      serve({ fetch: metricsApp.fetch, hostname: rt.host, port: rt.metricsPort }, (info) => {
        logger.info("Metrics endpoint listening", { port: info.port, path: rt.metricsEndpoint });
      }),
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", { signal });
    stopApiKeyRefresher();
    for (const s of servers) s.close();
    try {
      await closeSponsoringServices(sponsoring);
    } finally {
      walletPassword?.close();
      await disposeDatabase().finally(flushLogs);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (err) => {
  logger.error("Fatal startup error", { err: String(err) });
  await flushLogs();
  process.exit(1);
});
