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
import { z } from "zod";
import { CONTENT_REF_TAG, type Data } from "./data.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import type { ModelType } from "../models/model_type.ts";
import { SENSITIVE_FIELDS_TAG } from "../models/data_writer.ts";
import {
  JsonStringAttributeExtractor,
  JsonStringExtractionError,
  type JsonStringExtractorOptions,
} from "../models/json_string_extractor.ts";
import { UserError } from "../errors.ts";
import { parseUntrusted } from "../untrusted_parse.ts";

export { CONTENT_REF_TAG };

/** the first line of every stored log that references its stdout */
export const STORED_LOG_MARKER = "[swamp:stdout-ref v1]";

export const CONTENT_REF_KIND_SHELL_STDOUT = "shell-stdout";

/** the result attribute a shell-stdout reference reads */
export const SHELL_STDOUT_ATTRIBUTE = "stdout";

const STDOUT_HEADER = "[stdout]\n";
const STDERR_SEPARATOR = "\n[stderr]\n";
const STDERR_HEADER = "[stderr]\n";

// far above any reference swamp writes, so a forged tag is never parsed whole
const MAX_TAG_CHARS = 8192;

const SHA256_HEX = z.string().regex(/^[0-9a-f]{64}$/);
const BOUNDED_TEXT = z.string().min(1).max(1024);

const ContentRefSchema = z.strictObject({
  kind: z.literal(CONTENT_REF_KIND_SHELL_STDOUT),
  modelType: BOUNDED_TEXT,
  modelId: BOUNDED_TEXT,
  dataId: BOUNDED_TEXT,
  name: BOUNDED_TEXT,
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sha256: SHA256_HEX,
  logicalSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  logicalSha256: SHA256_HEX,
});

/**
 * a log's pointer to the result whose stdout it shows; identity is (modelType,
 * modelId, dataId, sha256), the version is only where to look first
 */
export interface ContentRef {
  readonly kind: typeof CONTENT_REF_KIND_SHELL_STDOUT;
  /** normalized type of the behavior that owns both the log and the result */
  readonly modelType: string;
  readonly modelId: string;
  /** the result's data id */
  readonly dataId: string;
  /** the result's data name when the log was written */
  readonly name: string;
  readonly version: number;
  /** the result version's stored bytes, as its catalog checksum records them */
  readonly sha256: string;
  /** the resolved log, byte for byte what the log held before references */
  readonly logicalSize: number;
  readonly logicalSha256: string;
}

export type ContentRefFailure =
  | "malformed"
  | "cross-model"
  | "sensitive"
  | "missing"
  | "mismatched"
  | "corrupt";

/**
 * a single read fails with it; a bulk read shows the stored pointer text and a
 * warning instead, so one orphaned log never fails the whole read
 */
