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

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  behaviorRunsPending,
  endedRuns,
  EXECUTION_KINDS,
  type ExecutionData,
  type ExecutionKind,
  executionPayload,
  type ExecutionQuery,
  liveBehaviorRuns,
  type LiveRun,
} from "../lib/executions.ts";
import { extractObject, extractSearchWindow } from "./extract.ts";
import { ageOutDelayMs, useRefetchOnRunActivity } from "./run_activity.ts";
import { isRelativeBound } from "./time_range.ts";
import type { HealthSnapshot } from "./useHealthStream.ts";
import { oneOf, useQueryState } from "./useQueryState.ts";
import { useRequest } from "./useRequest.ts";

/** How soon to ask again while serve is still reading behavior runs. */
const PENDING_REFETCH_MS = { loading: 1_000, refreshing: 5_000 };

const parseKind = oneOf<ExecutionKind | "">(["", ...EXECUTION_KINDS], "");

/** The kinds shown, kept in `?kind=` when only one is; never none. */
export function useExecutionKinds(): [
  readonly ExecutionKind[],
  (kind: ExecutionKind) => void,
] {
  const [only, setOnly] = useQueryState<ExecutionKind | "">(
    "kind",
    "",
    parseKind,
  );
  const kinds = useMemo(
    () => only === "" ? EXECUTION_KINDS : [only],
    [only],
  );
  const toggle = useCallback((kind: ExecutionKind) => {
    if (only === kind) return;
    setOnly(only === "" ? EXECUTION_KINDS.find((k) => k !== kind)! : "");
  }, [only, setOnly]);
  return [kinds, toggle];
}

/**
 * Serve's `execution.search`, asked again when a run starts or finishes, when
 * the oldest one leaves a preset window, and until behavior runs are all read.
 */
export function useExecutions(
  query: ExecutionQuery,
  options: { enabled?: boolean } = {},
) {
  const enabled = options.enabled ?? true;
  const result = useRequest("execution.search", executionPayload(query), {
    enabled,
  });
  const answered = extractSearchWindow(result.data);
  useRefetchOnRunActivity(result.refresh, enabled, {
    answer: result.data,
    delayMs: isRelativeBound(query.since)
      ? ageOutDelayMs(answered.since, answered.oldestStartedAt)
      : null,
  });
  const pending = behaviorRunsPending(result.data);
  const { data, refresh } = result;
  useEffect(() => {
    if (pending === null) return;
    const timer = setTimeout(refresh, PENDING_REFETCH_MS[pending]);
    return () => clearTimeout(timer);
  }, [data, pending, refresh]);
  return {
    ...result,
    pending,
    executions: extractObject<ExecutionData>(result.data),
  };
}

/** Live runs, and those that just ended until the next answer lists them. */
export function useLiveBehaviorRuns(
  health: HealthSnapshot | null | undefined,
  answer: unknown,
): { live: LiveRun[]; ended: LiveRun[] } {
  const live = useMemo(
    () => liveBehaviorRuns(health?.activeRuns),
    [health?.activeRuns],
  );
  const previous = useRef<LiveRun[]>([]);
  const [ended, setEnded] = useState<LiveRun[]>([]);
  useEffect(() => setEnded([]), [answer]);
  // Before paint, or the row blinks out between live and ended.
  useLayoutEffect(() => {
    const gone = endedRuns(previous.current, live);
    previous.current = live;
    if (gone.length > 0) setEnded((runs) => [...gone, ...runs]);
  }, [live]);
  return { live, ended };
}
