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
import type { RetentionKind } from "../../domain/retention/retention_policy.ts";
import {
  reapedBefore,
  type RetentionWatermarkRepository,
} from "../../domain/retention/retention_watermark.ts";
import {
  markModelWording,
  modelWording,
} from "../../domain/behavior_wording.ts";
import type { SwampError } from "../errors.ts";

const logger = getLogger(["swamp", "retention"]);

export interface ReapedBefore {
  cutoff: string;
  retention: string;
}

export const REAPED_LOOKUP_TIMEOUT_MS = 2_000;

async function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** never throws: the answer only enriches a not-found error or a listing */
export async function findReapedBefore(
  watermarks: RetentionWatermarkRepository | undefined,
  kind: RetentionKind,
  timeoutMs: number = REAPED_LOOKUP_TIMEOUT_MS,
  workflowId?: string,
): Promise<ReapedBefore | null> {
  if (!watermarks) return null;
  try {
    // A hint only: a slow control plane never holds up the answer.
    const watermark = await withDeadline(
      watermarks.get(kind),
      timeoutMs,
    );
    // Only a pass that finished has removed everything before its cutoff.
    if (!watermark || !watermark.complete) return null;
    const cutoff = reapedBefore([watermark], kind, workflowId);
    if (!cutoff) return null;
    const own = workflowId === undefined
      ? undefined
      : watermark.workflowCutoffs?.[workflowId.toLowerCase()];
    const passMs = Date.parse(watermark.lastPassAt);
    return {
      cutoff: cutoff.toISOString(),
      retention: own === undefined || !Number.isFinite(passMs)
        ? watermark.retention
        : retentionBetween(passMs, cutoff.getTime()),
    };
  } catch (error) {
    logger.debug`Could not read the ${kind} retention watermark: ${
      error instanceof Error ? error.message : String(error)
    }`;
    return null;
  }
}

const REAPED_ITEMS: Record<RetentionKind, string> = {
  workflowRuns: "runs before {cutoff} have",
  evaluatedSnapshots: "evaluated snapshots before {cutoff} have",
  outputs: "outputs before {cutoff} have",
  data: "data before {cutoff} has",
  audit: "audit records before {cutoff} have",
  bookkeeping: "records before {cutoff} have",
  autoDefinitions: "auto-definitions idle before {cutoff} have",
  versionLimits: "versions beyond each name's declared limit at {cutoff} have",
};

export function reapedSuffix(
  kind: RetentionKind,
  reaped: ReapedBefore,
): string {
  return `; ${
    REAPED_ITEMS[kind].replace("{cutoff}", reaped.cutoff)
  } been reaped by retention (${reaped.retention})`;
}

/**
 * the code stays not_found: a run id does not tell whether that run was reaped,
 * only that runs older than the cutoff are gone
 */
export function decorateNotFound(
  error: SwampError,
  kind: RetentionKind,
  reaped: ReapedBefore | null,
): SwampError {
  if (!reaped || error.code !== "not_found") return error;
  const suffix = reapedSuffix(kind, reaped);
  const baseDetails = typeof error.details === "object" &&
      error.details !== null && !Array.isArray(error.details)
    ? error.details as Record<string, unknown>
    : {};
  const decorated: SwampError = {
    ...error,
    message: `${error.message}${suffix}`,
    details: {
      ...baseDetails,
      reapedBefore: reaped.cutoff,
      retention: reaped.retention,
    },
  };
  const modelText = modelWording(error);
  return modelText === undefined
    ? decorated
    : markModelWording(decorated, `${modelText}${suffix}`);
}

export async function withReapedHint(
  error: SwampError,
  kind: RetentionKind,
  watermarks: RetentionWatermarkRepository | undefined,
  workflowId?: string,
): Promise<SwampError> {
  if (error.code !== "not_found" || !watermarks) return error;
  return decorateNotFound(
    error,
    kind,
    await findReapedBefore(
      watermarks,
      kind,
      REAPED_LOOKUP_TIMEOUT_MS,
      workflowId,
    ),
  );
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** a workflow's own retention, as the pass that applied it measured it */
function retentionBetween(passMs: number, cutoffMs: number): string {
  const ms = passMs - cutoffMs;
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  return `${Math.round(ms / MINUTE_MS)}m`;
}
