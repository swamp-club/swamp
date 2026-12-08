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

import { join } from "@std/path";
import {
  LONG_TEXT_SOURCE,
  longTextSerializationError,
  type LongTextSource,
} from "../../domain/models/long_text_source.ts";
import { removeAbandonedTempFiles } from "../persistence/abandoned_temp_files.ts";
import { Utf8StreamDecoder } from "./utf8_stream_decoder.ts";

export const STDOUT_SPOOL_PREFIX = "swamp-stdout-";

/** V8's longest string on 64-bit hosts, in UTF-16 units */
export const MAX_STRING_UNITS = 2 ** 29 - 24;

/** what TextDecoder throws for a decode longer than MAX_STRING_UNITS */
export const DECODE_TOO_LONG_MESSAGE =
  "Cannot allocate String from UTF-16: buffer exceeds maximum length.";

const DECODE_PIECE_BYTES = 1024 * 1024;
const READ_BYTES = 64 * 1024;

/** Windows cannot remove an open file, so there it is closed first, then removed */
export function unlinksWhileOpen(os: typeof Deno.build.os): boolean {
  return os !== "windows";
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * the decoded text of the bytes spooled, as one TextDecoder streaming over them
 * with no flush, so a sequence cut off at the end is dropped, as the whole decode drops it
 */
export class SpooledStdout implements LongTextSource, AsyncDisposable {
  readonly [LONG_TEXT_SOURCE] = true as const;
  #file: Deno.FsFile | undefined;

  constructor(
    file: Deno.FsFile,
    private readonly path: string,
    readonly byteLength: number,
    readonly units: number,
    private readonly os: typeof Deno.build.os,
  ) {
    this.#file = file;
  }

  *textSlices(units: number): Generator<string> {
    const file = this.#file;
    if (file === undefined) {
      throw new Error("The spooled output was already removed.");
    }
    // two units, so a slice ending on a high surrogate still moves forward
    const sliceUnits = Math.max(2, units);
    const buffer = new Uint8Array(READ_BYTES);
    const decoder = new Utf8StreamDecoder();
    let remaining = this.units;
    let position = 0;
    let pending = "";
    while (remaining > 0) {
      // each pass seeks, so two readers of one spool never share a position
      file.seekSync(position, Deno.SeekMode.Start);
      const read = file.readSync(buffer) ?? 0;
      const eof = read === 0;
      if (!eof) {
        position += read;
        pending += decoder.decode(buffer.subarray(0, read));
      }
      let offset = 0;
      while (
        remaining > 0 &&
        (pending.length - offset >= sliceUnits ||
          (eof && offset < pending.length))
      ) {
        let end = Math.min(pending.length, offset + sliceUnits);
        if (
          end < pending.length && isHighSurrogate(pending.charCodeAt(end - 1))
        ) {
          end--;
        }
        // the units counted leave out the LF ending the output
        end = Math.min(end, offset + remaining);
        yield pending.slice(offset, end);
        remaining -= end - offset;
        offset = end;
      }
      pending = pending.slice(offset);
      if (eof) break;
    }
  }

  toJSON(): never {
    throw longTextSerializationError();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    const file = this.#file;
    if (file === undefined) return;
    this.#file = undefined;
    try {
      file.close();
    } catch { /* already closed */ }
    if (!unlinksWhileOpen(this.os)) await removeQuietly(this.path);
  }
}

export interface StdoutSpoolOptions {
  readonly dir: string;
  readonly maxUnits?: number;
  readonly os?: typeof Deno.build.os;
  readonly open?: (
    path: string,
    options: Deno.OpenOptions,
  ) => Promise<Deno.FsFile>;
}

/** appends decoded-to-be bytes to an owner-only file, counting their text */
export class StdoutSpoolWriter {
  #bytes = 0;
  #units = 0;
  #endsWithLf = false;
  #tooLong = false;
  #closed = false;
  readonly #decoder = new Utf8StreamDecoder();

  private constructor(
    private readonly file: Deno.FsFile,
    private readonly path: string,
    private readonly maxUnits: number,
    private readonly os: typeof Deno.build.os,
  ) {}

  static async create(options: StdoutSpoolOptions): Promise<StdoutSpoolWriter> {
    const os = options.os ?? Deno.build.os;
    await Deno.mkdir(options.dir, { recursive: true, mode: 0o700 });
    // only a Windows spool can outlive a crash
    if (!unlinksWhileOpen(os)) {
      await removeAbandonedTempFiles(options.dir, STDOUT_SPOOL_PREFIX);
    }
    const path = join(
      options.dir,
      `${STDOUT_SPOOL_PREFIX}${crypto.randomUUID()}`,
    );
    const file = await (options.open ?? Deno.open)(path, {
      read: true,
      write: true,
      createNew: true,
      mode: 0o600,
    });
    if (unlinksWhileOpen(os)) {
      try {
        await Deno.remove(path);
      } catch (error) {
        file.close();
        await removeQuietly(path);
        throw error;
      }
    }
    return new StdoutSpoolWriter(
      file,
      path,
      options.maxUnits ?? MAX_STRING_UNITS,
      os,
    );
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#tooLong || bytes.length === 0) return;
    for (let at = 0; at < bytes.length; at += DECODE_PIECE_BYTES) {
      const text = this.#decoder.decode(
        bytes.subarray(at, at + DECODE_PIECE_BYTES),
      );
      if (text.length > 0) {
        this.#units += text.length;
        this.#endsWithLf = text.endsWith("\n");
      }
    }
    // the decode would throw, so nothing past it is worth the disk
    if (this.#units > this.maxUnits) {
      this.#tooLong = true;
      return;
    }
    let written = 0;
    while (written < bytes.length) {
      written += await this.file.write(bytes.subarray(written));
    }
    this.#bytes += bytes.length;
  }

  /** throws what decoding the whole output as one string would */
  async finish(): Promise<SpooledStdout> {
    if (this.#tooLong) {
      await this.discard();
      throw new TypeError(DECODE_TOO_LONG_MESSAGE);
    }
    this.#closed = true;
    // the LF ending the output is dropped, as joining its lines drops it
    const units = this.#endsWithLf ? this.#units - 1 : this.#units;
    return new SpooledStdout(this.file, this.path, this.#bytes, units, this.os);
  }

  /** the bytes every completed write stored, read back; the spool is then discarded */
  async recover(): Promise<Uint8Array> {
    try {
      const bytes = new Uint8Array(this.#bytes);
      await this.file.seek(0, Deno.SeekMode.Start);
      let read = 0;
      while (read < bytes.length) {
        const n = await this.file.read(bytes.subarray(read));
        if (n === null) {
          throw new Error("The stdout spool ended before its written bytes.");
        }
        read += n;
      }
      return bytes;
    } finally {
      await this.discard();
    }
  }

  async discard(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.file.close();
    } catch { /* already closed */ }
    if (!unlinksWhileOpen(this.os)) await removeQuietly(this.path);
  }
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}
