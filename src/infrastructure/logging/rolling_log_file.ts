// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import { dirname } from "@std/path";

export const LOG_ROLL_BYTES = 10 * 1024 * 1024;

/** keeps one previous log beside the current one, so the file cannot grow without bound */
export async function rollLog(
  path: string,
  capBytes: number = LOG_ROLL_BYTES,
): Promise<void> {
  try {
    const { size } = await Deno.stat(path);
    if (size > capBytes) await Deno.rename(path, `${path}.1`);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

export interface OpenLog {
  readonly file: Deno.FsFile;
  readonly size: number;
}

export interface LogFileOptions {
  readonly capBytes?: number;
  /** applies when the file is created */
  readonly mode?: number;
}

export async function openLog(
  path: string,
  options: LogFileOptions = {},
): Promise<OpenLog> {
  // a log someone holds open without delete sharing cannot be renamed; it is
  // rolled on a later pass rather than refusing to open
  await rollLog(path, options.capBytes).catch(() => {});
  const file = await Deno.open(path, appendOptions(options));
  return { file, size: (await file.stat()).size };
}

/** never leaves the log on a closed handle: a roll that fails keeps writing where it was */
export async function rollOpenLog(
  current: OpenLog,
  path: string,
  options: LogFileOptions = {},
): Promise<OpenLog> {
  try {
    await Deno.rename(path, `${path}.1`);
  } catch (error) {
    // NotFound: an earlier roll renamed the log but could not reopen it
    if (!(error instanceof Deno.errors.NotFound)) {
      return { file: current.file, size: 0 };
    }
  }
  try {
    const file = await Deno.open(path, appendOptions(options));
    current.file.close();
    return { file, size: 0 };
  } catch {
    return current;
  }
}

function appendOptions(options: LogFileOptions): Deno.OpenOptions {
  return {
    create: true,
    append: true,
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
  };
}

export const DEFAULT_MAX_PENDING_LOG_BYTES = 1024 * 1024;
/** after a failed open, lines are dropped this long before the next try */
export const DEFAULT_OPEN_RETRY_MS = 5_000;

export interface RollingLogFileOptions extends LogFileOptions {
  /** the mode of any folder made to hold the file */
  readonly dirMode?: number;
  /** past this many bytes waiting to be written, lines are dropped */
  readonly maxPendingBytes?: number;
  readonly openRetryMs?: number;
  readonly now?: () => number;
  /** awaited before each open, such as for a removal of the same path to finish */
  readonly beforeOpen?: () => Promise<void>;
  /** the line written once the queue drains after drops, without its newline */
  readonly droppedLine: (count: number) => string;
  /** called for the first failure, and again for the first after the file next opens */
  readonly onError: (error: unknown) => void;
}

class LogOpenDeferred extends Error {}

/** appends lines in order, opening on the first and rolling at the cap */
export class RollingLogFile {
  private readonly encoder = new TextEncoder();
  private readonly capBytes: number;
  private readonly maxPendingBytes: number;
  private readonly openRetryMs: number;
  private readonly now: () => number;
  private log: OpenLog | null = null;
  private chain: Promise<void> = Promise.resolve();
  private pendingBytes = 0;
  private dropped = 0;
  private openFailedAt: number | null = null;
  private failed = false;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly options: RollingLogFileOptions,
  ) {
    this.capBytes = options.capBytes ?? LOG_ROLL_BYTES;
    this.maxPendingBytes = options.maxPendingBytes ??
      DEFAULT_MAX_PENDING_LOG_BYTES;
    this.openRetryMs = options.openRetryMs ?? DEFAULT_OPEN_RETRY_MS;
    this.now = options.now ?? (() => performance.now());
  }

  append(line: string): void {
    if (this.closed) return;
    if (this.waitingToRetryOpen()) {
      // counted, so the note written once the file opens says these went too
      this.dropped++;
      return;
    }
    const bytes = this.encoder.encode(`${line}\n`);
    if (this.pendingBytes + bytes.length > this.maxPendingBytes) {
      this.dropped++;
      // with nothing queued, no finished write would report the drop
      if (this.pendingBytes === 0) this.enqueue(() => this.reportDropped());
      return;
    }
    this.pendingBytes += bytes.length;
    this.enqueue(async () => {
      try {
        await this.write(bytes);
      } catch (error) {
        this.dropped++;
        throw error;
      } finally {
        this.pendingBytes -= bytes.length;
      }
      await this.reportDropped();
    });
  }

  /** waits for the lines queued so far */
  flush(): Promise<void> {
    return this.chain;
  }

  /** waits for every queued line; later appends are ignored */
  async close(): Promise<void> {
    this.closed = true;
    await this.chain;
    const log = this.log;
    this.log = null;
    try {
      log?.file.close();
    } catch {
      // already closed
    }
  }

  private enqueue(step: () => Promise<void>): void {
    this.chain = this.chain.then(step).catch((error) => this.reportOnce(error));
  }

  private waitingToRetryOpen(): boolean {
    return this.log === null && this.openFailedAt !== null &&
      this.now() - this.openFailedAt < this.openRetryMs;
  }

  private async reportDropped(): Promise<void> {
    if (this.dropped === 0 || this.pendingBytes !== 0) return;
    const count = this.dropped;
    this.dropped = 0;
    try {
      await this.write(
        this.encoder.encode(`${this.options.droppedLine(count)}\n`),
      );
    } catch (error) {
      this.dropped += count;
      throw error;
    }
  }

  private async write(bytes: Uint8Array): Promise<void> {
    if (this.log === null) {
      // thrown, so the caller counts the line it was given as dropped
      if (this.waitingToRetryOpen()) throw new LogOpenDeferred();
      try {
        await this.options.beforeOpen?.();
        await Deno.mkdir(dirname(this.path), {
          recursive: true,
          ...(this.options.dirMode !== undefined
            ? { mode: this.options.dirMode }
            : {}),
        });
        this.log = await openLog(this.path, this.options);
        this.openFailedAt = null;
        this.failed = false;
      } catch (error) {
        this.openFailedAt = this.now();
        throw error;
      }
    }
    let offset = 0;
    while (offset < bytes.length) {
      offset += await this.log.file.write(bytes.subarray(offset));
    }
    this.log = { file: this.log.file, size: this.log.size + bytes.length };
    if (this.log.size > this.capBytes) {
      this.log = await rollOpenLog(this.log, this.path, this.options);
    }
  }

  private reportOnce(error: unknown): void {
    if (this.failed || error instanceof LogOpenDeferred) return;
    this.failed = true;
    this.options.onError(error);
  }
}
