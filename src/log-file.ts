import { mkdirSync } from "node:fs";
import { open, rename, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export const LOG_QUEUE_BYTES = 1024 * 1024;

export interface LogFileOptions {
  maxFileBytes?: number;
  maxArchives?: number;
}

type DropReason = "capacity" | "io_error";

export class RollingLogFile {
  private readonly maxFileBytes: number;
  private readonly maxArchives: number;
  private readonly queue: Buffer[] = [];
  private queuedBytes = 0;
  private file: FileHandle | undefined;
  private fileBytes = 0;
  private task: Promise<void> | undefined;
  private retryAt = 0;

  constructor(
    private readonly path: string,
    { maxFileBytes = 50 * 1024 * 1024, maxArchives = 5 }: LogFileOptions,
    private readonly onDrop: (reason: DropReason, count: number) => void,
  ) {
    this.maxFileBytes = maxFileBytes;
    this.maxArchives = maxArchives;
    mkdirSync(dirname(path), { recursive: true });
  }

  append(line: string, bytes: number): void {
    if (Date.now() < this.retryAt) {
      this.onDrop("io_error", 1);
      return;
    }
    if (this.queuedBytes + bytes > LOG_QUEUE_BYTES || bytes > this.maxFileBytes) {
      this.onDrop("capacity", 1);
      return;
    }
    this.queue.push(Buffer.from(line));
    this.queuedBytes += bytes;
    this.start();
  }

  private start(): void {
    this.task ??= this.flush().finally(() => {
      this.task = undefined;
      // A caller may append after flush resolves but before this callback runs.
      if (this.queue.length) this.start();
    });
  }

  async close(): Promise<void> {
    while (this.task) await this.task;
    await this.closeFile();
  }

  private async openFile(): Promise<FileHandle> {
    const file = await open(this.path, "a");
    this.file = file;
    this.fileBytes = (await file.stat()).size;
    return file;
  }

  private async closeFile(): Promise<void> {
    const file = this.file;
    this.file = undefined;
    await file?.close();
  }

  private async rotate(): Promise<FileHandle> {
    await this.closeFile();
    for (let archive = this.maxArchives; archive >= 1; archive--) {
      const from = archive === 1 ? this.path : `${this.path}.${archive - 1}`;
      try {
        await rename(from, `${this.path}.${archive}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return this.openFile();
  }

  private async flush(): Promise<void> {
    let writing: Buffer | undefined;
    try {
      while ((writing = this.queue.shift())) {
        let file = this.file ?? await this.openFile();
        if (this.fileBytes + writing.length > this.maxFileBytes) file = await this.rotate();
        await file.writeFile(writing);
        this.fileBytes += writing.length;
        this.queuedBytes -= writing.length;
      }
    } catch {
      const dropped = this.queue.length + (writing ? 1 : 0);
      this.queue.length = 0;
      this.queuedBytes = 0;
      this.retryAt = Date.now() + 5000;
      this.onDrop("io_error", dropped);
      await this.closeFile().catch(() => {});
    }
  }
}
