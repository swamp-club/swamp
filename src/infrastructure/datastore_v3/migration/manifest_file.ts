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

import { Utf8DecoderStream } from "../../../domain/utf8_stream_decoder.ts";
import { TextLineStream } from "@std/streams";
import { markErrorPaths } from "../../../domain/errors.ts";
import {
  V2Manifest,
  type V2ManifestEntry,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";

const MANIFEST_FORMAT = 2;
/** entries per write: a production manifest is far past one string's limit */
const LINES_PER_WRITE = 2_000;

/**
 * one entry per line after a header naming the count, so neither side builds
 * the whole manifest as one string; a short file refuses on read
 */
export async function writeManifestFile(
  path: string,
  manifest: V2Manifest,
): Promise<void> {
  const entries = manifest.entries();
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  const file = await Deno.open(tmp, { write: true, createNew: true });
  const encoder = new TextEncoder();
  const write = async (text: string) => {
    const bytes = encoder.encode(text);
    for (let at = 0; at < bytes.length;) {
      at += await file.write(bytes.subarray(at));
    }
  };
  try {
    await write(
      JSON.stringify({ v: MANIFEST_FORMAT, entries: entries.length }) + "\n",
    );
    for (let at = 0; at < entries.length; at += LINES_PER_WRITE) {
      let chunk = "";
      for (const entry of entries.slice(at, at + LINES_PER_WRITE)) {
        chunk += JSON.stringify(entry) + "\n";
      }
      await write(chunk);
    }
    await file.sync();
  } finally {
    file.close();
  }
  await Deno.rename(tmp, path);
}

export async function readManifestFile(path: string): Promise<V2Manifest> {
  const file = await Deno.open(path, { read: true });
  const lines = file.readable
    .pipeThrough(new Utf8DecoderStream())
    .pipeThrough(new TextLineStream());
  let expected: number | undefined;
  const entries: V2ManifestEntry[] = [];
  for await (const line of lines) {
    if (line.length === 0) continue;
    if (expected === undefined) {
      const header = JSON.parse(line) as { v?: unknown; entries?: unknown };
      if (header.v !== MANIFEST_FORMAT || typeof header.entries !== "number") {
        throw markErrorPaths(
          new Error(`${path} is not a migration manifest`),
          [path],
        );
      }
      expected = header.entries;
      continue;
    }
    entries.push(JSON.parse(line) as V2ManifestEntry);
  }
  if (expected === undefined || entries.length !== expected) {
    throw markErrorPaths(
      new Error(
        `${path} is cut short: ${entries.length} of ${expected ?? "?"} entries`,
      ),
      [path],
    );
  }
  return V2Manifest.fromEntries(entries);
}
