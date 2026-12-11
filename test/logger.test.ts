import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as logging from "../src/logger.js";
import { registry } from "../src/metrics-registry.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "facilitator-logs-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  try { await logging.closeLogFile(); }
  finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

async function messages(file: string) {
  const text = await readFile(join(dir, file), "utf8");
  return text.trimEnd().split("\n").map(line => JSON.parse(line).msg);
}

describe("file logging", () => {
  it("rotates the existing file on restart and keeps only the most recent archives", async () => {
    const file = join(dir, "app.log");
    await writeFile(file, JSON.stringify({ msg: "old", filler: "x".repeat(150) }) + "\n");
    logging.setLogFile(file, { maxFileBytes: 128, maxArchives: 2 });
    for (const marker of ["first", "second", "third"]) {
      logging.logger.info(marker, { filler: "x".repeat(45) });
    }
    await logging.closeLogFile();

    await vi.waitFor(async () => {
      expect((await readdir(dir)).sort()).toEqual(["app.log", "app.log.1", "app.log.2"]);
    });
    expect(await messages("app.log")).toEqual(["third"]);
    expect(await messages("app.log.1")).toEqual(["second"]);
    expect(await messages("app.log.2")).toEqual(["first"]);
  });

  it("caps the file queue and accepts new logs once the queued writes drain", async () => {
    const file = join(dir, "app.log");
    logging.setLogFile(file);
    for (let i = 0; i < 2000; i++) {
      logging.logger.info("burst", { filler: "x".repeat(2048) });
    }
    await vi.waitFor(async () => {
      const found = await readFile(file, "utf8");
      expect(found.length).toBeGreaterThan(1024 * 1024 - 4096);
      expect(found.length).toBeLessThanOrEqual(1024 * 1024);
    });
    logging.logger.info("after drain");
    await logging.closeLogFile();

    expect(await messages("app.log")).toContain("after drain");
  });

  it("skips console writes while their output queue is over the limit", () => {
    const queued = vi.spyOn(process.stdout, "writableLength", "get").mockReturnValue(1024 * 1024);
    logging.logger.info("over capacity");
    queued.mockReturnValue(0);
    logging.logger.info("drained");
    expect(console.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"msg":"drained"'));
  });

  it("counts file I/O failures while continuing to log to the console", async () => {
    const file = join(dir, "app.log");
    await mkdir(file);
    logging.setLogFile(file);
    logging.logger.info("file unavailable");
    await logging.closeLogFile();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"msg":"file unavailable"'));
    expect(await registry.getSingleMetric("logging_dropped_lines_total")?.get()).toMatchObject({
      values: expect.arrayContaining([{ labels: { sink: "file", reason: "io_error" }, value: 1 }]),
    });
  });
});
