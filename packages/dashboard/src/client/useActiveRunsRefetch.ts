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

import { useEffect, useRef } from "react";
import {
  type ActiveRunRef,
  activeRunsKey,
  approvalsRefetchNeeded,
  type ApprovalsTrigger,
  approvalsTriggerOf,
  shouldRefetchRuns,
} from "./resume_state.ts";
import { nextRefetch } from "./run_activity.ts";

/** The least time between two active-runs refetches of a list page. */
export const ACTIVE_RUNS_REFETCH_MS = 5_000;

/**
 * Refetches a view's runs when the health snapshot shows serve starting or
 * finishing a run, or still driving one the rows show suspended. Keeps
 * approved runs that serve resumes itself in step with serve, whoever made
 * the approval. At most one refetch per snapshot; with `throttleMs`, the
 * first change refetches at once and later ones within the window collapse
 * into one at its end.
 *
 * Needs no visibility check of its own: a hidden tab closes the health
 * stream, so `activeRuns` holds still, and the first snapshot after coming
 * back into view is compared with the runs from before, refetching once if
 * a run started or finished meanwhile (swamp-club#3661).
 */
export function useActiveRunsRefetch(
  activeRuns: readonly ActiveRunRef[] | undefined,
  rows: readonly { runId: string; status: string }[],
  refetch: () => void,
  throttleMs?: number,
): void {
  const previousKey = useRef(activeRunsKey(activeRuns));
  const latest = useRef({ rows, refetch });
  latest.current = { rows, refetch };
  const throttle = useRef({ lastAt: 0, pending: false });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const refetchNeeded = shouldRefetchRuns(
      previousKey.current,
      activeRuns,
      latest.current.rows,
    );
    previousKey.current = activeRunsKey(activeRuns);
    if (!refetchNeeded) return;
    if (throttleMs === undefined) {
      latest.current.refetch();
      return;
    }
    throttle.current.pending = true;
    if (timer.current !== null) return;
    const send = () => {
      timer.current = null;
      const now = Date.now();
      // A wall clock stepping back would otherwise defer every refetch.
      if (throttle.current.lastAt > now) throttle.current.lastAt = now;
      const step = nextRefetch(
        { ...throttle.current, visible: true },
        now,
        throttleMs,
      );
      if (step.kind === "now") {
        throttle.current = { lastAt: now, pending: false };
        latest.current.refetch();
      } else if (step.kind === "at") {
        timer.current = setTimeout(send, step.at - now);
      }
    };
    send();
  }, [activeRuns, throttleMs]);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
}

/**
 * Refetches a page's approvals listing only when its gates can have moved:
 * see `approvalsRefetchNeeded`. Entering the page and deciding a gate fetch
 * the listing themselves, so nothing is sent until `rowsLoaded` and the
 * first rows are only compared against.
 */
export function useApprovalsRefetch(
  rows: readonly { runId: string; status: string }[],
  activeRuns: readonly ActiveRunRef[] | undefined,
  listedRunIds: readonly string[],
  refetch: () => void,
  rowsLoaded: boolean,
  rowsCapped = false,
): void {
  const next = approvalsTriggerOf(rows, activeRuns, listedRunIds, rowsCapped);
  const previous = useRef<ApprovalsTrigger | null>(null);
  const latest = useRef(refetch);
  latest.current = refetch;
  const key = `${rowsLoaded}|${next.suspended}|${
    [...next.driven].sort().join(",")
  }|${[...next.active].sort().join(",")}`;

  useEffect(() => {
    const before = previous.current;
    previous.current = rowsLoaded ? next : null;
    if (before && approvalsRefetchNeeded(before, next)) latest.current();
  }, [key]);
}
