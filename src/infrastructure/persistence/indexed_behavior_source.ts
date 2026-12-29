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
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviors,
  WorkspaceBehaviorSource,
} from "../../domain/models/workspace_behavior_source.ts";
import type {
  BehaviorIndexEntry,
  BehaviorIndexOptions,
  BehaviorIndexRow,
} from "./behavior_index.ts";
import {
  DefinitionScanSource,
  listedFileOutcome,
  liveFileReader,
  readListedDefinition,
  scanWorkspace,
} from "./definition_scan_source.ts";
import { checkIndexedFile, IndexHandle } from "./indexed_source_support.ts";
import { isRacyStat } from "./workflow_run_index.ts";

export interface IndexedBehaviorSourceOptions {
  readonly indexPath: string;
  readonly scan?: DefinitionScanSource;
  readonly index?: BehaviorIndexOptions;
  /** read before a file no row answers is read, to store no row for a stat too recent to trust */
  readonly now?: () => number;
  readonly readDefinition?: typeof readListedDefinition;
}

/** a row answers for a listed file only while a stat of the file still matches it */
export class IndexedBehaviorSource
  implements WorkspaceBehaviorSource, Disposable {
  readonly #scan: DefinitionScanSource;
  readonly #now: () => number;
  readonly #readDefinition: typeof readListedDefinition;
  readonly #handle: IndexHandle;
  /** registered folder, resolved, to the real folder this source scanned for it */
  readonly #resolved = new Map<string, string>();

  constructor(options: IndexedBehaviorSourceOptions) {
    this.#scan = options.scan ?? new DefinitionScanSource();
    this.#now = options.now ?? Date.now;
    this.#readDefinition = options.readDefinition ?? readListedDefinition;
    this.#handle = new IndexHandle(options.indexPath, options.index ?? {});
  }

  async summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceBehaviors> {
    const limits = this.#scan.limits;
    const index = this.#handle.open();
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
        const check = await checkIndexedFile(
          file.path,
          rows.get(key),
          limits.maxFileBytes,
        );
        if (check.kind === "hit") {
          answered.add(key);
          hits.push({
            definitionFile: key,
            fingerprint: check.fingerprint,
            summary: check.summary,
          });
          return {
            kind: "summary" as const,
            summary: check.summary,
            bytes: check.bytes,
          };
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
    const target = this.#handle.open();
    if (target === undefined) return result;
    if (realFolder === undefined) {
      this.#handle.write(
        () => target.deleteWorkspace(registered),
        "a missing workspace",
      );
    } else if (result.kind === "scanned") {
      const written = target === index ? fresh : [...hits, ...fresh];
      this.#handle.write(
        () => target.upsert(realFolder, written),
        "new rows",
      );
      const stale = [...rows.keys()].filter((key) => !answered.has(key));
      this.#handle.write(
        () => target.deleteFiles(realFolder, stale),
        "stale rows",
      );
    } else {
      this.#handle.write(
        () => target.deleteWorkspace(realFolder),
        "a skipped workspace",
      );
    }
    return result;
  }

  /**
   * touches no folder, so a hung mount cannot stall it: a folder keeps its rows
   * when a registered path names it or this source resolved one to it
   */
  forgetUnregistered(registered: readonly BehaviorWorkspace[]): void {
    const index = this.#handle.current;
    if (index === undefined) return;
    const kept = new Set<string>();
    for (const workspace of registered) {
      const folder = resolve(workspace.folder);
      kept.add(folder);
      const real = this.#resolved.get(folder);
      if (real !== undefined) kept.add(real);
    }
    for (const folder of index.workspaceFolders()) {
      if (this.#handle.writesHeld) return;
      if (!kept.has(folder)) {
        this.#handle.write(
          () => index.deleteWorkspace(folder),
          "an unregistered workspace",
        );
      }
    }
  }

  [Symbol.dispose](): void {
    this.#handle[Symbol.dispose]();
  }
}
