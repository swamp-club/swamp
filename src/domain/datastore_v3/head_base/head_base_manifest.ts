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

export const HEAD_BASE_FORMAT = 1;

/**
 * names no partition: a caller's heads come only from the partition entries
 * its filtered body carries, so the manifest discloses nothing it may not read
 */
export interface HeadBaseManifest {
  readonly format: typeof HEAD_BASE_FORMAT;
  readonly namespace: string;
  readonly logId: string;
  /** the cursor the base is folded through, which the feed reads on from */
  readonly head: number;
  /** the fold generation the whole body was read from */
  readonly generation: string;
}

/** counts over the uncompressed lines before it, as this caller received them */
export interface HeadBaseTrailer {
  readonly rows: number;
  readonly bytes: number;
  readonly sha256: string;
}

export type HeadBaseLine =
  | { readonly kind: "manifest"; readonly manifest: HeadBaseManifest }
  | { readonly kind: "entry"; readonly entry: unknown }
  | { readonly kind: "trailer"; readonly trailer: HeadBaseTrailer };

export class HeadBaseRefusedError extends Error {
  constructor(detail: string) {
    super(`Serve's head base is refused: ${detail}`);
    this.name = "HeadBaseRefusedError";
  }
}

const GENERATION = /^[0-9a-z-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const LOG_ID = /^[\x21-\x7e]{1,256}$/;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0;
}

function fields(
  value: unknown,
  what: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HeadBaseRefusedError(`its ${what} is not an object`);
  }
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).find((key) => !allowed.includes(key));
  if (extra !== undefined) {
    throw new HeadBaseRefusedError(`its ${what} has an unknown field`);
  }
  return record;
}

export function parseHeadBaseManifest(value: unknown): HeadBaseManifest {
  const record = fields(value, "manifest", [
    "format",
    "namespace",
    "logId",
    "head",
    "generation",
  ]);
  if (record.format !== HEAD_BASE_FORMAT) {
    throw new HeadBaseRefusedError("its format is not one this swamp reads");
  }
  if (typeof record.namespace !== "string") {
    throw new HeadBaseRefusedError("its namespace is not a string");
  }
  if (typeof record.logId !== "string" || !LOG_ID.test(record.logId)) {
    throw new HeadBaseRefusedError("its log id is malformed");
  }
  if (!isCount(record.head) || record.head < 1) {
    throw new HeadBaseRefusedError("its head is not a positive cursor");
  }
  if (
    typeof record.generation !== "string" ||
    !GENERATION.test(record.generation)
  ) {
    throw new HeadBaseRefusedError("its generation is malformed");
  }
  return {
    format: HEAD_BASE_FORMAT,
    namespace: record.namespace,
    logId: record.logId,
    head: record.head,
    generation: record.generation,
  };
}

export function parseHeadBaseTrailer(value: unknown): HeadBaseTrailer {
  const record = fields(value, "trailer", ["rows", "bytes", "sha256"]);
  if (!isCount(record.rows) || !isCount(record.bytes)) {
    throw new HeadBaseRefusedError("its trailer counts are malformed");
  }
  if (typeof record.sha256 !== "string" || !SHA256.test(record.sha256)) {
    throw new HeadBaseRefusedError("its trailer hash is malformed");
  }
  return { rows: record.rows, bytes: record.bytes, sha256: record.sha256 };
}

/** one parsed NDJSON line; an entry is checked by the base-entry parser */
export function parseHeadBaseLine(value: unknown): HeadBaseLine {
  const record = fields(value, "line", ["manifest", "entry", "trailer"]);
  const keys = Object.keys(record);
  if (keys.length !== 1) {
    throw new HeadBaseRefusedError("a line names more or less than one part");
  }
  if ("manifest" in record) {
    return {
      kind: "manifest",
      manifest: parseHeadBaseManifest(record.manifest),
    };
  }
  if ("trailer" in record) {
    return { kind: "trailer", trailer: parseHeadBaseTrailer(record.trailer) };
  }
  return { kind: "entry", entry: record.entry };
}

/**
 * The order a body must keep: one manifest first, then entries, then one
 * trailer last, whose counts must equal what came before it.
 */
export class HeadBaseLineOrder {
  #manifest: HeadBaseManifest | undefined;
  #trailer: HeadBaseTrailer | undefined;
  #rows = 0;

  accept(line: HeadBaseLine): void {
    if (this.#trailer !== undefined) {
      throw new HeadBaseRefusedError("a line follows its trailer");
    }
    switch (line.kind) {
      case "manifest":
        if (this.#manifest !== undefined) {
          throw new HeadBaseRefusedError("it names two manifests");
        }
        this.#manifest = line.manifest;
        return;
      case "entry":
        if (this.#manifest === undefined) {
          throw new HeadBaseRefusedError("an entry comes before its manifest");
        }
        this.#rows++;
        return;
      case "trailer":
        if (this.#manifest === undefined) {
          throw new HeadBaseRefusedError("its trailer comes first");
        }
        this.#trailer = line.trailer;
        return;
    }
  }

  /** the manifest, once a trailer agreeing with the rows and bytes has come */
  finish(bytes: number, sha256: string): HeadBaseManifest {
    if (this.#manifest === undefined || this.#trailer === undefined) {
      throw new HeadBaseRefusedError("it was cut short");
    }
    if (this.#trailer.rows !== this.#rows) {
      throw new HeadBaseRefusedError("its row count does not match");
    }
    if (this.#trailer.bytes !== bytes || this.#trailer.sha256 !== sha256) {
      throw new HeadBaseRefusedError("its bytes do not match its trailer");
    }
    return this.#manifest;
  }
}
