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

import { dirname, isAbsolute, join, relative, SEPARATOR } from "@std/path";
import type { WritableDatastoreControlPlaneStore } from "../../../domain/datastore/control_plane_store.ts";
import type { DatastoreStorage } from "../../../domain/datastore/datastore_storage.ts";
import {
  FENCE_DIGITS,
  replicaPathFenceProblem,
  type ReplicaPathStore,
} from "../../../domain/datastore/replica_path_store.ts";

/** chunk GC never visits it: the replica's bytes are referenced by records, not commits */
export const REPLICA_NAMESPACE = "_replica";

const RECORD_PREFIX = "replica/lineages/";
export const REPLICA_IDENTITY_KEY = "replica/identity";

/** the bridge's own ceiling, under the storage's, so one file never needs more than a few puts */
const MAX_BRIDGE_CHUNK_BYTES = 16 * 1024 * 1024;

interface FileRecord {
  readonly v: 1;
  readonly size: number;
  readonly sha256: string;
  readonly chunks: readonly string[];
}

export interface ReplicaBridgeStores {
  readonly storage: DatastoreStorage;
  readonly controlPlane: WritableDatastoreControlPlaneStore;
}

export class ReplicaBridgeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReplicaBridgeError";
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** the largest control-plane value the contract lets swamp write */
const MAX_RECORD_BYTES = 64 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>,
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function padFence(fence: number): string {
  return String(fence).padStart(FENCE_DIGITS, "0");
}

/** relative paths use "/" in records whatever the platform */
function toKeyPath(path: string): string {
  return path.split(SEPARATOR).join("/");
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (current: string) => {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(current));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory) await visit(path);
      else if (entry.isFile && !entry.name.endsWith(".tmp")) out.push(path);
    }
  };
  await visit(dir);
  return out.sort();
}

/** `ltx/<level>/<min>-<max>.ltx`: the level and the highest TXID it holds */
function ltxPosition(
  relPath: string,
): { level: number; maxTxid: bigint } | undefined {
  const match = /^ltx\/(\d+)\/[0-9a-f]+-([0-9a-f]+)\.ltx$/.exec(relPath);
  if (match === null) return undefined;
  return { level: Number(match[1]), maxTxid: BigInt(`0x${match[2]}`) };
}

const SNAPSHOT_LEVEL = 9;

function ltxRange(relPath: string): [bigint, bigint] | undefined {
  const match = /^ltx\/\d+\/([0-9a-f]+)-([0-9a-f]+)\.ltx$/.exec(relPath);
  if (match === null) return undefined;
  return [BigInt(`0x${match[1]}`), BigInt(`0x${match[2]}`)];
}

/** true when every TXID a local file holds is in some shipped file */
function shippedCoversLocal(
  shipped: Iterable<string>,
  local: Iterable<string>,
): boolean {
  const merged: [bigint, bigint][] = [];
  const ranges = [...shipped].map(ltxRange).filter((r) => r !== undefined)
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  for (const [min, max] of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && min <= last[1] + 1n) {
      if (max > last[1]) last[1] = max;
    } else {
      merged.push([min, max]);
    }
  }
  for (const rel of local) {
    const range = ltxRange(rel);
    if (range === undefined) continue;
    if (!merged.some(([min, max]) => min <= range[0] && range[1] <= max)) {
      return false;
    }
  }
  return true;
}

/**
 * ships a local Litestream file replica through an extension's storage and
 * control plane, and brings it back before anything reads the replica; a file
 * counts as shipped once its record is written, after every chunk it names
 */
export class ReplicaBridge {
  readonly #shipped = new Map<number, Map<string, string>>();
  /**
   * size and mtime of each file as shipped: Litestream never rewrites an LTX
   * file, so a match is skipped without reading or hashing it
   */
  readonly #stamps = new Map<number, Map<string, string>>();

