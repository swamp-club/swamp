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
import { PieceMasker } from "../secrets/piece_masker.ts";
import { SecretPattern } from "../secrets/secret_pattern.ts";
import type { SecretRedactor } from "../secrets/secret_redactor.ts";
import { maskedJsonText } from "./json_text_mask.ts";

/** up to this size a file is masked whole, which JSON needs */
export const MASKED_WHOLE_BYTES = 16 * 1024 * 1024;
/** in a larger file, more held back for one secret than this masks the rest */
const MAX_HELD_UNITS = 16 * 1024 * 1024;
/** shorter values turn up in binary files by chance */
const BINARY_SECRET_MIN_LENGTH = 8;

export interface FileSource {
  readonly size: number;
  /** the content from its start, in pieces; each call reads it again */
  pieces(): AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export interface FileSink {
  write(bytes: Uint8Array): Promise<void> | void;
}

export type FileMaskingOutcome =
  /** no marked secret in it */
  | "clean"
  | "masked"
  /** masked from some place to its end */
  | "cut short"
  /** masked, and may no longer be the JSON it looks like */
  | "json may break"
  /** a binary file that holds a secret, and is left as it is */
  | "binary";

/**
 * masks the stored secrets in a file as records have them masked. What is to be
 * stored goes to the sink, which is opened only when it is not the same bytes
 */
export async function maskFile(
  source: FileSource,
  redactor: SecretRedactor,
  openSink: () => Promise<FileSink>,
  limits: { readonly whole: number; readonly held: number } = {
    whole: MASKED_WHOLE_BYTES,
    held: MAX_HELD_UNITS,
  },
): Promise<FileMaskingOutcome> {
  if (!await isText(source)) {
    return await holdsSecretBytes(source, redactor) ? "binary" : "clean";
  }
  return source.size <= limits.whole
    ? await maskWhole(source, redactor, openSink)
    : await maskInPieces(source, redactor, openSink, limits.held);
}

const textDecoder = () =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function isText(source: FileSource): Promise<boolean> {
  const decoder = textDecoder();
  try {
    for await (const piece of source.pieces()) {
      if (piece.includes(0)) return false;
      decoder.decode(piece, { stream: true });
    }
    decoder.decode();
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

async function maskWhole(
  source: FileSource,
  redactor: SecretRedactor,
  openSink: () => Promise<FileSink>,
): Promise<FileMaskingOutcome> {
  const decoder = textDecoder();
  let text = "";
  for await (const piece of source.pieces()) {
    text += decoder.decode(piece, { stream: true });
  }
  text += decoder.decode();
  const masked = maskedJsonText(text, redactor) ?? redactor.redactStored(text);
  if (masked === text) return "clean";
  await (await openSink()).write(new TextEncoder().encode(masked));
  return isJson(text) && !isJson(masked) ? "json may break" : "masked";
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text.replace(/^\ufeff/, ""));
    return true;
  } catch {
    return false;
  }
}

async function maskInPieces(
  source: FileSource,
  redactor: SecretRedactor,
  openSink: () => Promise<FileSink>,
  maxHeldUnits: number,
): Promise<FileMaskingOutcome> {
  const decoder = textDecoder();
  const encoder = new TextEncoder();
  const masker = redactor.storedPieces(maxHeldUnits);
  let sink: FileSink | undefined;
  let same = 0;
  let looksLikeJson: boolean | undefined;
  const pass = async (text: string) => {
    const bytes = encoder.encode(text);
    if (!masker.found) {
      same += bytes.length;
      return;
    }
    if (sink === undefined) {
      sink = await openSink();
      await copyStart(source, same, sink);
    }
    await sink.write(bytes);
  };
  for await (const piece of source.pieces()) {
    const text = decoder.decode(piece, { stream: true });
    looksLikeJson ??= /\S/.test(text)
      ? /^\ufeff?\s*[[{]/.test(text)
      : undefined;
    await pass(masker.push(text));
  }
  await pass(masker.push(decoder.decode()) + masker.end());
  if (sink === undefined) return "clean";
  return masker.cutShort
    ? "cut short"
    : looksLikeJson
    ? "json may break"
    : "masked";
}

async function copyStart(
  source: FileSource,
  length: number,
  sink: FileSink,
): Promise<void> {
  let left = length;
  if (left === 0) return;
  for await (const piece of source.pieces()) {
    const part = piece.subarray(0, left);
    await sink.write(part);
    left -= part.length;
    if (left === 0) return;
  }
}

/**
 * whether a file that is no UTF-8 text holds a secret. Zero bytes are passed
 * over, so one of plain letters is found in UTF-16 too
 */
async function holdsSecretBytes(
  source: FileSource,
  redactor: SecretRedactor,
): Promise<boolean> {
  const secrets = redactor.storedValues
    .filter((value) => value.length >= BINARY_SECRET_MIN_LENGTH)
    .map((value) =>
      new SecretPattern(bytesAsText(new TextEncoder().encode(value)))
    );
  if (secrets.length === 0) return false;
  const finder = new PieceMasker(secrets, undefined, MAX_HELD_UNITS);
  for await (const piece of source.pieces()) {
    finder.push(bytesAsText(piece));
    if (finder.found) return true;
  }
  finder.end();
  return finder.found;
}

/** one character for each byte that is not zero */
function bytesAsText(bytes: Uint8Array): string {
  let text = "";
  for (let from = 0; from < bytes.length; from += 0x2000) {
    text += String.fromCharCode(...bytes.subarray(from, from + 0x2000));
  }
  return text.replaceAll("\0", "");
}
