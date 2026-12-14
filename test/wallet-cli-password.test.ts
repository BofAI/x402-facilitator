import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { resolveWallet, type Eip712Capable } from "@bankofai/agent-wallet";
import { parseWalletCliNetwork, WalletCliClient } from "@bankofai/agent-wallet/advanced";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { getWalletCliPasswordSource } from "../src/config.js";
import { CachedWalletPassword, walletCliDependencies } from "../src/wallet-cli-password.js";

const network = "tron:3448148188";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("loads once on concurrent acquisition and issues independent, single-use leases", async () => {
  const load = vi.fn(async () => "fixture-password");
  const cache = new CachedWalletPassword(load);
  const send = (chunks: Buffer[]) => new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  try {
    expect(load).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([cache.acquire(), cache.acquire()]);
    expect(load).toHaveBeenCalledTimes(1);
    const received: Buffer[] = [];
    await first.writeTo(send(received));
    await expect(first.writeTo(send(received))).rejects.toThrow(/once/);
    await first.dispose();
    await second.writeTo(send(received));
    await second.dispose();
    expect(received.map(value => value.toString())).toEqual(["fixture-password", "fixture-password"]);
  } finally {
    cache.close();
  }
});

it("reuses the startup password after the 1Password token expires", async () => {
  vi.useFakeTimers();
  const load = vi.fn().mockResolvedValueOnce("old").mockRejectedValue(new Error("Token expired"));
  const cache = new CachedWalletPassword(load);
  try {
    await (await cache.acquire()).dispose();
    await vi.advanceTimersByTimeAsync(300_000);
    await (await cache.acquire()).dispose();
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60 * 1000);
    const lease = await cache.acquire();
    const output: Buffer[] = [];
    await lease.writeTo(new Writable({
      write(chunk: Buffer, _encoding, callback) { output.push(chunk); callback(); },
    }));
    expect(Buffer.concat(output).toString()).toBe("old");
    await lease.dispose();
    expect(output[0]).toEqual(Buffer.alloc(3));
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    cache.close();
  }
});

it("invalidates existing leases and rejects acquisition on close", async () => {
  const cache = new CachedWalletPassword(async () => "initial");
  const lease = await cache.acquire();
  cache.close();
  await expect(cache.acquire()).rejects.toThrow(/closed/);
  await expect(lease.writeTo(new Writable())).rejects.toThrow(/disposed/);
});

it("rejects an in-flight lookup on close", async () => {
  let complete!: (password: string) => void;
  const load = vi.fn().mockImplementationOnce(
    () => new Promise<string>(resolve => { complete = resolve; }),
  );
  const cache = new CachedWalletPassword(load);
  const pending = cache.acquire();
  cache.close();
  complete("late");
  await expect(pending).rejects.toThrow(/closed/);
  await expect(cache.acquire()).rejects.toThrow(/closed/);
});

it("retries a failed lookup without exposing the provider error", async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error("internal fixture")).mockResolvedValueOnce("recovered");
  const cache = new CachedWalletPassword(load);
  try {
    await expect(cache.acquire()).rejects.toThrow(/^Unable to read wallet-cli password from 1Password$/);
    await (await cache.acquire()).dispose();
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    cache.close();
  }
});

function installWalletCliFixture(dir: string) {
  const script = join(dir, "wallet-cli.cjs");
  writeFileSync(script, `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const password = fs.readFileSync(0, "utf8");
    const lock = __dirname + "/running";
    fs.closeSync(fs.openSync(lock, "wx"));
    process.on("exit", () => fs.unlinkSync(lock));
    fs.appendFileSync(__dirname + "/calls", (args[0] === "-o" ? args.at(-1) : args[0]) + "\\n");
    if (Object.keys(process.env).some(key => /^OP_/i.test(key) || key === "AGENT_WALLET_PASSWORD")) process.exit(10);
    if (!args.includes("json") || (password && args.includes(password))) process.exit(11);
    const version = "4.15.0";
    const chain = { family: "tron", network: "tron:3448148188", chainId: "3448148188" };
    const address = "TMSgJxtPw29AFEHMXsjGo4kWV7UwbCToHJ";
    const success = (command, data, target) => JSON.stringify({
      schema: "wallet-cli.result.v1", success: true, command, chain: target, data,
      meta: { durationMs: 1, warnings: [] },
    });
    if (args.includes("--version")) {
      process.stdout.write(version);
    } else if (args.includes("--json-schema")) {
      process.stdout.write(JSON.stringify({ tool: "wallet-cli", version, globalFlags: [], commands: [
        { id: "current", kind: "neutral", path: ["current"] },
        { id: "tx.sign", kind: "chain", families: ["tron"], path: ["tx", "sign"] },
        { id: "typed-data.sign", kind: "chain", families: ["tron"], path: ["typed-data", "sign"] },
      ] }));
    } else if (args.includes("networks")) {
      process.stdout.write(success("networks", [{ id: chain.network, ...chain }]));
    } else if (args.includes("current")) {
      process.stdout.write(success("current", {
        accountId: "wlt_fixture.0", type: "seed", index: 0, active: true, addresses: { tron: address },
      }, chain));
    } else if (args.includes("typed-data")) {
      if (!args.includes("--password-stdin") || password !== "fixture-password") process.exit(12);
      if (args.includes("migrate")) {
        process.stdout.write(success("migration", { upgraded: true, originalCommandExecuted: false }));
        return;
      }
      process.stdout.write(success("typed-data.sign", {
        address, primaryType: "Message", digest: "0x" + "22".repeat(32), signature: "0x" + "33".repeat(65),
      }, chain));
    } else process.exit(13);
  `);
  vi.stubEnv("AGENT_WALLET_WALLET_CLI_PATH", script);
}

