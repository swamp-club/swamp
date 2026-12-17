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

import { processRuntimeSlot } from "../../infrastructure/runtime/process_runtime.ts";

export interface RecordedTransition {
  type: string;
  modelId: string;
}

interface LifecycleRunState {
  inFlight: Set<string>;
  transitions: Map<string, number>;
  listeners: Set<(transition: RecordedTransition) => void>;
}

const runState = processRuntimeSlot<LifecycleRunState>(() => ({
  inFlight: new Set(),
  transitions: new Map(),
  listeners: new Set(),
}));

function behaviorKey(type: string, modelId: string): string {
  return `${type}\0${modelId}`;
}

/** the behavior lock keeps other processes out, so in flight here means live */
export function markRunInFlight(runId: string): void {
  runState().inFlight.add(runId);
}

export function clearRunInFlight(runId: string): void {
  runState().inFlight.delete(runId);
}

export function isRunInFlight(runId: string): boolean {
  return runState().inFlight.has(runId);
}

/** counts transitions this process recorded, so a parent sees a nested one */
export function transitionCount(type: string, modelId: string): number {
  return runState().transitions.get(behaviorKey(type, modelId)) ?? 0;
}

export function countTransition(type: string, modelId: string): void {
  const key = behaviorKey(type, modelId);
  const state = runState();
  state.transitions.set(key, (state.transitions.get(key) ?? 0) + 1);
  for (const listener of state.listeners) {
    try {
      listener({ type, modelId });
    } catch {
      // the record is written; a listener cannot fail the run that wrote it
    }
  }
}

/** hears each transition this process records; returns the unsubscribe */
export function onTransitionRecorded(
  listener: (transition: RecordedTransition) => void,
): () => void {
  const listeners = runState().listeners;
  listeners.add(listener);
  return () => listeners.delete(listener);
}
