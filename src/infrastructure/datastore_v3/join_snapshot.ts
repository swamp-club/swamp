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
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { join } from "@std/path";
import { CATALOG_SCHEMA_VERSION } from "../persistence/catalog_store.ts";
import { TimeSlice } from "../persistence/scan_permits.ts";
import { openGatedDatabase } from "./commits_db_gate.ts";
import {
  type JoinWrite,
  listJoinWrites,
  READ_MODEL_STATE_SCHEMA_VERSION,
} from "./read_model_state.ts";
import type { JoinFileEntry } from "./sqlite_read_model.ts";
import { COMMIT_STORE_SCHEMA_VERSION } from "./sqlite_commit_store.ts";
import {
  SERVE_UPSTREAM_STATE_SCHEMA_VERSION,
  type ServeJoinPosition,
} from "./serve_upstream_state.ts";
import { READER_FEATURES } from "./serve_datastore_client.ts";

export const JOIN_SNAPSHOT_FORMAT = 1;

export const JOIN_SNAPSHOT_PARTS = [
  "commits",
  "readModel",
  "catalog",
  "files",
] as const;

export type JoinSnapshotPart = typeof JOIN_SNAPSHOT_PARTS[number];

export interface JoinSnapshotSchemas {
  readonly commits: number;
  readonly readModel: number;
  readonly catalog: string;
  readonly upstream: number;
}

export const OWN_JOIN_SCHEMAS: JoinSnapshotSchemas = {
  commits: COMMIT_STORE_SCHEMA_VERSION,
  readModel: READ_MODEL_STATE_SCHEMA_VERSION,
  catalog: CATALOG_SCHEMA_VERSION,
  upstream: SERVE_UPSTREAM_STATE_SCHEMA_VERSION,
};

export interface JoinPartDigest {
  /** of the gzip bytes as served */
  readonly sha256: string;
  readonly size: number;
}

export interface JoinSnapshotManifest {
  readonly format: number;
  readonly artifact: string;
  readonly namespace: string;
  readonly features: readonly string[];
  readonly schemas: JoinSnapshotSchemas;
  readonly position: ServeJoinPosition;
  /** the requesting caller's own read access, as serve judged it */
  readonly fingerprint?: string;
  readonly parts: Readonly<Record<JoinSnapshotPart, JoinPartDigest>>;
}

export class JoinManifestError extends Error {
  constructor(message: string) {
    super(`Serve's join snapshot manifest is refused: ${message}`);
    this.name = "JoinManifestError";
  }
}

