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
  extends
    Omit<RetentionCollectorSources, "runOverrides" | "mayChangeBehavior"> {
  /**
   * a behavior's model lock, waited for only briefly, or undefined while a run
   * holds it; held until the batch commits, so no run writes under a pending
   * change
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
  const locks = deps.tryLockBehavior === undefined
    ? undefined
    : new BatchBehaviorLocks(deps.tryLockBehavior.bind(deps));
  const collectors = createRetentionCollectors(
    {
      ...deps,
      runOverrides,
      ...(locks ? { mayChangeBehavior: locks.mayChange } : {}),
    },
    options.policy,
  );
  options = { ...options, runOverrides };
  return await runRetentionPass(
    {
      collectors,
      watermarks: deps.watermarks ?? new DiscardedWatermarks(),
      runBatch: locks === undefined
        ? deps.runBatch
        : <T>(fn: () => Promise<T>) => locks.around(deps.runBatch, fn),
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

/**
 * the behaviors one batch may change: each locked at most once, and all
 * released only after the batch, so its commit lands first
 */
class BatchBehaviorLocks {
  #held = new Map<string, (() => Promise<void>) | undefined>();

  constructor(
    private readonly tryLock: NonNullable<RepoRetentionDeps["tryLockBehavior"]>,
  ) {}

  mayChange = async (modelType: string, modelId: string): Promise<boolean> => {
    const key = `${modelType}\0${modelId}`;
    if (!this.#held.has(key)) {
      this.#held.set(key, await this.tryLock(modelType, modelId));
    }
    return this.#held.get(key) !== undefined;
  };

  async around<T>(
    runBatch: RepoRetentionDeps["runBatch"],
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await runBatch(fn);
    } finally {
      const releases = [...this.#held.values()];
      this.#held.clear();
      for (const release of releases) {
        try {
          await release?.();
        } catch (error) {
          logger.warn`Releasing a retention batch's behavior lock failed: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      }
    }
  }
}
