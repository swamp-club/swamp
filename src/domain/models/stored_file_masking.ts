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
import { dirname, join } from "@std/path";
import { markErrorPaths } from "../errors.ts";
import type { SecretRedactor } from "../secrets/secret_redactor.ts";
import {
  type FileMaskingOutcome,
  type FileSink,
  type FileSource,
  maskFile,
} from "./file_masking.ts";

const PIECE_BYTES = 1024 * 1024;

/** how a run's marked secrets are kept out of the files its method writes */
export interface FileMasking {
  /** asked at each save, as a run can learn secrets after it opened a file */
  redactor(): SecretRedactor | undefined;
}

export interface MaskedFile {
  readonly path: string;
  readonly size: number;
  readonly checksum: string;
}

/** a file that could not be checked for secrets, and so was not saved */
export class FileMaskingError extends Error {
  constructor(readonly fileName: string, path: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `File '${fileName}' could not be checked for values marked sensitive, so it was not saved: ${reason}`,
      { cause },
    );
    this.name = "FileMaskingError";
    markErrorPaths(this, [path, dirname(path)]);
  }
}

/** what happens to content that is to be stored, without storing anything */
export function fileMaskingOutcome(
  source: FileSource,
  redactor: SecretRedactor,
): Promise<FileMaskingOutcome> {
  return maskFile(
    source,
    redactor,
    () => Promise.resolve({ write: () => {} }),
  );
}

export async function maskedContent(
  content: Uint8Array,
  redactor: SecretRedactor,
): Promise<{ outcome: FileMaskingOutcome; content: Uint8Array }> {
  const parts: Uint8Array[] = [];
  let opened = false;
  const outcome = await maskFile(contentSource(content), redactor, () => {
    opened = true;
    return Promise.resolve({
      // the part can be a view of content, which its caller may go on using
      write: (bytes) => void parts.push(bytes.slice()),
    });
  });
  return {
    outcome,
    content: opened
      ? new Uint8Array(
        await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer(),
      )
      : content,
  };
}

export function contentSource(content: Uint8Array): FileSource {
  return {
    size: content.length,
    *pieces() {
      for (let at = 0; at < content.length; at += PIECE_BYTES) {
        yield content.subarray(at, at + PIECE_BYTES);
      }
    },
  };
}

export async function fileSource(path: string): Promise<FileSource> {
  return {
    size: (await Deno.stat(path)).size,
    async *pieces() {
      const file = await Deno.open(path);
      try {
        const buffer = new Uint8Array(PIECE_BYTES);
        for (
          let read = await file.read(buffer);
          read !== null;
          read = await file.read(buffer)
        ) yield buffer.subarray(0, read);
      } finally {
        file.close();
      }
    },
  };
}

/**
 * a masked copy beside the file, synced on its own handle and with the file's
 * permissions; none when the file is stored as it is. Its name marks it as
 * temporary, so no datastore uploads it
 */
export async function maskedCopyOf(
  path: string,
  redactor: SecretRedactor,
  sync?: (file: Deno.FsFile, temp: string) => Promise<void>,
): Promise<{ outcome: FileMaskingOutcome; copy?: MaskedFile }> {
  const temp = join(dirname(path), `.${crypto.randomUUID()}.tmp`);
  const hash = createHash("sha256");
  let size = 0;
  let file: Deno.FsFile | undefined;
  try {
    let outcome: FileMaskingOutcome;
    try {
      outcome = await maskFile(
        await fileSource(path),
        redactor,
        async (): Promise<FileSink> => {
          const opened = await Deno.open(temp, {
            write: true,
            createNew: true,
          });
          file = opened;
          return {
            write: async (bytes) => {
              hash.update(bytes);
              size += bytes.length;
              for (let at = 0; at < bytes.length;) {
                at += await opened.write(bytes.subarray(at));
              }
            },
          };
        },
      );
      if (file) await sync?.(file, temp);
    } finally {
      file?.close();
    }
    if (!file) return { outcome };
    if (Deno.build.os !== "windows") {
      const { mode } = await Deno.stat(path);
      if (mode !== null) await Deno.chmod(temp, mode & 0o777);
    }
    return {
      outcome,
      copy: { path: temp, size, checksum: hash.digest("hex") },
    };
  } catch (error) {
    await Deno.remove(temp).catch(() => {});
    throw error;
  }
}

/** Windows renames nothing over a read-only file, so that is lifted and put back */
export async function replaceWithCopy(
  copy: MaskedFile,
  path: string,
): Promise<void> {
  try {
    const wasReadOnly = Deno.build.os === "windows" &&
      (((await Deno.stat(path)).mode ?? 0o666) & 0o222) === 0;
    if (wasReadOnly) await Deno.chmod(path, 0o666);
    await Deno.rename(copy.path, path);
    if (wasReadOnly) await Deno.chmod(path, 0o444);
  } catch (error) {
    await Deno.remove(copy.path).catch(() => {});
    throw error;
  }
}

/** what a run is told of a file that held a secret; nothing of a clean one */
export function fileMaskingWarning(
  name: string,
  outcome: FileMaskingOutcome,
  keepsSecrets: boolean,
): string | undefined {
  if (outcome === "clean") return undefined;
  if (keepsSecrets) {
    return `File '${name}' stores a value marked sensitive in clear, because it sets \`maskSecrets: false\`.`;
  }
  if (outcome === "binary") {
    return `File '${name}' stores a value marked sensitive in clear: it is not UTF-8 text, so it was left as it is. Do not write the value to the file.`;
  }
  const advice =
    "Do not write the value to the file. If a later step must read it there, set `maskSecrets: false` on that file in the extension.";
  const masked =
    `File '${name}' held a value marked sensitive, stored as \`***\`.`;
  if (outcome === "cut short") {
    return `${masked} Everything after the place where one may begin was replaced too, as it could not be told where it ends. ${advice}`;
  }
  if (outcome === "json may break") {
    return `${masked} It may no longer be valid JSON. ${advice}`;
  }
  return `${masked} ${advice}`;
}