export class ContentRefError extends UserError {
  constructor(
    readonly reason: ContentRefFailure,
    message: string,
    readonly ref?: ContentRef,
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = "ContentRefError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

function gone(ref: ContentRef, reason: "missing" | "mismatched") {
  return new ContentRefError(
    reason,
    `the log's stdout is stored in ${ref.name} v${ref.version}, which is no longer stored`,
    ref,
  );
}

function malformed(detail: string, ref?: ContentRef): ContentRefError {
  return new ContentRefError(
    "malformed",
    `the log's content reference is malformed: ${detail}`,
    ref,
  );
}

export function isContentRef(tags: Record<string, string>): boolean {
  return Object.hasOwn(tags, CONTENT_REF_TAG);
}

export function serializeContentRef(ref: ContentRef): string {
  const checked = parseUntrusted(ContentRefSchema, { ...ref });
  if (!checked.success) {
    throw malformed(checked.error.issues[0]?.message ?? "invalid");
  }
  const r = checked.data;
  return JSON.stringify({
    kind: r.kind,
    modelType: r.modelType,
    modelId: r.modelId,
    dataId: r.dataId,
    name: r.name,
    version: r.version,
    sha256: r.sha256,
    logicalSize: r.logicalSize,
    logicalSha256: r.logicalSha256,
  });
}

export function parseContentRef(value: string): ContentRef {
  if (value.length > MAX_TAG_CHARS) throw malformed("the tag is too long");
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    throw malformed("the tag is not JSON");
  }
  const checked = parseUntrusted(ContentRefSchema, json);
  if (!checked.success) {
    throw malformed(checked.error.issues[0]?.message ?? "invalid");
  }
  return checked.data;
}

/** undefined when the tags hold no reference; throws when they hold a bad one */
export function readRef(tags: Record<string, string>): ContentRef | undefined {
  if (!isContentRef(tags)) return undefined;
  return parseContentRef(tags[CONTENT_REF_TAG]);
}

/** the tag a writer stamps for ref */
export function contentRefTags(ref: ContentRef): Record<string, string> {
  return { [CONTENT_REF_TAG]: serializeContentRef(ref) };
}

/** a key equal for two references exactly when they name the same result bytes */
export function contentRefKey(ref: ContentRef): string {
  return JSON.stringify([ref.modelType, ref.modelId, ref.dataId, ref.sha256]);
}

export function sameContentRef(a: ContentRef, b: ContentRef): boolean {
  return contentRefKey(a) === contentRefKey(b);
}

export function resolvedSize(ref: ContentRef): number {
  return ref.logicalSize;
}

/**
 * the size a reader serves: the resolved size for a referenced log, the
 * stored size otherwise or when the reference cannot be read
 */
export function logicalSizeOf(
  record: { readonly size?: number; readonly tags: Record<string, string> },
): number | undefined {
  try {
    return readRef(record.tags)?.logicalSize ?? record.size;
  } catch (error) {
    if (error instanceof ContentRefError) return record.size;
    throw error;
  }
}

/** the size and SHA-256 of a stream, for a writer recording a log's logical bytes */
export async function digestStream(
  stream: ReadableStream<Uint8Array>,
): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { size, sha256: hash.digest("hex") };
}

const SHELL_SAFE = /^[A-Za-z0-9@%+=:,./_-]+$/;

