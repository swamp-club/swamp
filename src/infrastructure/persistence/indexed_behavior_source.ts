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

import { relative, resolve } from "@std/path";
import { getLogger } from "@logtape/logtape";
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviors,
  WorkspaceBehaviorSource,
} from "../../domain/models/workspace_behavior_source.ts";
import {
  BehaviorIndex,
  type BehaviorIndexEntry,
  type BehaviorIndexOptions,
  type BehaviorIndexRow,
  type BehaviorIndexWrite,
} from "./behavior_index.ts";
import {
  DefinitionScanSource,
  type ListedFileOutcome,
  listedFileOutcome,
  liveFileReader,
  readListedDefinition,
  scanWorkspace,
  statListedFile,
} from "./definition_scan_source.ts";
import {
  fingerprintMatches,
  isRacyStat,
  type RecordFingerprint,
} from "./workflow_run_index.ts";

const logger = getLogger(["behavior-index", "source"]);

export interface IndexedBehaviorSourceOptions {
  readonly indexPath: string;
  readonly scan?: DefinitionScanSource;
  readonly index?: BehaviorIndexOptions;
  /** read before a file no row answers is read, to store no row for a stat too recent to trust */
  readonly now?: () => number;
  readonly readDefinition?: typeof readListedDefinition;
}

type RowCheck =
  | {
    readonly kind: "hit";
    readonly outcome: ListedFileOutcome & { readonly kind: "summary" };
    readonly fingerprint: RecordFingerprint;
  }
  | { readonly kind: "miss"; readonly cacheable: boolean };

/** a row answers for a listed file only while a stat of the file still matches it */
export class IndexedBehaviorSource
  implements WorkspaceBehaviorSource, Disposable {
  readonly #indexPath: string;
  readonly #scan: DefinitionScanSource;
  readonly #indexOptions: BehaviorIndexOptions;
  readonly #now: () => number;
  readonly #readDefinition: typeof readListedDefinition;
  #index: BehaviorIndex | undefined;
  #opens = 0;
  #disposed = false;
  // SQLite waits out its busy timeout on the event loop, so one busy write
  // stops writing for the rest of the search instead of costing it per workspace
  #writesHeld = false;
  /** registered folder, resolved, to the real folder this source scanned for it */
  readonly #resolved = new Map<string, string>();

  constructor(options: IndexedBehaviorSourceOptions) {
    this.#indexPath = options.indexPath;
    this.#scan = options.scan ?? new DefinitionScanSource();
    this.#indexOptions = options.index ?? {};
    this.#now = options.now ?? Date.now;
    this.#readDefinition = options.readDefinition ?? readListedDefinition;
  }

  // the first open, and one reopen after an operation healed the file and
  // closed it, as the index expects of its caller
  #openIndex(): BehaviorIndex | undefined {
    if (this.#disposed) return undefined;
    if (this.#index?.isOpen) return this.#index;
    if (this.#opens >= 2 || (this.#opens === 1 && !this.#index)) {
      return undefined;
    }
    this.#opens++;
    const opened = BehaviorIndex.open(this.#indexPath, this.#indexOptions);
    if (opened.status === "open") {
      this.#index = opened.index;
      return opened.index;
    }
    logger.debug`Searching live: behavior index unavailable (${opened.reason})`;
    this.#index = undefined;
    return undefined;
  }

  async summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceBehaviors> {
    const limits = this.#scan.limits;
    const index = this.#openIndex();
    if (index === undefined) {
      const scan = await scanWorkspace(
        workspace,
        limits,
        (scanned) =>
          liveFileReader(scanned, limits.maxFileBytes, this.#readDefinition),
        signal,
      );
      return scan.result;
    }

    let rows = new Map<string, BehaviorIndexRow>();
    const answered = new Set<string>();
    const hits: BehaviorIndexEntry[] = [];
    const fresh: BehaviorIndexEntry[] = [];

    const scan = await scanWorkspace(workspace, limits, (scanned) => {
      rows = index.rowsFor(scanned);
      return async (file) => {
        const key = relative(scanned.folder, file.path);
        const check = await this.#check(
          file.path,
          rows.get(key),
          limits.maxFileBytes,
        );
        if (check.kind === "hit") {
          answered.add(key);
          hits.push({
            definitionFile: key,
            fingerprint: check.fingerprint,
            summary: check.outcome.summary,
          });
          return check.outcome;
        }
        const statAt = this.#now();
        const read = await this.#readDefinition(
          file,
          scanned.folder,
          limits.maxFileBytes,
        );
        const outcome = listedFileOutcome(read, scanned);
        if (
          check.cacheable && outcome.kind === "summary" &&
          read.fingerprint !== undefined &&
          !isRacyStat(read.fingerprint, statAt)
        ) {
          answered.add(key);
          fresh.push({
            definitionFile: key,
            fingerprint: read.fingerprint,
            summary: outcome.summary,
          });
        }
        return outcome;
      };
    }, signal);

    // a stopped scan saw only part of the folder, so it must not change rows
    if (scan.result.kind === "stopped") return scan.result;
    const { result, realFolder } = scan;
    const registered = resolve(workspace.folder);
    if (realFolder !== undefined) this.#resolved.set(registered, realFolder);
    // every entry was checked against its file, not the index, so a file
    // reopened after a heal during the scan gets the hits as well
    const target = this.#openIndex();
    if (target === undefined) return result;
    if (realFolder === undefined) {
      this.#write(
        () => target.deleteWorkspace(registered),
        "a missing workspace",
      );
    } else if (result.kind === "scanned") {
      const written = target === index ? fresh : [...hits, ...fresh];
      this.#write(() => target.upsert(realFolder, written), "new rows");
      const stale = [...rows.keys()].filter((key) => !answered.has(key));
      this.#write(() => target.deleteFiles(realFolder, stale), "stale rows");
    } else {
      this.#write(
        () => target.deleteWorkspace(realFolder),
        "a skipped workspace",
      );
    }
    return result;
  }

  /** any error is a miss that writes no row, so the read meets it as the live scan does */
  async #check(
    path: string,
    row: BehaviorIndexRow | undefined,
    maxFileBytes: number,
  ): Promise<RowCheck> {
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
        outcome: { kind: "summary", summary: row.summary, bytes: stat.size },
        fingerprint: stat.fingerprint,
      };
    } catch {
      return { kind: "miss", cacheable: false };
    }
  }

  /**
   * touches no folder, so a hung mount cannot stall it: a folder keeps its rows
   * when a registered path names it or this source resolved one to it
   */
  forgetUnregistered(registered: readonly BehaviorWorkspace[]): void {
    const index = this.#index;
    if (this.#disposed || !index?.isOpen) return;
    const kept = new Set<string>();
    for (const workspace of registered) {
      const folder = resolve(workspace.folder);
      kept.add(folder);
      const real = this.#resolved.get(folder);
      if (real !== undefined) kept.add(real);
    }
    for (const folder of index.workspaceFolders()) {
      if (this.#writesHeld) return;
      if (!kept.has(folder)) {
        this.#write(
          () => index.deleteWorkspace(folder),
          "an unregistered workspace",
        );
      }
    }
  }

  #write(write: () => BehaviorIndexWrite, what: string): void {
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
