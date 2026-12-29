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

import type { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import { getLogger } from "@logtape/logtape";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { RunRetentionOverrides } from "../../domain/retention/run_retention.ts";
import { loadRunRetentionOverrides } from "./run_overrides.ts";
import type {
  RetentionWatermark,
  RetentionWatermarkRepository,
} from "../../domain/retention/retention_watermark.ts";
import type { RetentionKind } from "../../domain/retention/retention_policy.ts";
import {
  BatchBehaviorLocks,
  createRetentionCollectors,
  type RetentionCollectorSources,
} from "./collectors.ts";
import {
  type RetentionPassOptions,
  type RetentionPassResult,
  runRetentionPass,
} from "./pass.ts";

const logger = getLogger(["swamp", "retention"]);

export interface RepoRetentionDeps
  extends Omit<RetentionCollectorSources, "runOverrides" | "behaviorLocks"> {
  /**
   * a behavior's model lock, or undefined while a run holds it; taken before
   * the batch's gate and held until it commits, so no run writes under a
   * pending change
   */
  tryLockBehavior?(
    modelType: string,
    modelId: string,
  ): Promise<(() => Promise<void>) | undefined>;
  watermarks?: RetentionWatermarkRepository;
  /** read for each workflow's own run retention; absent, none applies */
  workflowRepo?: WorkflowRepository;
  runBatch<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs once after the batches: v3 history compaction, catalog checkpoint.
   * Its failure is logged, never thrown.
   */
  afterPass?(result: RetentionPassResult): Promise<void>;
}

class DiscardedWatermarks implements RetentionWatermarkRepository {
  get(_kind: RetentionKind): Promise<RetentionWatermark | null> {
    return Promise.resolve(null);
  }
  getAll(): Promise<RetentionWatermark[]> {
    return Promise.resolve([]);
  }
  put(_watermark: RetentionWatermark): Promise<void> {
    return Promise.resolve();
  }
  claimHourlyPass(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

export async function runRepoRetention(
  deps: RepoRetentionDeps,
  options: RetentionPassOptions & { policy: RetentionPolicy },
): Promise<RetentionPassResult> {
  const runs = await runOverridesForPass(deps, options);
  if (runs === "skip-runs" && options.kinds === undefined) {
    options = {
      ...options,
      kinds: options.policy.enforcedKinds().filter((kind) =>
        kind !== "workflowRuns"
      ),
    };
  } else if (runs === "skip-runs") {
    options = {
      ...options,
      kinds: options.kinds?.filter((kind) => kind !== "workflowRuns"),
    };
  } else if (
    runs.declaresAny && options.kinds !== undefined &&
    !options.kinds.includes("workflowRuns")
  ) {
    options = { ...options, kinds: ["workflowRuns", ...options.kinds] };
  }
  const runOverrides = runs === "skip-runs" ? undefined : runs;
  const collectors = createRetentionCollectors(
    {
      ...deps,
      runOverrides,
      ...(deps.tryLockBehavior
        ? {
          behaviorLocks: new BatchBehaviorLocks(
            deps.tryLockBehavior.bind(deps),
          ),
        }
        : {}),
    },
    options.policy,
  );
  options = { ...options, runOverrides };
  return await runRetentionPass(
    {
      collectors,
      watermarks: deps.watermarks ?? new DiscardedWatermarks(),
      runBatch: deps.runBatch,
      afterPass: deps.afterPass,
      now: () => new Date(deps.now?.() ?? Date.now()),
    },
    options,
  );
}

/**
 * an override that cannot be read must not let the repository retention delete
 * a workflow's runs earlier than it asks, so runs sit this pass out
 */
async function runOverridesForPass(
  deps: RepoRetentionDeps,
  options: RetentionPassOptions,
): Promise<RunRetentionOverrides | "skip-runs"> {
  if (!options.policy.automatic) return RunRetentionOverrides.none();
  try {
    const overrides = await loadRunRetentionOverrides(deps.workflowRepo);
    if (overrides.incomplete) {
      logger
        .warn`Skipped run retention this pass: a workflow definition could not be read, so its own retention is unknown`;
      return "skip-runs";
    }
    return overrides;
  } catch (error) {
    logger
      .warn`Skipped run retention this pass: could not read workflow retention overrides: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return "skip-runs";
  }
}