const isSeq = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isSha = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** serve's reply is untrusted: every field is checked */
export function parseJoinManifest(raw: unknown): JoinSnapshotManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new JoinManifestError("not an object");
  }
  const json = raw as Record<string, unknown>;
  if (json.format !== JOIN_SNAPSHOT_FORMAT) {
    throw new JoinManifestError(`format ${String(json.format)}`);
  }
  if (
    typeof json.artifact !== "string" ||
    !/^[0-9a-f]{16,64}$/.test(json.artifact)
  ) {
    throw new JoinManifestError("artifact id");
  }
  if (typeof json.namespace !== "string") {
    throw new JoinManifestError("namespace");
  }
  if (
    !Array.isArray(json.features) ||
    !json.features.every((feature) => typeof feature === "string")
  ) {
    throw new JoinManifestError("features");
  }
  const schemas = json.schemas as Record<string, unknown> | undefined;
  if (
    typeof schemas !== "object" || schemas === null ||
    !isSeq(schemas.commits) || !isSeq(schemas.readModel) ||
    typeof schemas.catalog !== "string" || !isSeq(schemas.upstream)
  ) {
    throw new JoinManifestError("schemas");
  }
  const position = json.position as Record<string, unknown> | undefined;
  if (
    typeof position !== "object" || position === null ||
    !isSeq(position.feedCursor) || !isSeq(position.basePoint) ||
    !Array.isArray(position.heads) ||
    !position.heads.every((head: unknown) => {
      const h = head as Record<string, unknown>;
      return typeof h === "object" && h !== null &&
        typeof h.namespace === "string" && typeof h.partition === "string" &&
        isSeq(h.seq);
    }) ||
    (position.logId !== undefined && typeof position.logId !== "string")
  ) {
    throw new JoinManifestError("position");
  }
  const anchor = position.anchor as Record<string, unknown> | undefined;
  if (
    anchor !== undefined &&
    (typeof anchor !== "object" || anchor === null ||
      typeof anchor.namespace !== "string" ||
      typeof anchor.partition !== "string" || !isSeq(anchor.seq) ||
      typeof anchor.txnId !== "string")
  ) {
    throw new JoinManifestError("anchor");
  }
  if (json.fingerprint !== undefined && typeof json.fingerprint !== "string") {
    throw new JoinManifestError("fingerprint");
  }
  const parts = json.parts as Record<string, unknown> | undefined;
  if (typeof parts !== "object" || parts === null) {
    throw new JoinManifestError("parts");
  }
  const digests = {} as Record<JoinSnapshotPart, JoinPartDigest>;
  for (const name of JOIN_SNAPSHOT_PARTS) {
    const part = parts[name] as Record<string, unknown> | undefined;
    if (
      typeof part !== "object" || part === null || !isSha(part.sha256) ||
      !isSeq(part.size)
    ) {
      throw new JoinManifestError(`part ${name}`);
    }
    digests[name] = { sha256: part.sha256, size: part.size };
  }
  return {
    format: JOIN_SNAPSHOT_FORMAT,
    artifact: json.artifact,
    namespace: json.namespace,
    features: json.features as string[],
    schemas: {
      commits: schemas.commits,
      readModel: schemas.readModel,
      catalog: schemas.catalog,
      upstream: schemas.upstream,
    },
    position: {
      feedCursor: position.feedCursor,
      ...(anchor === undefined ? {} : {
        anchor: {
          namespace: anchor.namespace as string,
          partition: anchor.partition as string,
          seq: anchor.seq as number,
          txnId: anchor.txnId as string,
        },
      }),
      basePoint: position.basePoint,
      heads: (position.heads as {
        namespace: string;
        partition: string;
        seq: number;
      }[])
        .map((head) => ({
          namespace: head.namespace,
          partition: head.partition,
          seq: head.seq,
        })),
      ...(typeof position.logId === "string" ? { logId: position.logId } : {}),
    },
    ...(typeof json.fingerprint === "string"
      ? { fingerprint: json.fingerprint }
      : {}),
    parts: digests,
  };
}

/** why this binary cannot take the manifest's snapshot; undefined when it can */
export function joinManifestMismatch(
  manifest: JoinSnapshotManifest,
  namespace: string,
): string | undefined {
  if (manifest.namespace !== namespace) {
    return `it is of namespace ${manifest.namespace}`;
  }
  const own = [...READER_FEATURES].sort().join(",");
  if ([...new Set(manifest.features)].sort().join(",") !== own) {
    return "it was read with other features";
  }
  const schemas = manifest.schemas;
  if (
    schemas.commits !== OWN_JOIN_SCHEMAS.commits ||
    schemas.readModel !== OWN_JOIN_SCHEMAS.readModel ||
    schemas.catalog !== OWN_JOIN_SCHEMAS.catalog ||
    schemas.upstream !== OWN_JOIN_SCHEMAS.upstream
  ) {
    return "its databases are at other schema versions";
  }
  if (manifest.fingerprint === undefined) {
    return "serve named no read access for this caller";
  }
  return undefined;
}

const FILES_MAGIC = new TextEncoder().encode("SWAMPJF1\n");
const MAX_FILE_NAME_BYTES = 64 * 1024;

