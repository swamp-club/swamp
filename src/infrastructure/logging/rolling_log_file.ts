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
  private queued: Uint8Array[] = [];
  private draining = false;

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
      // with nothing queued, no drain would follow to report the drop
      if (this.pendingBytes === 0) this.scheduleDrain();
      return;
    }
    this.pendingBytes += bytes.length;
    this.queued.push(bytes);
    this.scheduleDrain();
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

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    this.chain = this.chain.then(() => this.drain());
  }

  /** one write for everything queued, so a burst costs a write per read, not per line */
  private async drain(): Promise<void> {
    try {
      do {
        while (this.queued.length > 0) {
          const batch = this.queued;
          this.queued = [];
          try {
            await this.writeLines(batch);
          } catch (error) {
            this.reportOnce(error);
          }
        }
        try {
          await this.reportDropped();
        } catch (error) {
          this.reportOnce(error);
        }
      } while (this.queued.length > 0);
    } finally {
      this.draining = false;
    }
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
      const note = this.encoder.encode(
        `${this.options.droppedLine(count)}\n`,
      );
      await this.writeChunk([note], note.length);
    } catch (error) {
      this.dropped += count;
      throw error;
    }
  }

  /** writes the lines in as few writes as the cap allows; a failure counts the unwritten ones dropped */
  private async writeLines(lines: Uint8Array[]): Promise<void> {
    let written = 0;
    try {
      const log = await this.opened();
      let size = log.size;
      while (written < lines.length) {
        let end = written;
        let length = 0;
        // the line that crosses the cap ends the chunk, so rolls fall where they did line by line
        while (end < lines.length) {
          length += lines[end].length;
          end++;
          if (size + length > this.capBytes) break;
        }
        await this.writeChunk(lines.slice(written, end), length);
        for (let i = written; i < end; i++) {
          this.pendingBytes -= lines[i].length;
        }
        written = end;
        size = this.log?.size ?? 0;
      }
    } catch (error) {
      for (let i = written; i < lines.length; i++) {
        this.pendingBytes -= lines[i].length;
      }
      this.dropped += lines.length - written;
      throw error;
    }
  }

  private async opened(): Promise<OpenLog> {
    if (this.log !== null) return this.log;
    // thrown, so the caller counts the lines it was given as dropped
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
      return this.log;
    } catch (error) {
      this.openFailedAt = this.now();
      throw error;
    }
  }

  private async writeChunk(lines: Uint8Array[], length: number): Promise<void> {
    const log = await this.opened();
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const line of lines) {
      bytes.set(line, at);
      at += line.length;
    }
    let offset = 0;
    while (offset < bytes.length) {
      offset += await log.file.write(bytes.subarray(offset));
    }
    this.log = { file: log.file, size: log.size + bytes.length };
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
