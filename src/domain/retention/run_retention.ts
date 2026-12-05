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

import { parseDataDuration } from "../data/duration.ts";
import { DEFAULT_WORKFLOW_RUN_RETENTION_DAYS } from "../data/run_lifecycle_service.ts";
import { MAX_RETENTION_MS, type RetentionPolicy } from "./retention_policy.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export type RunRetentionSource = "workflow" | "repo" | "default";

export interface EffectiveRunRetention {
  duration: string;
  ms: number;
  source: RunRetentionSource;
  /** false when only swamp run gc applies it */
  enforced: boolean;
}

export interface WorkflowRunRetentionOverride {
  workflowId: string;
  garbageCollection: string;
}

function overrideMs(duration: string): number | undefined {
  try {
    const ms = parseDataDuration(duration);
    return ms > 0 && ms <= MAX_RETENTION_MS ? ms : undefined;
  } catch {
    return undefined;
  }
}

/**
 * precedence: the workflow's own garbageCollection, then the repository's run
 * retention, then the run gc default, which no automatic pass applies
 */
export function effectiveRunRetention(
  policy: RetentionPolicy,
  workflowOverride: string | undefined,
): EffectiveRunRetention {
  const own = workflowOverride === undefined
    ? undefined
    : overrideMs(workflowOverride);
  if (workflowOverride !== undefined && own !== undefined) {
    return {
      duration: workflowOverride,
      ms: own,
      source: "workflow",
      enforced: policy.automatic,
    };
  }
  const repo = policy.durationFor("workflowRuns");
  const repoMs = policy.retentionMs("workflowRuns");
  if (repo !== undefined && repoMs !== undefined) {
    return {
      duration: repo,
      ms: repoMs,
      source: "repo",
      enforced: policy.automatic,
    };
  }
  return {
    duration: `${DEFAULT_WORKFLOW_RUN_RETENTION_DAYS}d`,
    ms: DEFAULT_WORKFLOW_RUN_RETENTION_DAYS * DAY_MS,
    source: "default",
    enforced: false,
  };
}

/**
 * true when the retention next leaves in force is shorter than the one in force
 * now, judged as run gc applies it: the run gc default counts where the
 * repository sets none
 */
export function shortensRunRetention(
  policy: RetentionPolicy,
  previousOverride: string | undefined,
  nextOverride: string | undefined,
): boolean {
  return effectiveRunRetention(policy, nextOverride).ms <
    effectiveRunRetention(policy, previousOverride).ms;
}

/**
 * the retention each workflow ID declares; when copied definitions share an ID
 * the longest wins, so no run is deleted earlier than any of them asks
 */
export class RunRetentionOverrides {
  private constructor(
    private readonly byId: ReadonlyMap<string, number>,
    private readonly held: ReadonlySet<string>,
    /** a copy sharing the ID declares nothing, so it inherits the repo value */
    private readonly inheriting: ReadonlySet<string>,
    /** a definition could not be read and its workflow is unknown */
    readonly incomplete: boolean,
  ) {}

  static none(): RunRetentionOverrides {
    return new RunRetentionOverrides(new Map(), new Set(), new Set(), false);
  }

  /**
   * a held workflow's definition could not be read, so whatever retention it
   * declares is unknown and none of its runs is collected
   */
  static from(
    overrides: Iterable<WorkflowRunRetentionOverride>,
    options: {
      heldIds?: Iterable<string>;
      inheritingIds?: Iterable<string>;
      incomplete?: boolean;
    } = {},
  ): RunRetentionOverrides {
    const byId = new Map<string, number>();
    for (const { workflowId, garbageCollection } of overrides) {
      const ms = overrideMs(garbageCollection);
      if (ms === undefined) continue;
      const key = workflowId.toLowerCase();
      byId.set(key, Math.max(byId.get(key) ?? 0, ms));
    }
    const held = new Set(
      [...options.heldIds ?? []].map((id) => id.toLowerCase()),
    );
    const inheriting = new Set(
      [...options.inheritingIds ?? []].map((id) => id.toLowerCase()),
    );
    return new RunRetentionOverrides(
      byId,
      held,
      inheriting,
      options.incomplete === true,
    );
  }

  /** true when every workflow's runs follow the repository retention */
  get isEmpty(): boolean {
    return this.byId.size === 0 && this.held.size === 0;
  }

  /** unlike isEmpty, held workflows do not count */
  get declaresAny(): boolean {
    return this.byId.size > 0;
  }

  retentionMs(workflowId: string): number | undefined {
    return this.byId.get(workflowId.toLowerCase());
  }

  workflowIds(): string[] {
    return [...this.byId.keys()];
  }

  /**
   * the cutoff for one workflow's runs: its own retention, else the fallback;
   * undefined means its runs are not collected
   */
  cutoffFor(
    workflowId: string,
    now: number,
    fallbackMs: number | undefined,
  ): Date | undefined {
    const key = workflowId.toLowerCase();
    if (this.held.has(key)) return undefined;
    const own = this.retentionMs(workflowId);
    // A copy without its own value keeps runs as long as the fallback does,
    // and with no fallback it keeps them forever.
    if (own !== undefined && this.inheriting.has(key)) {
      if (fallbackMs === undefined) return undefined;
      return this.cutoffAt(now, Math.max(own, fallbackMs));
    }
    const ms = own ?? fallbackMs;
    if (ms === undefined) return undefined;
    return this.cutoffAt(now, ms);
  }

  private cutoffAt(now: number, ms: number): Date | undefined {
    const cutoff = new Date(now - ms);
    return Number.isFinite(cutoff.getTime()) ? cutoff : undefined;
  }
}