function shellWord(word: string): string {
  return SHELL_SAFE.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

// deno-lint-ignore no-control-regex
const LINE_BREAKING = /[\u0000-\u001f\u007f\u2028\u2029]/;

/**
 * the first line of the stored log; throws when a name would break the line,
 * so a writer falls back to the whole log
 */
export function storedLogHeader(ref: ContentRef, behaviorName: string): string {
  serializeContentRef(ref);
  if (LINE_BREAKING.test(behaviorName) || LINE_BREAKING.test(ref.name)) {
    throw malformed("a name holds a control character", ref);
  }
  return `${STORED_LOG_MARKER} stdout is stored once, in ${behaviorName}'s data ` +
    `${
      JSON.stringify(ref.name)
    } version ${ref.version} (sha256 ${ref.sha256}); ` +
    `read it with: swamp data get ${shellWord(behaviorName)} ` +
    `${shellWord(ref.name)} --version ${ref.version}`;
}

/**
 * the stored log: the reference line, then the stderr section the log kept
 * before references, left out when stderr is empty
 */
export function formatStoredLog(
  ref: ContentRef,
  stderr: string,
  behaviorName: string,
): Uint8Array {
  const header = storedLogHeader(ref, behaviorName);
  return new TextEncoder().encode(
    stderr ? `${header}${STDERR_SEPARATOR}${stderr}` : header,
  );
}

export function formatStoredLogStream(
  ref: ContentRef,
  stderr: string,
  behaviorName: string,
): ReadableStream<Uint8Array> {
  const bytes = formatStoredLog(ref, stderr, behaviorName);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

const encoder = new TextEncoder();
const MARKER_BYTES = encoder.encode(`${STORED_LOG_MARKER} `);
const STDERR_HEADER_BYTES = encoder.encode(STDERR_HEADER);
const STDOUT_HEADER_BYTES = encoder.encode(STDOUT_HEADER);
const STDERR_SEPARATOR_BYTES = encoder.encode(STDERR_SEPARATOR);

function startsWith(bytes: Uint8Array, prefix: Uint8Array, at = 0): boolean {
  if (bytes.length - at < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[at + i] !== prefix[i]) return false;
  }
  return true;
}

/** the stderr bytes a stored log carries after its reference line */
export function storedLogStderr(
  stored: Uint8Array,
  ref?: ContentRef,
): Uint8Array {
  if (!startsWith(stored, MARKER_BYTES)) {
    throw malformed(
      "the stored log does not start with the reference line",
      ref,
    );
  }
  const lineEnd = stored.indexOf(0x0a);
  if (lineEnd === -1) return new Uint8Array();
  const sectionStart = lineEnd + 1;
  if (
    !startsWith(stored, STDERR_HEADER_BYTES, sectionStart) ||
    stored.length === sectionStart + STDERR_HEADER_BYTES.length
  ) {
    throw malformed(
      "the stored log has no stderr section after the reference line",
      ref,
    );
  }
  return stored.subarray(sectionStart + STDERR_HEADER_BYTES.length);
}

/** a stored log, as read with getStoredContent, and who owns it */
export interface ReferencedLog {
  readonly type: ModelType;
  readonly modelId: string;
  readonly tags: Record<string, string>;
  readonly stored: Uint8Array;
}

export type ContentRefReader = Pick<
  UnifiedDataRepository,
  "findByName" | "listVersions" | "streamStored"
>;

export type ContentRefSyncReader = Pick<
  UnifiedDataRepository,
  "findByNameSync" | "listVersionsSync" | "getStoredContentSync"
>;

export interface ResolvedLog {
  readonly ref: ContentRef;
  /** the result version found to hold the referenced bytes */
  readonly resultVersion: number;
  /** what stream() yields in all, from the reference */
  readonly size: number;
  /**
   * `[stdout]\n<stdout>` then `\n[stderr]\n<stderr>`, exactly as the log was
   * written before references; errors at its end when the bytes do not match
   * the reference's size and digest
   */
  stream(): ReadableStream<Uint8Array>;
}

export type ResolveOptions = JsonStringExtractorOptions;

function referencedRef(log: ReferencedLog): ContentRef {
  const ref = readRef(log.tags);
  if (ref === undefined) throw malformed("the log carries no reference");
  if (ref.modelType !== log.type.normalized || ref.modelId !== log.modelId) {
    throw new ContentRefError(
      "cross-model",
      "the log's stdout reference names another behavior's data, which a log may not read",
      ref,
    );
  }
  return ref;
}

type Match = "match" | "other-bytes" | "no";

function matchOf(data: Data | null, ref: ContentRef): Match {
  if (data === null || data.isDeleted || data.id !== ref.dataId) return "no";
  return data.checksum === ref.sha256 ? "match" : "other-bytes";
}

function refuseSensitive(data: Data, ref: ContentRef): void {
  if (Object.hasOwn(data.tags, SENSITIVE_FIELDS_TAG)) {
    throw new ContentRefError(
      "sensitive",
      "the log's stdout reference names data holding sensitive fields, which a log never shows",
      ref,
    );
  }
}

function otherVersions(versions: number[], hint: number): number[] {
  return versions.filter((v) => v !== hint).sort((a, b) => b - a);
}

/** the version holding ref's bytes; the hint first, then newest to oldest */
async function locate(
  repo: ContentRefReader,
  type: ModelType,
  ref: ContentRef,
): Promise<Data> {
  let sawOtherBytes = false;
  const hinted = await repo.findByName(
    type,
    ref.modelId,
    ref.name,
    ref.version,
  );
  const first = matchOf(hinted, ref);
  if (first === "match") return hinted!;
  sawOtherBytes = first === "other-bytes";
  const versions = await repo.listVersions(type, ref.modelId, ref.name);
  for (const version of otherVersions(versions, ref.version)) {
    const data = await repo.findByName(type, ref.modelId, ref.name, version);
    const match = matchOf(data, ref);
    if (match === "match") return data!;
    sawOtherBytes ||= match === "other-bytes";
  }
  throw gone(ref, sawOtherBytes ? "mismatched" : "missing");
}

function locateSync(
  repo: ContentRefSyncReader,
  type: ModelType,
  ref: ContentRef,
): Data {
  let sawOtherBytes = false;
  const hinted = repo.findByNameSync(type, ref.modelId, ref.name, ref.version);
  const first = matchOf(hinted, ref);
  if (first === "match") return hinted!;
  sawOtherBytes = first === "other-bytes";
  const versions = repo.listVersionsSync(type, ref.modelId, ref.name);
  for (const version of otherVersions(versions, ref.version)) {
    const data = repo.findByNameSync(type, ref.modelId, ref.name, version);
    const match = matchOf(data, ref);
    if (match === "match") return data!;
    sawOtherBytes ||= match === "other-bytes";
  }
  throw gone(ref, sawOtherBytes ? "mismatched" : "missing");
}

function corrupt(ref: ContentRef, detail: string, cause?: unknown) {
  return new ContentRefError(
    "corrupt",
    `the log's stdout could not be read from ${ref.name} v${ref.version}: ${detail}`,
    ref,
    { cause },
  );
}

function extractionFailure(ref: ContentRef, error: unknown): unknown {
  return error instanceof JsonStringExtractionError
    ? corrupt(ref, error.message, error)
    : error;
}

/** builds the resolved bytes and checks them against the reference as they pass */
class ResolvedLogAssembler {
  readonly #ref: ContentRef;
  readonly #stderr: Uint8Array;
  readonly #hash = createHash("sha256");
  #size = 0;
  #wroteStdout = false;

  constructor(ref: ContentRef, stderr: Uint8Array) {
    this.#ref = ref;
    this.#stderr = stderr;
  }

  stdout(slices: string[]): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const slice of slices) {
      if (slice.length === 0) continue;
      if (!this.#wroteStdout) {
        this.#wroteStdout = true;
        out.push(this.#count(STDOUT_HEADER_BYTES));
      }
      out.push(this.#count(encoder.encode(slice)));
    }
    return out;
  }

  end(): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (this.#stderr.length > 0) {
      out.push(
        this.#count(
          this.#wroteStdout ? STDERR_SEPARATOR_BYTES : STDERR_HEADER_BYTES,
        ),
        this.#count(this.#stderr),
      );
    }
    if (
      this.#size !== this.#ref.logicalSize ||
      this.#hash.digest("hex") !== this.#ref.logicalSha256
    ) {
      throw corrupt(
        this.#ref,
        "the resolved log does not match the size and digest the reference records",
      );
    }
    return out;
  }

  #count(bytes: Uint8Array): Uint8Array {
    this.#size += bytes.byteLength;
    this.#hash.update(bytes);
    return bytes;
  }
}

