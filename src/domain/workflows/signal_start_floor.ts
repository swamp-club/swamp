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

import { maxOf } from "../array_extrema.ts";
import { generationFromKey } from "./continuation_claim.ts";

export const SIGNAL_START_FLOOR_PREFIX = "signal-start-floors/";

/** a listing is no snapshot: one that misses a new floor still sees an older */
const FLOORS_KEPT = 4;

export function isSinglePathSegment(id: string): boolean {
  return id.length > 0 && !/[\\/]/.test(id) && id !== "." && id !== "..";
}

export function signalStartFloorPrefix(workflowId: string): string {
  if (!isSinglePathSegment(workflowId)) {
    throw new Error(
      `Not a workflow id a signal start can be kept under: ${workflowId}`,
    );
  }
  return `${SIGNAL_START_FLOOR_PREFIX}${workflowId}/`;
}

export function signalStartFloorKey(workflowId: string, floor: number): string {
  if (!Number.isSafeInteger(floor) || floor < 2 || floor % 2 !== 0) {
    throw new Error(`Not a signal start floor: ${floor}`);
  }
  return `${signalStartFloorPrefix(workflowId)}${floor}`;
}

export function signalStartFloorFromKey(storeKey: string): number | undefined {
  if (!storeKey.startsWith(SIGNAL_START_FLOOR_PREFIX)) return undefined;
  const floor = generationFromKey(storeKey);
  return floor !== undefined && floor % 2 === 0 ? floor : undefined;
}

/**
 * no removed record of the workflow was above its highest floor, so an item
 * with no records starts above it and never uses a generation again; a delete
 * that arrives late then cannot hit a new record
 */
export interface SignalStartFloors {
  listSignalStartFloors(workflowId: string): Promise<number[]>;
  createSignalStartFloor(workflowId: string, floor: number): Promise<void>;
  removeSignalStartFloor(workflowId: string, floor: number): Promise<void>;
}

/** 0 when nothing of the workflow was ever removed */
export async function signalStartFloor(
  store: Pick<SignalStartFloors, "listSignalStartFloors">,
  workflowId: string,
): Promise<number> {
  return maxOf(await store.listSignalStartFloors(workflowId)) ?? 0;
}

/** always even, so the first generation above it is odd, as a start's is */
export async function raiseSignalStartFloor(
  store: SignalStartFloors,
  workflowId: string,
  atLeast: number,
): Promise<void> {
  const floors = await store.listSignalStartFloors(workflowId);
  const target = atLeast + (atLeast % 2);
  if ((maxOf(floors) ?? 0) >= target) return;
  await store.createSignalStartFloor(workflowId, target);
  const older = floors.sort((a, b) => b - a).slice(FLOORS_KEPT - 1);
  for (const floor of older) {
    await store.removeSignalStartFloor(workflowId, floor);
  }
}
