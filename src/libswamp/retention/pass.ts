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

import type { RunRetentionOverrides } from "../../domain/retention/run_retention.ts";
import { getLogger } from "@logtape/logtape";
import type {
  RetentionKind,
  RetentionPolicy,
} from "../../domain/retention/retention_policy.ts";
import type {
  RetentionWatermark,
  RetentionWatermarkRepository,
} from "../../domain/retention/retention_watermark.ts";
import { withSpan } from "../../infrastructure/tracing/mod.ts";
import {
  type DiagnosticPhaseHandle,
  observeDiagnosticPhase,
  startDiagnosticPhase,
  withDiagnosticArea,
} from "../../domain/diagnostics/diagnostic_phase.ts";

const logger = getLogger(["swamp", "retention"]);

export const DEFAULT_RETENTION_BATCH_SIZE = 100;

export interface RetentionBatchResult {
  deleted: number;
  bytesReclaimed: number;
  more: boolean;
  /** data names the batch removed versions from, where the kind has names */
  names?: number;
  /**
   * True when the collector skipped items it failed to remove: the kind's
   * cutoff is then not fully applied, though the pass moves on.
   */
  incomplete?: boolean;
}

/**
 * Removes the items of one kind older than a cutoff, at most `limit` per
 * call. Collectors run in the order given, which matters: a run must go
 * before the data whose `workflow` lifetime it bounds.
 */
export interface RetentionCollector {
  kind: RetentionKind;
  collectBatch(cutoff: Date, limit: number): Promise<RetentionBatchResult>;
  /**
   * runs before runBatch, outside its gate; the release it returns runs after
   * runBatch settles, so what it takes is held until the batch commits
   */
  prepareBatch?(
    cutoff: Date,
    limit: number,
  ): Promise<(() => Promise<void>) | undefined>;
}

/**
 * runs one output-retention batch as the retention_batch phase; its
 * batch_commit phase covers ending the unit of work and releasing the gate once
 * the collector settles
 */
function observeOutputBatch(
  runBatch: RetentionPassDeps["runBatch"],
  collect: () => Promise<RetentionBatchResult>,
  batchSize: number,
): Promise<RetentionBatchResult> {
  return observeDiagnosticPhase("retention_batch", {
    "swamp.diagnostic.batch_size": batchSize,
  }, async (phase) => {
    let commit: DiagnosticPhaseHandle | undefined;
    // A unit whose collector threw is abandoned, which still pushes: the
    // commit then ends ok unless runBatch rejects with an error of its own.
    let collectError: unknown;
    let batch: RetentionBatchResult;
    try {
      batch = await runBatch(async () => {
        // A runBatch that runs fn again ends the last attempt's commit here,
        // before the retry's stages start, so stages never overlap.
        commit?.end();
        commit = undefined;
        collectError = undefined;
        try {
          return await collect();
        } catch (error) {
          collectError = error;
          throw error;
        } finally {
          commit = startDiagnosticPhase("batch_commit", {
            "swamp.diagnostic.disposition": collectError === undefined
              ? "commit"
              : "abandon",
          });
        }
      });
    } catch (error) {
      if (error === collectError) commit?.end();
      else commit?.fail(error);
      throw error;
    }
    commit?.end();
    phase.tally.add("deleted", batch.deleted);
    phase.tally.add("bytes_reclaimed", batch.bytesReclaimed);
    phase.attributes({ "swamp.diagnostic.more": batch.more });
    return batch;
  });
}

export interface RetentionPassDeps {
  collectors: readonly RetentionCollector[];
  watermarks: RetentionWatermarkRepository;
  /**
   * Runs one batch with whatever it needs around it: the sync gate, a unit
   * of work, the push of what it removed. Called once per batch so a
   * long pass never holds them for long.
   */
  runBatch<T>(fn: () => Promise<T>): Promise<T>;
  afterPass?(result: RetentionPassResult): Promise<void>;
  now(): Date;
}

export interface RetentionPassOptions {
  policy: RetentionPolicy;
  batchSize?: number;
  budgetMs?: number;
  isStopping?: () => boolean;
  /**
   * Called between batches; returns true to stop for now because the
   * process is busy. The next pass picks up where this one stopped.
   */
  shouldBackOff?: () => boolean;
  /** limits the pass to these kinds; absent, every kind with a retention runs */
  kinds?: readonly RetentionKind[];
  /**
   * the runs kind runs for these even with no repository run retention, but
   * then records no watermark
   */
  runOverrides?: RunRetentionOverrides;
  /**
   * Log the per-kind summary at debug rather than info. The CLI's
   * end-of-command pass sets it, so a command's own output is not followed
   * by retention lines; serve leaves it off.
   */
  quiet?: boolean;
}