it("uses real wallet-cli subprocess plumbing without forwarding 1Password tokens or putting the password in argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "facilitator-wallet-cli-"));
  installWalletCliFixture(dir);
  writeFileSync(join(dir, "wallets_config.json"), JSON.stringify({
    active_wallet: "fixture",
    wallets: { fixture: { type: "wallet_cli", params: {
      account: "wlt_fixture.0", password: "facilitator:1password",
    } } },
  }));
  vi.stubEnv("OP_CONNECT_TOKEN", "fixture-connect");
  vi.stubEnv("OP_CONNECT_HOST", "http://connect.example");
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "fixture-service-account");
  vi.stubEnv("OP_SESSION_fixture", "fixture-session");
  vi.stubEnv("AGENT_WALLET_PASSWORD", "fixture-legacy-env");
  const vault = "a".repeat(26);
  const item = "b".repeat(26);
  const fetchSecret = vi.fn(async () => Response.json({
    fields: [{ label: "password", value: "fixture-password" }],
  }));
  vi.stubGlobal("fetch", fetchSecret);
  const load = getWalletCliPasswordSource({
    database: {},
    facilitator: { networks: { [network]: {} } },
    onepassword: { mode: "connect", agent_wallet_password: `${vault}/${item}/password` },
  })!;
  const cache = new CachedWalletPassword(load);
  try {
    const wallet = await resolveWallet({ network, dir, dependencies: walletCliDependencies(cache) });
    await expect(wallet.getAddress()).resolves.toBe("TMSgJxtPw29AFEHMXsjGo4kWV7UwbCToHJ");
    expect(fetchSecret).not.toHaveBeenCalled();
    const signer = wallet as typeof wallet & Eip712Capable;
    const typedData = {
      domain: { chainId: 3448148188 },
      types: { Message: [{ name: "value", type: "string" }] },
      primaryType: "Message",
      message: { value: "fixture" },
    };
    await expect(Promise.all([signer.signTypedData(typedData), signer.signTypedData(typedData)]))
      .resolves.toEqual(["33".repeat(65), "33".repeat(65)]);
    expect(fetchSecret).toHaveBeenCalledTimes(1);
    expect(fetchSecret).toHaveBeenCalledWith(
      new URL(`http://connect.example/v1/vaults/${vault}/items/${item}`),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer fixture-connect" }) }),
    );
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rechecks compatibility in the next queued signing slot after a wallet migration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "facilitator-wallet-migration-"));
  installWalletCliFixture(dir);
  const cache = new CachedWalletPassword(async () => "fixture-password");
  const client = walletCliDependencies(cache).walletCli!.clientFactory!({ network, purpose: "signing" });
  const target = parseWalletCliNetwork(network);
  const sign = async (label: string) => {
    const lease = await cache.acquire();
    try {
      return await client.signTypedData(label, lease, { accountId: "wlt_fixture.0" }, target);
    } finally {
      await lease.dispose();
    }
  };
  try {
    await client.ensureCompatible(target);
    const results = await Promise.allSettled(["migrate", "a", "b", "c", "d", "overflow"].map(sign));
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "migration_completed" } });
    expect(results.slice(1, 5).map(result => result.status)).toEqual(Array(4).fill("fulfilled"));
    expect(results[5]).toMatchObject({ status: "rejected", reason: { message: "wallet_cli_busy" } });
    await expect(sign("recovered")).resolves.toMatchObject({ success: true });
    const handshake = ["--version", "--json-schema", "networks"];
    expect(readFileSync(join(dir, "calls"), "utf8").trim().split("\n")).toEqual([
      ...handshake, "typed-data", ...handshake, ...Array(5).fill("typed-data"),
    ]);
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("shares one signing slot across networks and rejects work beyond the bounded queue", async () => {
  const firstDone = Promise.withResolvers<void>();
  const ran: string[] = [];
  const run = vi.spyOn(WalletCliClient.prototype, "run").mockImplementation(async args => {
    ran.push(args[0]);
    if (args[0] === "first") await firstDone.promise;
    throw new Error("fixture ended");
  });
  const factory = walletCliDependencies().walletCli!.clientFactory!;
  const tron = factory({ network, purpose: "signing" });
  const evm = factory({ network: "eip155:84532", purpose: "signing" });
  const contract = { command: "typed-data.sign", dataSchema: z.unknown(), chain: "none" as const };
  const first = tron.run(["first"], contract).catch(error => error);
  const waiting = ["second", "third", "fourth", "fifth"].map(label =>
    evm.run([label], contract).catch(error => error));
  const overflow = evm.run(["overflow"], contract).catch(error => error);
  try {
    await expect(overflow).resolves.toMatchObject({ message: "wallet_cli_busy" });
    expect(ran).toEqual(["first"]);
  } finally {
    firstDone.resolve();
    await Promise.all([first, ...waiting]);
    run.mockRestore();
  }
  expect(ran).toEqual(["first", "second", "third", "fourth", "fifth"]);
});