function frameHeader(name: string, size: number): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const header = new Uint8Array(4 + nameBytes.length + 8);
  const view = new DataView(header.buffer);
  view.setUint32(0, nameBytes.length);
  header.set(nameBytes, 4);
  view.setBigUint64(4 + nameBytes.length, BigInt(size));
  return header;
}

/** `n<hex namespace>/<key>`: a namespace may be empty, a key never is */
function entryName(namespace: string, key: string): string {
  const hex = Array.from(
    new TextEncoder().encode(namespace),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  return `n${hex}/${key}`;
}

function parseEntryName(name: string): { namespace: string; key: string } {
  const slash = name.indexOf("/");
  if (!name.startsWith("n") || slash < 1 || slash === name.length - 1) {
    throw new Error(`A join file entry's name is malformed: ${name}`);
  }
  const hex = name.slice(1, slash);
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error(`A join file entry's namespace is malformed: ${name}`);
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return {
    namespace: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    key: name.slice(slash + 1),
  };
}

export async function writeJoinFiles(
  entries: AsyncIterable<JoinFileEntry>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
): Promise<number> {
  await writer.write(FILES_MAGIC);
  let count = 0;
  for await (const entry of entries) {
    await writer.write(
      frameHeader(entryName(entry.namespace, entry.key), entry.bytes.length),
    );
    await writer.write(entry.bytes);
    count++;
  }
  return count;
}

/** reads exactly what writeJoinFiles wrote; anything else is refused */
export async function* readJoinFiles(
  stream: ReadableStream<Uint8Array>,
  maxFileBytes: number,
): AsyncGenerator<JoinFileEntry> {
  const reader = new ByteReader(stream);
  try {
    const magic = await reader.take(FILES_MAGIC.length);
    if (
      magic === undefined ||
      !magic.every((byte, i) => byte === FILES_MAGIC[i])
    ) {
      throw new Error("A join snapshot's files part has no header");
    }
    for (;;) {
      const nameLength = await reader.take(4);
      if (nameLength === undefined) return;
      const length = new DataView(nameLength.buffer, nameLength.byteOffset)
        .getUint32(0);
      if (length === 0 || length > MAX_FILE_NAME_BYTES) {
        throw new Error("A join file entry's name is out of bounds");
      }
      const nameBytes = await reader.need(length);
      const sizeBytes = await reader.need(8);
      const size = new DataView(sizeBytes.buffer, sizeBytes.byteOffset)
        .getBigUint64(0);
      if (size > BigInt(maxFileBytes)) {
        throw new Error("A join file entry is larger than any record");
      }
      const { namespace, key } = parseEntryName(
        new TextDecoder("utf-8", { fatal: true }).decode(nameBytes),
      );
      yield { namespace, key, bytes: await reader.need(Number(size)) };
    }
  } finally {
    await reader.cancel();
  }
}

/** reads a stream in takes, copying each byte once however chunks fall */
export class ByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #chunks: Uint8Array[] = [];
  /** the chunk being read, and how far into it */
  #head = 0;
  #offset = 0;
  #buffered = 0;
  #done = false;
  readonly #copied?: (bytes: number) => void;

  constructor(
    stream: ReadableStream<Uint8Array>,
    copied?: (bytes: number) => void,
  ) {
    this.#reader = stream.getReader();
    this.#copied = copied;
  }

  /** undefined at a clean end, before any byte of the take */
  async take(n: number): Promise<Uint8Array | undefined> {
    while (this.#buffered < n && !this.#done) {
      const { value, done } = await this.#reader.read();
      if (done) {
        this.#done = true;
        break;
      }
      if (value.length === 0) continue;
      this.#chunks.push(value);
      this.#buffered += value.length;
    }
    if (this.#buffered === 0 && this.#done) return undefined;
    if (this.#buffered < n) {
      throw new Error("A join snapshot's files part ends mid-entry");
    }
    // allocated only once the bytes are here, so a lying size costs nothing
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const chunk = this.#chunks[this.#head];
      const count = Math.min(n - filled, chunk.length - this.#offset);
      out.set(chunk.subarray(this.#offset, this.#offset + count), filled);
      this.#copied?.(count);
      filled += count;
      this.#offset += count;
      if (this.#offset === chunk.length) {
        this.#head++;
        this.#offset = 0;
      }
    }
    this.#buffered -= n;
    if (this.#head > 1024 || this.#head === this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#head);
      this.#head = 0;
    }
    return out;
  }

  async need(n: number): Promise<Uint8Array> {
    if (n === 0) return new Uint8Array(0);
    const bytes = await this.take(n);
    if (bytes === undefined) {
      throw new Error("A join snapshot's files part ends mid-entry");
    }
    return bytes;
  }

  async cancel(): Promise<void> {
    try {
      await this.#reader.cancel();
    } catch {
      // already closed
    }
  }
}

export interface JoinTemplateFiles {
  /** the template's read model database, quiet while the artifact is taken */
  readonly readModelDb: string;
  readonly catalogDb: string;
  readonly commitsDb: string;
  readonly cacheRoot: (namespace: string) => string;
}

/**
 * through a connection of its own, as ATTACH (and VACUUM INTO) is refused under
 * granular permissions; triggers and indexes go in after the rows
 */
export async function copyDatabase(
  source: string,
  target: string,
  options: { readonly signal?: AbortSignal; readonly gated?: boolean } = {},
): Promise<void> {
  const slice = new TimeSlice(options.signal);
  // a commits.db is read under its gate, as every connection to one is
  const opened = options.gated === true
    ? openGatedDatabase(source, { readOnly: true })
    : undefined;
  const from = opened?.db ?? new DatabaseSync(source, { readOnly: true });
  try {
    from.exec("BEGIN");
    const to = new DatabaseSync(target);
    try {
      const objects = from.prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL " +
          "AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid",
      ).all() as { type: string; name: string; sql: string }[];
      to.exec("BEGIN");
      for (const object of objects) {
        if (object.type === "table") to.exec(object.sql);
      }
      for (const object of objects) {
        if (object.type !== "table") continue;
        const name = `"${object.name.replaceAll('"', '""')}"`;
        const columns = (from.prepare(`PRAGMA table_info(${name})`).all() as {
          name: string;
        }[]).map((column) => `"${column.name.replaceAll('"', '""')}"`);
        const list = columns.join(", ");
        const insert = to.prepare(
          `INSERT INTO ${name} (${list}) VALUES (${
            columns.map(() => "?").join(", ")
          })`,
        );
        const select = from.prepare(`SELECT ${list} FROM ${name}`);
        select.setReadBigInts(true);
        for (const row of select.iterate()) {
          insert.run(...Object.values(row as Record<string, SQLInputValue>));
          if (slice.over) await slice.next();
        }
      }
      const hasSequence = from.prepare(
        "SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'",
      ).get() !== undefined;
      if (hasSequence) {
        const insert = to.prepare(
          "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
        );
        for (
          const row of from.prepare("SELECT name, seq FROM sqlite_sequence")
            .all() as { name: string; seq: number }[]
        ) {
          to.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(
            row.name,
          );
          insert.run(row.name, row.seq);
        }
      }
      for (const object of objects) {
        if (object.type !== "table") to.exec(object.sql);
      }
      const version = (from.prepare("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version;
      to.exec(`PRAGMA user_version=${Number(version)}`);
      to.exec("COMMIT");
    } finally {
      to.close();
    }
  } finally {
    try {
      from.exec("ROLLBACK");
    } catch {
      // Nothing open to roll back.
    }
    if (opened !== undefined) opened.close();
    else from.close();
  }
}

/**
 * gzips `source` into `target`, answering the digest of what was written, as a
 * member checks what it downloads
 */
export async function gzipFile(
  source: string,
  target: string,
): Promise<JoinPartDigest> {
  const input = await Deno.open(source, { read: true });
  return await gzipStream(input.readable, target);
}

async function gzipStream(
  readable: ReadableStream<Uint8Array>,
  target: string,
): Promise<JoinPartDigest> {
  const hash = createHash("sha256");
  let size = 0;
  let output: Deno.FsFile;
  try {
    output = await Deno.open(target, {
      write: true,
      create: true,
      truncate: true,
    });
  } catch (error) {
    // unread, the stream would hold its writer at its first write forever
    await readable.cancel(error).catch(() => {});
    throw error;
  }
  await readable
    .pipeThrough(gzip())
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          hash.update(chunk);
          size += chunk.length;
          controller.enqueue(chunk);
        },
      }),
    )
    .pipeTo(output.writable);
  return { sha256: hash.digest("hex"), size };
}

