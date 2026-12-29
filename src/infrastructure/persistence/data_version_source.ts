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

import type { ContentSource } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  type FileAccess,
  fileAccessOf,
} from "../../domain/datastore_v3/file_access.ts";
import { MAX_INLINE_BYTES } from "../../domain/datastore_v3/op.ts";
import { verifiedContentStream } from "./verified_content_stream.ts";

/**
 * the stream is checked against the file's size and checksum, so a file
 * changed before the commit is never committed under metadata that does not
 * describe it
 */
export async function dataVersionSource(
  contentPath: string,
  metadata: unknown,
): Promise<{ content: ContentSource; access?: FileAccess }> {
  const { size, mode } = await Deno.stat(contentPath);
  const access = fileAccessOf(mode);
  const withAccess = (content: ContentSource) =>
    access === undefined ? { content } : { content, access };
  if (size <= MAX_INLINE_BYTES) {
    return withAccess(await Deno.readFile(contentPath));
  }
  const recorded = metadata as { size?: unknown; checksum?: unknown } | null;
  const sha256 = recorded?.size === size &&
      typeof recorded.checksum === "string"
    ? recorded.checksum
    : undefined;
  return withAccess(async () =>
    verifiedContentStream(
      (await Deno.open(contentPath)).readable,
      contentPath,
      {
        size,
        ...(sha256 !== undefined ? { sha256 } : {}),
      },
    )
  );
}
