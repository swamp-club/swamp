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
  WorkspaceWorkflows,
  WorkspaceWorkflowSource,
} from "../../domain/workflows/workspace_workflow_source.ts";
import type {
  BehaviorIndexOptions,
  WorkflowIndexEntry,
  WorkflowIndexRow,
} from "./behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  listedWorkflowOutcome,
  liveFileReader,
  readListedWorkflow,
  scanWorkspace,
} from "./definition_scan_source.ts";
import { checkIndexedFile, IndexHandle } from "./indexed_source_support.ts";
import { isRacyStat } from "./workflow_run_index.ts";

export interface IndexedWorkflowSourceOptions {
  readonly indexPath: string;
  readonly limits?: DefinitionScanLimits;
  readonly index?: BehaviorIndexOptions;
  /** read before a file no row answers is read, to store no row for a stat too recent to trust */
  readonly now?: () => number;
  readonly readWorkflow?: typeof readListedWorkflow;
}

/** a row answers for a listed file only while a stat of the file still matches it */
export class IndexedWorkflowSource
  implements WorkspaceWorkflowSource, Disposable {
  readonly #limits: DefinitionScanLimits;
  readonly #now: () => number;
  readonly #readWorkflow: typeof readListedWorkflow;
  readonly #handle: IndexHandle;
  /** registered folder, resolved, to the real folder this source scanned for it */
  readonly #resolved = new Map<string, string>();

  constructor(options: IndexedWorkflowSourceOptions) {
    this.#limits = options.limits ?? DEFAULT_DEFINITION_SCAN_LIMITS;
    this.#now = options.now ?? Date.now;
    this.#readWorkflow = options.readWorkflow ?? readListedWorkflow;
    this.#handle = new IndexHandle(options.indexPath, options.index ?? {});
  }

  async summaries(
    workspace: BehaviorWorkspace,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorkflows> {
    const limits = this.#limits;
    const index = this.#handle.open();
    let rows = new Map<string, WorkflowIndexRow>();
    const answered = new Set<string>();
    const hits: WorkflowIndexEntry[] = [];
    const fresh: WorkflowIndexEntry[] = [];

    const scan = await scanWorkspace(
      workspace,
      limits,
      (scanned) => liveFileReader(scanned, limits.maxFileBytes),
      signal,
      {
        behaviors: false,
        workflowReaderFor: (scanned) => {
          rows = index?.workflowRowsFor(scanned) ?? new Map();
          return async (file) => {
            if (index === undefined) {
              return listedWorkflowOutcome(
                await this.#readWorkflow(
                  file,
                  scanned.folder,
                  limits.maxFileBytes,
                ),
                scanned,
              );
            }
            const key = relative(scanned.folder, file.path);
            const requireJobs = file.requireJobs === true;
            const row = rows.get(key);
            // a row read under the other jobs rule may parse differently
            const check = await checkIndexedFile(
              file.path,
              row?.requireJobs === requireJobs ? row : undefined,
              limits.maxFileBytes,
            );
            if (check.kind === "hit") {
              answered.add(key);
              hits.push({
                workflowFile: key,
                fingerprint: check.fingerprint,
                summary: check.summary,
                requireJobs,
              });
              return {
                kind: "summary" as const,
                summary: check.summary,
                bytes: check.bytes,
              };
            }
            const statAt = this.#now();
            const read = await this.#readWorkflow(
              file,
              scanned.folder,
              limits.maxFileBytes,
            );
            const outcome = listedWorkflowOutcome(read, scanned);
            if (
              check.cacheable && outcome.kind === "summary" &&
              read.fingerprint !== undefined &&
              !isRacyStat(read.fingerprint, statAt)
            ) {
              answered.add(key);
              fresh.push({
                workflowFile: key,
                fingerprint: read.fingerprint,
                summary: outcome.summary,
                requireJobs,
              });
            }
            return outcome;
          };
        },
      },
    );
    // scanWorkspace sets workflows whenever workflowReaderFor is given
    const result = scan.workflows!;
    if (index === undefined) return result;

    // a stopped scan saw only part of the folder, so it must not change rows
    if (result.kind === "stopped") return result;
    const { realFolder } = scan;
    const registered = resolve(workspace.folder);
    if (realFolder !== undefined) this.#resolved.set(registered, realFolder);
    // every entry was checked against its file, not the index, so a file
    // reopened after a heal during the scan gets the hits as well
    const target = this.#handle.open();
    if (target === undefined) return result;
    if (realFolder === undefined) {
      this.#handle.write(
        () => target.deleteWorkflowWorkspace(registered),
        "a missing workspace's workflows",
      );
    } else if (result.kind === "scanned") {
      const written = target === index ? fresh : [...hits, ...fresh];
      this.#handle.write(
        () => target.upsertWorkflows(realFolder, written),
        "new workflow rows",
      );
      const stale = [...rows.keys()].filter((key) => !answered.has(key));
      this.#handle.write(
        () => target.deleteWorkflowFiles(realFolder, stale),
        "stale workflow rows",
      );
    } else {
      this.#handle.write(
        () => target.deleteWorkflowWorkspace(realFolder),
        "a skipped workspace's workflows",
      );
    }
    return result;
  }

  /**
   * touches no folder, so a hung mount cannot stall it: a folder keeps its
   * workflow rows when a registered path names it or this source resolved one to it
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
    for (const folder of index.workflowWorkspaceFolders()) {
      if (this.#handle.writesHeld) return;
      if (!kept.has(folder)) {
        this.#handle.write(
          () => index.deleteWorkflowWorkspace(folder),
          "an unregistered workspace's workflows",
        );
      }
    }
  }

  [Symbol.dispose](): void {
    this.#handle[Symbol.dispose]();
  }
}