  #stampsPath(fence: number): string {
    return join(this.localRoot, `shipped-${padFence(fence)}.json`);
  }

  async #stampsOf(fence: number): Promise<Map<string, string>> {
    let stamps = this.#stamps.get(fence);
    if (stamps !== undefined) return stamps;
    stamps = new Map();
    try {
      const saved = JSON.parse(
        await Deno.readTextFile(this.#stampsPath(fence)),
      ) as Record<string, unknown>;
      for (const [rel, stamp] of Object.entries(saved)) {
        if (typeof stamp === "string") stamps.set(rel, stamp);
      }
    } catch {
      // none saved: every file is read once
    }
    this.#stamps.set(fence, stamps);
    return stamps;
  }
  /** shipping and removal never overlap: a removal must not delete a chunk a ship just put */
  #serial: Promise<unknown> = Promise.resolve();

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#serial.then(fn, fn);
    this.#serial = run.catch(() => {});
    return run;
  }

  constructor(
    private readonly stores: ReplicaBridgeStores,
    /** the local file replica's path: Litestream writes `_litestream/<fence>/` under it */
    readonly localRoot: string,
  ) {}

  #fenceDir(fence: number): string {
    return join(this.localRoot, "_litestream", padFence(fence));
  }

  #chunkBytes(): number {
    const declared = this.stores.storage.capabilities().maxChunkBytes;
    return Math.max(1, Math.min(declared, MAX_BRIDGE_CHUNK_BYTES));
  }

  async #shippedIndex(fence: number): Promise<Map<string, string>> {
    let index = this.#shipped.get(fence);
    if (index !== undefined) return index;
    index = new Map();
    for (
      const key of await this.stores.controlPlane.list(this.#prefix(fence))
    ) {
      const record = await this.#readRecord(key);
      if (record !== undefined) {
        index.set(key.slice(this.#prefix(fence).length), record.sha256);
      }
    }
    this.#shipped.set(fence, index);
    return index;
  }

  #prefix(fence: number): string {
    return `${RECORD_PREFIX}${padFence(fence)}/`;
  }

  async #readRecord(key: string): Promise<FileRecord | undefined> {
    const bytes = await this.stores.controlPlane.get(key);
    if (bytes === null) return undefined;
    let parsed: FileRecord;
    try {
      parsed = JSON.parse(decoder.decode(bytes)) as FileRecord;
    } catch {
      throw new ReplicaBridgeError(`The replica record ${key} is not readable`);
    }
    // records are shared data: a chunk name reaches storage only as a hash
    if (
      typeof parsed !== "object" || parsed === null ||
      parsed.v !== 1 || typeof parsed.sha256 !== "string" ||
      !SHA256_HEX.test(parsed.sha256) || !Number.isSafeInteger(parsed.size) ||
      parsed.size < 0 || !Array.isArray(parsed.chunks) ||
      !parsed.chunks.every((c) => typeof c === "string" && SHA256_HEX.test(c))
    ) {
      throw new ReplicaBridgeError(`The replica record ${key} is not readable`);
    }
    return parsed;
  }

  ship(fence: number, signal: AbortSignal): Promise<void> {
    return this.#exclusive(() => this.#ship(fence, signal));
  }

  /**
   * level-0 files hold the TXIDs a sync confirms, so they must all land; later
   * levels and snapshots copy what those hold, so a deadline reached among them
   * is left to the next sync, which resumes from the chunks already stored
   */
  async #ship(fence: number, signal: AbortSignal): Promise<void> {
    const dir = this.#fenceDir(fence);
    const index = await this.#shippedIndex(fence);
    const files = (await walkFiles(dir)).map((path) => ({
      path,
      rel: toKeyPath(relative(dir, path)),
    }));
    const present = new Set(files.map((file) => file.rel));
    const isLevelZero = (rel: string) => {
      const position = ltxPosition(rel);
      return position === undefined || position.level === 0;
    };
    const stamps = await this.#stampsOf(fence);
    try {
      for (const file of files.filter((f) => isLevelZero(f.rel))) {
        await this.#shipFile(fence, index, stamps, file, signal);
      }
      try {
        for (const file of files.filter((f) => !isLevelZero(f.rel))) {
          await this.#shipFile(fence, index, stamps, file, signal);
        }
      } catch (error) {
        // a TXID Litestream compacted out of level 0 may live only in an
        // unshipped later file, so an abort is a deferral only without one
        if (signal.aborted && shippedCoversLocal(index.keys(), present)) {
          return;
        }
        throw error;
      }
      await this.#dropCovered(fence, index, present, signal);
    } finally {
      for (const rel of [...stamps.keys()]) {
        if (!present.has(rel)) stamps.delete(rel);
      }
      // stamps only save rereads, so a failed write never hides the ship's own error
      await Deno.mkdir(this.localRoot, { recursive: true })
        .then(() =>
          Deno.writeTextFile(
            this.#stampsPath(fence),
            JSON.stringify(Object.fromEntries(stamps)),
          )
        )
        .catch(() => {});
    }
  }

  /** chunks already stored are not put again, so an interrupted upload resumes */
  async #shipFile(
    fence: number,
    index: Map<string, string>,
    stamps: Map<string, string>,
    file: { readonly path: string; readonly rel: string },
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    let info: Deno.FileInfo;
    try {
      info = await Deno.stat(file.path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    const stamp = `${info.size}:${info.mtime?.getTime() ?? 0}`;
    if (index.has(file.rel) && stamps.get(file.rel) === stamp) return;
    let bytes: Uint8Array;
    try {
      bytes = await Deno.readFile(file.path);
    } catch (error) {
      // compacted away between the listing and the read
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    const sha = await sha256Hex(bytes);
    if (index.get(file.rel) === sha) {
      stamps.set(file.rel, stamp);
      return;
    }
    const size = this.#chunkBytes();
    const parts: { sha: string; part: Uint8Array }[] = [];
    for (let at = 0; at < bytes.byteLength || at === 0; at += size) {
      const part = bytes.subarray(at, at + size);
      parts.push({ sha: await sha256Hex(part), part });
      if (bytes.byteLength === 0) break;
    }
    // checked before any upload: the contract promises a control-plane value
    // up to 64 KiB, and a record that names too many chunks would exceed it
    const recordBytes = encoder.encode(JSON.stringify({
      v: 1,
      size: bytes.byteLength,
      sha256: sha,
      chunks: parts.map((p) => p.sha),
    })).byteLength;
    if (recordBytes > MAX_RECORD_BYTES) {
      throw new ReplicaBridgeError(
        `This backend's maxChunkBytes (${size}) is too small to replicate a file of ${bytes.byteLength} bytes: its record would name ${parts.length} chunks, over the ${MAX_RECORD_BYTES} bytes a control-plane value may hold`,
      );
    }
    const stored = await this.stores.storage.has(
      REPLICA_NAMESPACE,
      [...new Set(parts.map((p) => p.sha))],
      signal,
    );
    for (const { sha: chunkSha, part } of parts) {
      if (stored.has(chunkSha)) continue;
      await this.stores.storage.put(REPLICA_NAMESPACE, chunkSha, part, signal);
      stored.add(chunkSha);
    }
    const record: FileRecord = {
      v: 1,
      size: bytes.byteLength,
      sha256: sha,
      chunks: parts.map((p) => p.sha),
    };
    await this.stores.controlPlane.put(
      this.#prefix(fence) + file.rel,
      encoder.encode(JSON.stringify(record)),
    );
    index.set(file.rel, sha);
    stamps.set(file.rel, stamp);
  }

  /**
   * a file Litestream deleted locally goes only once a shipped snapshot covers
   * its TXIDs, so a restore always finds a complete chain; anything else stays
   */
  async #dropCovered(
    fence: number,
    index: Map<string, string>,
    present: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<void> {
    let snapshot: bigint | undefined;
    for (const rel of index.keys()) {
      const position = ltxPosition(rel);
      if (position?.level === SNAPSHOT_LEVEL && present.has(rel)) {
        if (snapshot === undefined || position.maxTxid > snapshot) {
          snapshot = position.maxTxid;
        }
      }
    }
    if (snapshot === undefined) return;
    const covered: string[] = [];
    for (const rel of [...index.keys()]) {
      if (present.has(rel)) continue;
      const position = ltxPosition(rel);
      if (position === undefined || position.maxTxid > snapshot) continue;
      covered.push(rel);
    }
    if (covered.length === 0) return;
    await this.#removeRecords(
      covered.map((rel) => this.#prefix(fence) + rel),
      signal,
    );
    for (const rel of covered) index.delete(rel);
  }

  /**
   * the records go first, so a chunk is never missing under a record; chunks
   * are content-addressed, so one is deleted only when no remaining record of
   * any lineage names it
   */
  async #removeRecords(keys: readonly string[], signal: AbortSignal) {
    const candidates = new Set<string>();
    for (const key of keys) {
      signal.throwIfAborted();
      for (const chunk of (await this.#readRecord(key))?.chunks ?? []) {
        candidates.add(chunk);
      }
      await this.stores.controlPlane.delete(key);
    }
    if (candidates.size === 0) return;
    const referenced = new Set<string>();
    for (const key of await this.stores.controlPlane.list(RECORD_PREFIX)) {
      for (const chunk of (await this.#readRecord(key))?.chunks ?? []) {
        referenced.add(chunk);
      }
    }
    for (const chunk of candidates) {
      if (referenced.has(chunk)) continue;
      signal.throwIfAborted();
      await this.stores.storage.delete(REPLICA_NAMESPACE, chunk, signal);
    }
  }

  async hydrate(fence: number, signal: AbortSignal): Promise<void> {
    const dir = this.#fenceDir(fence);
    const prefix = this.#prefix(fence);
    for (const key of await this.stores.controlPlane.list(prefix)) {
      signal.throwIfAborted();
      const rel = key.slice(prefix.length);
      // the records are shared data: a key never names a path outside the lineage
      if (
        rel === "" || rel.includes("\\") || /^[A-Za-z]:/.test(rel) ||
        rel.split("/").some((s) => s === "" || s === "." || s === "..")
      ) {
        throw new ReplicaBridgeError(`The replica record ${key} names no file`);
      }
      const record = await this.#readRecord(key);
      if (record === undefined) continue;
      const path = join(dir, ...rel.split("/"));
      const inside = relative(dir, path);
      if (inside.startsWith("..") || isAbsolute(inside)) {
        throw new ReplicaBridgeError(`The replica record ${key} names no file`);
      }
      try {
        const local = await Deno.readFile(path);
        if (
          local.byteLength === record.size &&
          await sha256Hex(local) === record.sha256
        ) {
          continue;
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      const parts: Uint8Array[] = [];
      let dropped = false;
      for (const chunk of record.chunks) {
        const bytes = await this.stores.storage.get(
          REPLICA_NAMESPACE,
          chunk,
          signal,
        );
        if (bytes === null || await sha256Hex(bytes) !== chunk) {
          // dropped as covered while this ran: its record went first
          if (await this.#readRecord(key) === undefined) {
            dropped = true;
            break;
          }
          throw new ReplicaBridgeError(
            `The replica file ${rel} of lineage ${
              padFence(fence)
            } is missing or damaged in storage`,
          );
        }
        parts.push(bytes);
      }
      if (dropped) continue;
      const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
      if (total !== record.size) {
        throw new ReplicaBridgeError(
          `The replica file ${rel} of lineage ${
            padFence(fence)
          } does not match its record`,
        );
      }
      const file = new Uint8Array(record.size);
      let at = 0;
      for (const part of parts) {
        file.set(part, at);
        at += part.byteLength;
      }
      if (at !== record.size || await sha256Hex(file) !== record.sha256) {
        throw new ReplicaBridgeError(
          `The replica file ${rel} of lineage ${
            padFence(fence)
          } does not match its record`,
        );
      }
      await Deno.mkdir(dirname(path), { recursive: true });
      const temp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      await Deno.writeFile(temp, file);
      await Deno.rename(temp, path);
    }
  }

  /**
   * every chunk the lineage's records name is still in storage; undefined when
   * complete, else what is missing
   */
  async missingChunks(
    fence: number,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const prefix = this.#prefix(fence);
    const named = new Map<string, string>();
    for (const key of await this.stores.controlPlane.list(prefix)) {
      const record = await this.#readRecord(key);
      for (const chunk of record?.chunks ?? []) {
        named.set(chunk, key.slice(prefix.length));
      }
    }
    const hashes = [...named.keys()];
    const missing: string[] = [];
    for (let at = 0; at < hashes.length; at += 500) {
      const batch = hashes.slice(at, at + 500);
      const present = await this.stores.storage.has(
        REPLICA_NAMESPACE,
        batch,
        signal,
      );
      for (const hash of batch) {
        if (!present.has(hash)) missing.push(named.get(hash)!);
      }
    }
    // a file dropped as covered while this ran is gone with its record, not missing
    const stillRecorded: string[] = [];
    for (const rel of new Set(missing)) {
      if (await this.#readRecord(prefix + rel) !== undefined) {
        stillRecorded.push(rel);
      }
    }
    if (stillRecorded.length === 0) return undefined;
    const files = stillRecorded.sort();
    return `${files.length} replica file(s) of lineage ${
      padFence(fence)
    } are missing chunks in storage: ${files.slice(0, 3).join(", ")}${
      files.length > 3 ? ", …" : ""
    }`;
  }

  async hydrateInto(
    fence: number,
    root: string,
    signal: AbortSignal,
  ): Promise<void> {
    await new ReplicaBridge(this.stores, root).hydrate(fence, signal);
  }

  pathStore(): ReplicaPathStore {
    return {
      list: async (signal) => {
        signal.throwIfAborted();
        const fences = new Set<string>();
        for (const key of await this.stores.controlPlane.list(RECORD_PREFIX)) {
          const fence = key.slice(RECORD_PREFIX.length).split("/")[0];
          if (fence !== undefined && fence !== "") fences.add(fence);
        }
        return [...fences].sort();
      },
      removePath: async (fence, signal) => {
        const problem = replicaPathFenceProblem(fence);
        if (problem !== undefined) {
          throw new ReplicaBridgeError(
            `Refused to remove a replica path: ${problem}`,
          );
        }
        const prefix = `${RECORD_PREFIX}${fence}/`;
        await this.#exclusive(async () =>
          await this.#removeRecords(
            await this.stores.controlPlane.list(prefix),
            signal,
          )
        );
        this.#shipped.delete(Number(fence));
        this.#stamps.delete(Number(fence));
        await Deno.remove(this.#stampsPath(Number(fence))).catch(() => {});
        await Deno.remove(join(this.localRoot, "_litestream", fence), {
          recursive: true,
        }).catch((error) => {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
      },
    };
  }
}

/** the identity, or undefined when none was made yet; never makes one */
export async function readReplicaIdentity(
  controlPlane: Pick<WritableDatastoreControlPlaneStore, "get">,
): Promise<string | undefined> {
  const bytes = await controlPlane.get(REPLICA_IDENTITY_KEY);
  if (bytes === null) return undefined;
  let parsed: { id?: unknown };
  try {
    parsed = JSON.parse(decoder.decode(bytes)) as { id?: unknown };
  } catch {
    parsed = {};
  }
  if (typeof parsed?.id !== "string" || parsed.id === "") {
    throw new ReplicaBridgeError(
      `_control/${REPLICA_IDENTITY_KEY} does not name an identity`,
    );
  }
  return parsed.id;
}

/**
 * the datastore's identity for its lineages, the same on every machine; made
 * once, by whichever process first finds none
 */
export async function ensureReplicaIdentity(
  controlPlane: WritableDatastoreControlPlaneStore,
): Promise<string> {
  const read = () => readReplicaIdentity(controlPlane);
  const existing = await read();
  if (existing !== undefined) return existing;
  await controlPlane.putIfAbsent(
    REPLICA_IDENTITY_KEY,
    encoder.encode(JSON.stringify({ id: crypto.randomUUID() })),
  );
  const made = await read();
  if (made === undefined) {
    throw new ReplicaBridgeError(
      `_control/${REPLICA_IDENTITY_KEY} was not readable after it was created`,
    );
  }
  return made;
}
