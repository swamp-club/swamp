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

import { getLogger } from "@logtape/logtape";
import {
  BehaviorIndex,
  type BehaviorIndexOptions,
  type BehaviorIndexWrite,
} from "./behavior_index.ts";
import { statListedFile } from "./definition_scan_source.ts";
import {
  fingerprintMatches,
  type RecordFingerprint,
} from "./workflow_run_index.ts";

const logger = getLogger(["behavior-index", "source"]);

export type IndexedFileCheck<S> =
  | {
    readonly kind: "hit";
    readonly summary: S;
    readonly bytes: number;
    readonly fingerprint: RecordFingerprint;
  }
  | { readonly kind: "miss"; readonly cacheable: boolean };

/**
 * a row answers for a listed file only while a stat of the file still matches
 * it; any error is a miss that writes no row, so the read meets it as the live
 * scan does
 */
export async function checkIndexedFile<S>(
  path: string,
  row: { readonly fingerprint: unknown; readonly summary: S } | undefined,
  maxFileBytes: number,
): Promise<IndexedFileCheck<S>> {
  try {
    // the real folder is canonical, so only a link, or a folder above the
    // file swapped for one, resolves elsewhere; such a file is always read
    if (await Deno.realPath(path) !== path) {
      return { kind: "miss", cacheable: false };
    }
    if (row === undefined) return { kind: "miss", cacheable: true };
    const stat = await statListedFile(path);
    if (
      !stat.isFile || stat.size > maxFileBytes ||
      stat.fingerprint === undefined ||
      !fingerprintMatches(row.fingerprint, stat.fingerprint)
    ) {
      return { kind: "miss", cacheable: true };
    }
    return {
      kind: "hit",
      summary: row.summary,
      bytes: stat.size,
      fingerprint: stat.fingerprint,
    };
  } catch {
    return { kind: "miss", cacheable: false };
  }
}

/** one search's handle on the index, shared by the sources that read through it */
export class IndexHandle implements Disposable {
  readonly #indexPath: string;
  readonly #options: BehaviorIndexOptions;
  #index: BehaviorIndex | undefined;
  #opens = 0;
  #disposed = false;
  // SQLite waits out its busy timeout on the event loop, so one busy write
  // stops writing for the rest of the search instead of costing it per workspace
  #writesHeld = false;

  constructor(indexPath: string, options: BehaviorIndexOptions = {}) {
    this.#indexPath = indexPath;
    this.#options = options;
  }

  get writesHeld(): boolean {
    return this.#writesHeld;
  }

  /** the open index, without opening one; undefined once disposed */
  get current(): BehaviorIndex | undefined {
    if (this.#disposed || !this.#index?.isOpen) return undefined;
    return this.#index;
  }

  // the first open, and one reopen after an operation healed the file and
  // closed it, as the index expects of its caller
  open(): BehaviorIndex | undefined {
    if (this.#disposed) return undefined;
    if (this.#index?.isOpen) return this.#index;
    if (this.#opens >= 2 || (this.#opens === 1 && !this.#index)) {
      return undefined;
    }
    this.#opens++;
    const opened = BehaviorIndex.open(this.#indexPath, this.#options);
    if (opened.status === "open") {
      this.#index = opened.index;
      return opened.index;
    }
    logger.debug`Searching live: behavior index unavailable (${opened.reason})`;
    this.#index = undefined;
    return undefined;
  }

  write(write: () => BehaviorIndexWrite, what: string): void {
    if (this.#writesHeld) return;
    const result = write();
    if (result.written) return;
    logger.debug`Behavior index dropped ${what} (${result.reason})`;
    if (result.reason === "busy") this.#writesHeld = true;
  }

  [Symbol.dispose](): void {
    this.#disposed = true;
    this.#index?.close();
    this.#index = undefined;
  }
}
