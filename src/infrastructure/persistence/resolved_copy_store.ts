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
import { join } from "@std/path";
import type {
  ResolvedCopyKey,
  ResolvedCopyStore,
} from "../../domain/data/repositories.ts";
import { getSwampDataDir } from "./paths.ts";

// set high so a normal machine never evicts a copy it still reads; tune later
export const DEFAULT_RESOLVED_COPY_BUDGET_BYTES = 4 * 1024 ** 3;

const COPY_SUFFIX = ".log";
const TEMP_PREFIX = ".tmp-";

/** under SWAMP_HOME (or ~/.swamp), never inside a repository's .swamp or a datastore cache */
export function defaultResolvedCopyRoot(): string {
  return join(getSwampDataDir(), "cache", "resolved-logs");
}

function fileName(key: ResolvedCopyKey): string {
  return createHash("sha256")
    .update(JSON.stringify([
      key.modelType,
      key.modelId,
      key.logDataId,
      key.logVersion,
      key.storedChecksum,
      key.resultSha256,
    ]))
    .digest("hex") + COPY_SUFFIX;
}

interface CopyEntry {
  readonly path: string;
  readonly size: number;
  readonly usedAt: number;
}

export class FileSystemResolvedCopyStore implements ResolvedCopyStore {
  constructor(
    private readonly root: string = defaultResolvedCopyRoot(),
    private readonly budgetBytes: number = DEFAULT_RESOLVED_COPY_BUDGET_BYTES,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async lookup(key: ResolvedCopyKey): Promise<string | null> {
    const path = join(this.root, fileName(key));
    try {
      const now = this.now();
      await Deno.utime(path, now, now);
      return path;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  }

  async put(
    key: ResolvedCopyKey,
    content: ReadableStream<Uint8Array>,
    expected: { readonly size: number; readonly sha256: string },
  ): Promise<string> {
    await Deno.mkdir(this.root, { recursive: true });
    const path = join(this.root, fileName(key));
    const temp = join(
      this.root,
      `${TEMP_PREFIX}${crypto.randomUUID()}${COPY_SUFFIX}`,
    );
    const hash = createHash("sha256");
    let size = 0;
    const file = await Deno.open(temp, { write: true, createNew: true });
    try {
      try {
        for await (const chunk of content) {
          hash.update(chunk);
          size += chunk.byteLength;
          let written = 0;
          while (written < chunk.byteLength) {
            written += await file.write(chunk.subarray(written));
          }
        }
      } finally {
        file.close();
      }
      const sha256 = hash.digest("hex");
      if (size !== expected.size || sha256 !== expected.sha256) {
        throw new Error(
          `the resolved log is ${size} bytes with sha256 ${sha256}, not the ` +
            `${expected.size} bytes with sha256 ${expected.sha256} expected`,
        );
      }
      const now = this.now();
      await Deno.utime(temp, now, now);
      await Deno.rename(temp, path);
    } catch (error) {
      await Deno.remove(temp).catch(() => {});
      throw error;
    }
    await this.evict(path);
    return path;
  }

  async remove(key: ResolvedCopyKey): Promise<void> {
    try {
      await Deno.remove(join(this.root, fileName(key)));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  /** oldest-used first until the store fits its budget; the kept copy is never removed */
  private async evict(keep: string): Promise<void> {
    const entries: CopyEntry[] = [];
    let total = 0;
    for await (const entry of Deno.readDir(this.root)) {
      if (!entry.isFile || !entry.name.endsWith(COPY_SUFFIX)) continue;
      if (entry.name.startsWith(TEMP_PREFIX)) continue;
      const path = join(this.root, entry.name);
      try {
        const stat = await Deno.stat(path);
        entries.push({
          path,
          size: stat.size,
          usedAt: stat.mtime?.getTime() ?? 0,
        });
        total += stat.size;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    if (total <= this.budgetBytes) return;
    entries.sort((a, b) => a.usedAt - b.usedAt);
    for (const entry of entries) {
      if (total <= this.budgetBytes) break;
      if (entry.path === keep) continue;
      try {
        await Deno.remove(entry.path);
        total -= entry.size;
      } catch (error) {
        // another process evicted or is reading it; the next put retries
        if (!(error instanceof Deno.errors.NotFound)) continue;
        total -= entry.size;
      }
    }
  }
}