/**
 * finds and checks the referenced result before any byte is produced, so a
 * reader can refuse up front; the stream reads the result when pulled
 */
export async function resolveLog(
  log: ReferencedLog,
  repo: ContentRefReader,
  options?: ResolveOptions,
): Promise<ResolvedLog> {
  const ref = referencedRef(log);
  const stderr = storedLogStderr(log.stored, ref);
  const result = await locate(repo, log.type, ref);
  refuseSensitive(result, ref);
  const type = log.type;
  const version = result.version;
  async function* body(): AsyncGenerator<Uint8Array> {
    const assembler = new ResolvedLogAssembler(ref, stderr);
    const extractor = new JsonStringAttributeExtractor(
      SHELL_STDOUT_ATTRIBUTE,
      options,
    );
    try {
      for await (
        const chunk of repo.streamStored(type, ref.modelId, ref.name, version)
      ) {
        yield* assembler.stdout(extractor.push(chunk));
      }
      yield* assembler.stdout(extractor.finish());
    } catch (error) {
      throw extractionFailure(ref, error);
    }
    yield* assembler.end();
  }
  return {
    ref,
    resultVersion: version,
    size: ref.logicalSize,
    stream: () => ReadableStream.from(body()),
  };
}

/** resolveLog for a synchronous reader, holding the whole resolved log */
export function resolveLogSync(
  log: ReferencedLog,
  repo: ContentRefSyncReader,
): Uint8Array {
  const ref = referencedRef(log);
  const stderr = storedLogStderr(log.stored, ref);
  const result = locateSync(repo, log.type, ref);
  refuseSensitive(result, ref);
  const content = repo.getStoredContentSync(
    log.type,
    ref.modelId,
    ref.name,
    result.version,
  );
  if (content === null) throw gone(ref, "missing");
  const assembler = new ResolvedLogAssembler(ref, stderr);
  let parts: Uint8Array[][];
  try {
    const extractor = new JsonStringAttributeExtractor(SHELL_STDOUT_ATTRIBUTE);
    parts = [
      assembler.stdout(extractor.push(content)),
      assembler.stdout(extractor.finish()),
    ];
  } catch (error) {
    throw extractionFailure(ref, error);
  }
  parts.push(assembler.end());
  const out = new Uint8Array(ref.logicalSize);
  let offset = 0;
  for (const part of parts.flat()) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