export interface RetentionKindResult {
  kind: RetentionKind;
  cutoff: string;
  retention: string;
  deleted: number;
  bytesReclaimed: number;
  /** data names that lost versions, for kinds whose batches report names */
  names?: number;
  complete: boolean;
  /** workflowRuns only: the cutoff applied to each overridden workflow */
  workflowCutoffs?: Record<string, string>;
}

export interface RetentionPassResult {
  startedAt: string;
  kinds: RetentionKindResult[];
  complete: boolean;
  stoppedBy?: "budget" | "stopping" | "busy";
}

/**
 * a collector error ends that kind's pass, is logged and leaves its watermark
 * incomplete; the other kinds still run
 */
export async function runRetentionPass(
  deps: RetentionPassDeps,
  options: RetentionPassOptions,
): Promise<RetentionPassResult> {
  const now = deps.now();
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE;
  const result: RetentionPassResult = {
    startedAt: now.toISOString(),
    kinds: [],
    complete: true,
  };

  const started = new Set<RetentionKind>();
  const overridesOnly = new Set<RetentionKind>();
  const shouldStop = (): RetentionPassResult["stoppedBy"] => {
    if (options.isStopping?.()) return "stopping";
    if (
      options.budgetMs !== undefined &&
      deps.now().getTime() - now.getTime() >= options.budgetMs
    ) return "budget";
    if (options.shouldBackOff?.()) return "busy";
    return undefined;
  };

  return await withSpan(
    "swamp.retention.pass",
    { "retention.kinds": deps.collectors.map((c) => c.kind).join(",") },
    async (span) => {
      const only = options.kinds === undefined
        ? undefined
        : new Set(options.kinds);
      for (const collector of deps.collectors) {
        if (only && !only.has(collector.kind)) continue;
        const overrides = collector.kind === "workflowRuns" &&
            options.runOverrides !== undefined &&
            options.runOverrides.declaresAny
          ? options.runOverrides
          : undefined;
        const policyCutoff = options.policy.cutoff(collector.kind, now);
        const policyRetention = options.policy.durationFor(collector.kind);
        const hasPolicy = policyCutoff !== undefined &&
          policyRetention !== undefined;
        if (!hasPolicy && overrides === undefined) continue;
        // With only workflow overrides no repository-wide cutoff was applied,
        // so the kind records no watermark that could claim one.
        if (!hasPolicy) overridesOnly.add(collector.kind);
        const workflowCutoffs = overrides === undefined
          ? undefined
          : workflowCutoffsOf(overrides, now, policyCutoff);
        // Without a policy cutoff, everything removed is older than the latest
        // overridden one.
        const cutoff = policyCutoff ??
          new Date(latestOf(Object.values(workflowCutoffs ?? {})));
        if (!Number.isFinite(cutoff.getTime())) continue;
        const retention = policyRetention ?? WORKFLOW_OVERRIDES_ONLY;
        const kindResult: RetentionKindResult = {
          kind: collector.kind,
          cutoff: cutoff.toISOString(),
          retention,
          deleted: 0,
          bytesReclaimed: 0,
          complete: false,
          ...(workflowCutoffs === undefined ? {} : { workflowCutoffs }),
        };
        result.kinds.push(kindResult);
        if (result.stoppedBy) continue;

        let skipped = false;
        try {
          while (true) {
            const stop = shouldStop();
            if (stop) {
              result.stoppedBy = stop;
              break;
            }
            // Only a kind a batch ran for replaces its watermark.
            started.add(collector.kind);
            const batch = await withSpan(
              "swamp.retention.batch",
              { "retention.kind": collector.kind },
              async (batchSpan) => {
                const collect = () => collector.collectBatch(cutoff, batchSize);
                // Output retention exports its phases, the gate wait in
                // runBatch included; other kinds export none yet.
                const batch = collector.kind === "outputs"
                  ? await withDiagnosticArea(
                    "output_retention",
                    () => observeOutputBatch(deps.runBatch, collect, batchSize),
                  )
                  : await runPrepared(
                    collector,
                    cutoff,
                    batchSize,
                    deps,
                    collect,
                  );
                batchSpan.setAttributes({
                  "retention.deleted": batch.deleted,
                  "retention.bytes_reclaimed": batch.bytesReclaimed,
                  "retention.more": batch.more,
                  ...(batch.names === undefined
                    ? {}
                    : { "retention.names": batch.names }),
                });
                return batch;
              },
            );
            kindResult.deleted += batch.deleted;
            if (batch.names !== undefined) {
              kindResult.names = (kindResult.names ?? 0) + batch.names;
            }
            kindResult.bytesReclaimed += batch.bytesReclaimed;
            if (batch.incomplete) skipped = true;
            if (!batch.more) {
              kindResult.complete = !skipped;
              break;
            }
          }
        } catch (error) {
          logger.warn`Retention of ${collector.kind} stopped: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      }

      result.complete = result.kinds.every((k) => k.complete);
      span.setAttribute("retention.complete", result.complete);

      for (const kind of result.kinds) {
        // A kind the pass never reached keeps its previous watermark: its
        // cutoff has not been applied yet.
        if (!started.has(kind.kind) || overridesOnly.has(kind.kind)) continue;
        const watermark: RetentionWatermark = {
          kind: kind.kind,
          cutoff: kind.cutoff,
          retention: kind.retention,
          lastPassAt: now.toISOString(),
          complete: kind.complete,
          deleted: kind.deleted,
          bytesReclaimed: kind.bytesReclaimed,
          ...(kind.workflowCutoffs === undefined
            ? {}
            : { workflowCutoffs: kind.workflowCutoffs }),
        };
        try {
          await deps.watermarks.put(watermark);
        } catch (error) {
          logger
            .warn`Could not record the retention watermark for ${kind.kind}: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      }

      // Shutdown waits for a pass: it starts no compaction or sweep then.
      if (deps.afterPass && result.stoppedBy !== "stopping") {
        try {
          await deps.afterPass(result);
        } catch (error) {
          logger.warn`Retention follow-up work failed: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      }

      for (const kind of result.kinds) {
        if (kind.kind === "versionLimits") {
          logDeclaredLimits(kind, options.quiet === true);
          continue;
        }
        // Interpolated strings render quoted, so the two endings are two
        // messages rather than one template with an optional suffix.
        if (options.quiet && kind.complete) {
          logger
            .debug`Retention ${kind.kind} (${kind.retention}): removed ${kind.deleted} items older than ${kind.cutoff}`;
        } else if (options.quiet) {
          logger
            .debug`Retention ${kind.kind} (${kind.retention}): removed ${kind.deleted} items older than ${kind.cutoff}; more remain for the next pass`;
        } else if (kind.complete) {
          logger
            .info`Retention ${kind.kind} (${kind.retention}): removed ${kind.deleted} items older than ${kind.cutoff}`;
        } else {
          logger
            .info`Retention ${kind.kind} (${kind.retention}): removed ${kind.deleted} items older than ${kind.cutoff}; more remain for the next pass`;
        }
      }
      return result;
    },
  );
}

/** declared limits have no age cutoff, so their summary names none */
function logDeclaredLimits(kind: RetentionKindResult, quiet: boolean): void {
  const names = kind.names ?? 0;
  if (quiet && kind.complete) {
    logger
      .debug`Retention versionLimits: removed ${kind.deleted} versions beyond their declared limits from ${names} data names`;
  } else if (quiet) {
    logger
      .debug`Retention versionLimits: removed ${kind.deleted} versions beyond their declared limits from ${names} data names; more remain for the next pass`;
  } else if (kind.complete) {
    logger
      .info`Retention versionLimits: removed ${kind.deleted} versions beyond their declared limits from ${names} data names`;
  } else {
    logger
      .info`Retention versionLimits: removed ${kind.deleted} versions beyond their declared limits from ${names} data names; more remain for the next pass`;
  }
}

/** what a runs pass with no repository run retention reports as its retention */
const WORKFLOW_OVERRIDES_ONLY = "workflow overrides";

function workflowCutoffsOf(
  overrides: RunRetentionOverrides,
  now: Date,
  repoCutoff: Date | undefined,
): Record<string, string> {
  const repoMs = repoCutoff === undefined
    ? undefined
    : now.getTime() - repoCutoff.getTime();
  const cutoffs: Record<string, string> = {};
  for (const workflowId of overrides.workflowIds()) {
    const cutoff = overrides.cutoffFor(workflowId, now.getTime(), repoMs);
    if (cutoff !== undefined) cutoffs[workflowId] = cutoff.toISOString();
  }
  return cutoffs;
}

function latestOf(isoTimes: readonly string[]): number {
  let latest = Number.NEGATIVE_INFINITY;
  for (const at of isoTimes) latest = Math.max(latest, Date.parse(at));
  return latest;
}

async function runPrepared(
  collector: RetentionCollector,
  cutoff: Date,
  batchSize: number,
  deps: Pick<RetentionPassDeps, "runBatch">,
  collect: () => Promise<RetentionBatchResult>,
): Promise<RetentionBatchResult> {
  const release = await collector.prepareBatch?.(cutoff, batchSize);
  try {
    return await deps.runBatch(collect);
  } finally {
    await release?.();
  }
}
