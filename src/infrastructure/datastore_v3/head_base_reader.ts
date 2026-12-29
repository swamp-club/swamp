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

import { createHash } from "node:crypto";
import {
  HeadBaseLineOrder,
  type HeadBaseManifest,
  HeadBaseRefusedError,
  parseHeadBaseLine,
} from "../../domain/datastore_v3/head_base/head_base_manifest.ts";
import {
  type ObservedBaseEntry,
  observedBaseEntryFromJSON,
} from "../../domain/datastore_v3/observed_base.ts";
import type { ObservedBaseStaging } from "./sqlite_commit_store.ts";

export interface HeadBaseCaps {
  /** decompressed bytes allowed per compressed byte */
  readonly expansion: number;
  readonly maxBytes: number;
  readonly maxRows: number;
  readonly maxLineBytes: number;
}

export const HEAD_BASE_CAPS: HeadBaseCaps = {
  expansion: 64,
  maxBytes: 4 * 1024 ** 3,
  maxRows: 20_000_000,
  maxLineBytes: 16 * 1024 ** 2,
};

/** the slack a tiny compressed body gets before the ratio applies */
const EXPANSION_FLOOR = 1024 ** 2;
const STAGE_BATCH = 10_000;
/** a staged batch is also bounded by bytes, as one paged base reply is */
const STAGE_BATCH_BYTES = 8 * 1024 ** 2;

/** where a head-base read spent its time, filled as it goes so a refused read reports too */
export interface HeadBaseReadStats {
  firstByteMs?: number;
  compressedBytes: number;
  expandedBytes: number;
  rows: number;
  stageMs: number;
  /** blocked on the next chunk: the transfer and its gunzip */
  waitMs: number;
  /** splitting, hashing and checking lines, staging excluded */
  parseMs: number;
  totalMs?: number;
}

export function newHeadBaseReadStats(): HeadBaseReadStats {
  return {
    compressedBytes: 0,
    expandedBytes: 0,
    rows: 0,
    stageMs: 0,
    waitMs: 0,
    parseMs: 0,
  };
}

export function headBaseReadAttributes(
  headersMs: number,
  stats: HeadBaseReadStats,
): Record<string, number> {
  const attributes: Record<string, number> = {
    "swamp.datastore.v3.head_base.headers_ms": headersMs,
    "swamp.datastore.v3.head_base.compressed_bytes": stats.compressedBytes,
    "swamp.datastore.v3.head_base.expanded_bytes": stats.expandedBytes,
    "swamp.datastore.v3.head_base.rows": stats.rows,
    "swamp.datastore.v3.head_base.stage_ms": stats.stageMs,
    "swamp.datastore.v3.head_base.wait_ms": stats.waitMs,
    "swamp.datastore.v3.head_base.parse_ms": stats.parseMs,
  };
  if (stats.firstByteMs !== undefined) {
    attributes["swamp.datastore.v3.head_base.first_byte_ms"] =
      stats.firstByteMs;
  }
  if (stats.totalMs !== undefined) {
    attributes["swamp.datastore.v3.head_base.read_ms"] = stats.totalMs;
  }
  return attributes;
}

/**
 * Stages a gzipped head base into `staging` through the paged base's entry
 * parser. Decompressed here, not by fetch, so every byte is counted against
 * the caps before it is parsed; nothing is staged past a refused line.
 */
export async function stageHeadBase(
  body: ReadableStream<Uint8Array>,
  namespace: string,
  staging: ObservedBaseStaging,
  signal: AbortSignal,
  caps: HeadBaseCaps = HEAD_BASE_CAPS,
  stats: HeadBaseReadStats = newHeadBaseReadStats(),
): Promise<HeadBaseManifest> {
  const started = performance.now();
  let compressed = 0;
  let expanded = 0;
  const counted = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        stats.firstByteMs ??= Math.round(performance.now() - started);
        compressed += chunk.length;
        stats.compressedBytes = compressed;
        controller.enqueue(chunk);
      },
    }),
  );
  const reader = counted
    .pipeThrough(
      new DecompressionStream("gzip") as unknown as TransformStream<
        Uint8Array,
        Uint8Array
      >,
    )
    .getReader();
  const order = new HeadBaseLineOrder();
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let hashed = 0;
  let rows = 0;
  let batch: ObservedBaseEntry[] = [];
  let batchBytes = 0;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let sawTrailer = false;
  const flush = () => {
    if (batch.length === 0) return;
    const adding = performance.now();
    staging.add(batch);
    stats.stageMs += performance.now() - adding;
    batch = [];
    batchBytes = 0;
  };
  const takeLine = (bytes: Uint8Array) => {
    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(bytes));
    } catch {
      throw new HeadBaseRefusedError("a line is not JSON");
    }
    const line = parseHeadBaseLine(value);
    order.accept(line);
    if (line.kind === "trailer") {
      sawTrailer = true;
      return;
    }
    hash.update(bytes);
    hash.update("\n");
    hashed += bytes.length + 1;
    if (line.kind === "manifest") {
      if (line.manifest.namespace !== namespace) {
        throw new HeadBaseRefusedError("it is of another namespace");
      }
      return;
    }
    stats.rows = rows + 1;
    if (++rows > caps.maxRows) {
      throw new HeadBaseRefusedError("it holds too many rows");
    }
    try {
      batch.push(observedBaseEntryFromJSON(line.entry, namespace));
    } catch (error) {
      throw new HeadBaseRefusedError(
        `an entry is refused: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    batchBytes += bytes.length;
    if (batch.length >= STAGE_BATCH || batchBytes >= STAGE_BATCH_BYTES) flush();
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const waiting = performance.now();
      const { value, done } = await reader.read();
      const parsing = performance.now();
      stats.waitMs += parsing - waiting;
      if (done) break;
      const stagedBefore = stats.stageMs;
      expanded += value.length;
      stats.expandedBytes = expanded;
      if (
        expanded > caps.maxBytes ||
        expanded > EXPANSION_FLOOR + caps.expansion * compressed
      ) {
        throw new HeadBaseRefusedError("it expands past its caps");
      }
      let start = 0;
      for (let at = value.indexOf(10); at >= 0; at = value.indexOf(10, start)) {
        const piece = value.subarray(start, at);
        let line: Uint8Array;
        if (pending.length === 0) {
          line = piece;
        } else {
          line = new Uint8Array(pendingBytes + piece.length);
          let offset = 0;
          for (const part of pending) {
            line.set(part, offset);
            offset += part.length;
          }
          line.set(piece, offset);
          pending = [];
          pendingBytes = 0;
        }
        if (line.length > caps.maxLineBytes) {
          throw new HeadBaseRefusedError("a line is too long");
        }
        takeLine(line);
        start = at + 1;
      }
      if (start < value.length) {
        const rest = value.slice(start);
        pendingBytes += rest.length;
        if (pendingBytes > caps.maxLineBytes) {
          throw new HeadBaseRefusedError("a line is too long");
        }
        pending.push(rest);
      }
      stats.parseMs += performance.now() - parsing -
        (stats.stageMs - stagedBefore);
    }
    if (pendingBytes > 0 || !sawTrailer) {
      throw new HeadBaseRefusedError("it was cut short");
    }
    flush();
    return order.finish(hashed, hash.digest("hex"));
  } finally {
    stats.stageMs = Math.round(stats.stageMs);
    stats.waitMs = Math.round(stats.waitMs);
    stats.parseMs = Math.round(stats.parseMs);
    stats.totalMs = Math.round(performance.now() - started);
    await reader.cancel().catch(() => {});
  }
}
