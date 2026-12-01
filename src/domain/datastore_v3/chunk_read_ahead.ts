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

export const READ_AHEAD_CONCURRENCY = 16;
export const READ_AHEAD_BYTES = 64 * 1024 * 1024;

export interface ReadAheadPart {
  readonly sha256: string;
  readonly size: number;
}

export interface ReadAheadReport {
  requested: number;
  fetched: number;
  retries: number;
  failed: number;
  missing: number;
}

export type ReadAheadGet = (
  namespace: string,
  sha256: string,
  signal: AbortSignal,
) => Promise<Uint8Array | null>;

function keyOf(namespace: string, sha256: string): string {
  return `${namespace}\0${sha256}`;
}

/**
 * gets chunks ahead of their reads for a storage that cannot prefetch itself,
 * held in memory until taken or released; null holds a chunk the storage lacks
 */
export class ChunkReadAhead {
  readonly #get: ReadAheadGet;
  readonly #concurrency: number;
  readonly #budget: number;
  readonly #held = new Map<string, Uint8Array | null>();
  #heldBytes = 0;
  #inFlightBytes = 0;
  #inFlight = 0;
  // a release drops what gets still running bring back
  #generation = 0;

  constructor(
    get: ReadAheadGet,
    options: { concurrency?: number; budgetBytes?: number } = {},
  ) {
    this.#get = get;
    this.#concurrency = options.concurrency ?? READ_AHEAD_CONCURRENCY;
    this.#budget = options.budgetBytes ?? READ_AHEAD_BYTES;
    if (!Number.isSafeInteger(this.#concurrency) || this.#concurrency < 1) {
      throw new Error("A read-ahead needs a positive whole concurrency");
    }
    if (!Number.isSafeInteger(this.#budget) || this.#budget < 1) {
      throw new Error("A read-ahead needs a positive whole byte budget");
    }
  }

  get heldBytes(): number {
    return this.#heldBytes;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  /**
   * gets parts not yet held until the budget, counting gets in flight, would
   * be passed; the rest are read on demand. Best effort: a failed get is only
   * counted, and the read that needs the chunk reports it
   */
  async fill(
    namespace: string,
    parts: readonly ReadAheadPart[],
    signal: AbortSignal,
  ): Promise<ReadAheadReport> {
    const seen = new Set<string>();
    const queue = parts.filter((part) => {
      const key = keyOf(namespace, part.sha256);
      if (seen.has(key) || this.#held.has(key)) return false;
      seen.add(key);
      return true;
    });
    const report: ReadAheadReport = {
      requested: queue.length,
      fetched: 0,
      retries: 0,
      failed: 0,
      missing: 0,
    };
    const generation = this.#generation;
    let next = 0;
    // a failed get stops the fill, as a native prefetch stops, so a hung or
    // refusing storage costs one round of gets, not one per chunk
    let failed = false;
    const worker = async () => {
      while (next < queue.length) {
        if (failed || signal.aborted || generation !== this.#generation) {
          return;
        }
        const part = queue[next];
        if (this.#heldBytes + this.#inFlightBytes + part.size > this.#budget) {
          return;
        }
        next++;
        this.#inFlightBytes += part.size;
        this.#inFlight++;
        try {
          const bytes = await this.#get(namespace, part.sha256, signal);
          if (generation !== this.#generation) continue;
          const key = keyOf(namespace, part.sha256);
          if (bytes === null) {
            this.#held.set(key, null);
            report.missing++;
          } else if (bytes.length !== part.size) {
            // the read refuses it anyway, and a wrong size never counts
            // against the budget it was admitted under
            report.failed++;
          } else {
            this.#held.set(key, bytes);
            this.#heldBytes += bytes.length;
            report.fetched++;
          }
        } catch {
          report.failed++;
          failed = true;
        } finally {
          this.#inFlightBytes -= part.size;
          this.#inFlight--;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(this.#concurrency, queue.length) },
        () => worker(),
      ),
    );
    return report;
  }

  /** the held bytes, null for a chunk found missing, undefined when not held */
  take(namespace: string, sha256: string): Uint8Array | null | undefined {
    const key = keyOf(namespace, sha256);
    if (!this.#held.has(key)) return undefined;
    const bytes = this.#held.get(key)!;
    this.#held.delete(key);
    if (bytes !== null) this.#heldBytes -= bytes.length;
    return bytes;
  }

  release(): void {
    this.#held.clear();
    this.#heldBytes = 0;
    this.#generation++;
  }
}