it("releases a queued call on abort without running the CLI", async () => {
  const firstDone = Promise.withResolvers<void>();
  const run = vi.spyOn(WalletCliClient.prototype, "run").mockImplementation(async args => {
    if (args[0] === "first") await firstDone.promise;
    throw new Error("fixture ended");
  });
  const client = walletCliDependencies().walletCli!.clientFactory!({ network, purpose: "signing" });
  const contract = { command: "typed-data.sign", dataSchema: z.unknown(), chain: "none" as const };
  const first = client.run(["first"], contract).catch(error => error);
  const controller = new AbortController();
  const cancelled = client.run(["cancelled"], { ...contract, signal: controller.signal }).catch(error => error);
  controller.abort();
  try {
    await expect(cancelled).resolves.toMatchObject({ code: "aborted" });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    firstDone.resolve();
    await first;
    run.mockRestore();
  }
});

it("skips expired waiters at handoff even before their timeout callbacks run", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const firstDone = Promise.withResolvers<void>();
  const run = vi.spyOn(WalletCliClient.prototype, "run").mockImplementation(async args => {
    if (args[0] === "first") await firstDone.promise;
    throw new Error("fixture ended");
  });
  const client = walletCliDependencies().walletCli!.clientFactory!({ network, purpose: "signing" });
  const contract = { command: "typed-data.sign", dataSchema: z.unknown(), chain: "none" as const };
  const call = (name: string) => client.run([name], contract).catch(error => error);
  try {
    const first = call("first");
    const expired = call("expired");
    clock.mockReturnValue(10_000);
    const valid = call("valid");
    clock.mockReturnValue(30_000);
    firstDone.resolve();
    const results = await Promise.all([first, expired, valid]);
    expect(results[1]).toMatchObject({ message: "wallet_cli_busy" });
    expect(run.mock.calls.map(([args]) => args[0])).toEqual(["first", "valid"]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    clock.mockRestore();
    run.mockRestore();
  }
});

it("times out waiting work without starting another process", async () => {
  vi.useFakeTimers();
  const firstDone = Promise.withResolvers<void>();
  const run = vi.spyOn(WalletCliClient.prototype, "run").mockImplementation(async () => {
    await firstDone.promise;
    throw new Error("fixture ended");
  });
  const client = walletCliDependencies().walletCli!.clientFactory!({ network, purpose: "signing" });
  const contract = { command: "typed-data.sign", dataSchema: z.unknown(), chain: "none" as const };
  const first = client.run(["first"], contract).catch(error => error);
  const waiting = client.run(["waiting"], contract).catch(error => error);
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(waiting).resolves.toMatchObject({ message: "wallet_cli_busy" });
    expect(run).toHaveBeenCalledExactlyOnceWith(["first"], contract);
  } finally {
    firstDone.resolve();
    await first;
    run.mockRestore();
  }
});