/** the platform types the stream over BufferSource; bytes go in and come out */
function gzip(): TransformStream<Uint8Array, Uint8Array> {
  return new CompressionStream("gzip") as unknown as TransformStream<
    Uint8Array,
    Uint8Array
  >;
}

export class JoinTemplateInconsistentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JoinTemplateInconsistentError";
  }
}

/**
 * the template's files, as its read model shows them, each checked against
 * its record so a file changed under the template is never shipped
 */
async function* templateFiles(
  writes: readonly JoinWrite[],
  cacheRoot: (namespace: string) => string,
): AsyncGenerator<JoinFileEntry> {
  for (const write of writes) {
    const path = join(cacheRoot(write.namespace), ...write.key.split("/"));
    const bytes = await Deno.readFile(path);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== write.sha256) {
      throw new JoinTemplateInconsistentError(
        `A join template's file ${write.key} does not hold its record`,
      );
    }
    yield { namespace: write.namespace, key: write.key, bytes };
  }
}

/**
 * writes the four parts of an artifact into `dir` and answers their digests;
 * the template must be quiet: no catch-up or hydration while this runs
 */
export async function writeJoinArtifact(
  template: JoinTemplateFiles,
  dir: string,
  signal?: AbortSignal,
): Promise<Record<JoinSnapshotPart, JoinPartDigest>> {
  await Deno.mkdir(dir, { recursive: true });
  const raw = {
    commits: join(dir, "commits.sqlite"),
    readModel: join(dir, "readModel.sqlite"),
    catalog: join(dir, "catalog.sqlite"),
  };
  await copyDatabase(template.commitsDb, raw.commits, { signal, gated: true });
  await copyDatabase(template.readModelDb, raw.readModel, { signal });
  await copyDatabase(template.catalogDb, raw.catalog, { signal });
  const digests = {} as Record<JoinSnapshotPart, JoinPartDigest>;
  try {
    for (const name of ["commits", "readModel", "catalog"] as const) {
      digests[name] = await gzipFile(raw[name], join(dir, `${name}.gz`));
    }
    const db = new DatabaseSync(raw.readModel, { readOnly: true });
    let writes: JoinWrite[];
    try {
      writes = listJoinWrites(db);
    } finally {
      db.close();
    }
    const framed = new TransformStream<Uint8Array, Uint8Array>();
    const writer = framed.writable.getWriter();
    const compressed = gzipStream(framed.readable, join(dir, "files.gz"));
    // awaited below; handled now, as it can fail before the writes end
    compressed.catch(() => {});
    try {
      await writeJoinFiles(
        templateFiles(writes, template.cacheRoot),
        writer,
      );
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      await compressed.catch(() => {});
      throw error;
    }
    digests.files = await compressed;
  } finally {
    for (const path of Object.values(raw)) {
      await Deno.remove(path).catch(() => {});
    }
  }
  return digests;
}

/** the content address of an artifact: its parts' digests */
export function artifactIdOf(
  parts: Record<JoinSnapshotPart, JoinPartDigest>,
): string {
  const hash = createHash("sha256");
  for (const name of JOIN_SNAPSHOT_PARTS) {
    hash.update(`${name}:${parts[name].sha256}\n`);
  }
  return hash.digest("hex").slice(0, 32);
}
