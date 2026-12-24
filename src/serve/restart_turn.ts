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

import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";

export const RESTART_TURNS_PREFIX = "restart-turns/";

const MIN_WINDOW_MS = 5 * 60_000;
// teardown after the drain, then the next process's boot
const WINDOW_MARGIN_MS = 3 * 60_000;

export function restartWindowMs(drainTimeoutMs: number): number {
  return Math.max(MIN_WINDOW_MS, drainTimeoutMs + WINDOW_MARGIN_MS);
}

interface TurnClaim {
  instanceId: string;
  claimedAt: number;
}

export interface RestartTurnOptions {
  readonly store: ControlPlaneStore;
  readonly instanceId: string;
  readonly windowMs: number;
  readonly now?: () => number;
}

/**
 * one key per time window, so a claim is never taken over; the neighbours are
 * read again after the write, since of two nodes claiming across a boundary the
 * later to write then sees the other. A store that cannot claim says yes to all
 */
export async function takeRestartTurn(
  options: RestartTurnOptions,
): Promise<boolean> {
  const { store, instanceId, windowMs } = options;
  if (!store.putIfAbsent) return true;
  const now = (options.now ?? Date.now)();
  const window = Math.floor(now / windowMs);
  const taken = async (neighbour: number) => {
    const claim = parseClaim(await store.get(turnKey(neighbour)));
    return claim !== null && Math.abs(now - claim.claimedAt) < windowMs;
  };
  if (await taken(window - 1)) return false;
  const claim: TurnClaim = { instanceId, claimedAt: now };
  const written = await store.putIfAbsent(
    turnKey(window),
    new TextEncoder().encode(JSON.stringify(claim)),
  );
  if (!written) {
    // a turn won before a failure is still this node's
    const holder = parseClaim(await store.get(turnKey(window)));
    return holder?.instanceId === instanceId;
  }
  if (await taken(window - 1) || await taken(window + 1)) {
    await store.delete(turnKey(window));
    return false;
  }
  try {
    await reapTurnsBefore(store, window - 1);
  } catch {
    // a turn dropped here would hold every peer back; the next winner reaps
  }
  return true;
}

async function reapTurnsBefore(
  store: ControlPlaneStore,
  oldest: number,
): Promise<void> {
  for (const key of await store.list(RESTART_TURNS_PREFIX)) {
    const window = Number(key.slice(RESTART_TURNS_PREFIX.length));
    if (!Number.isInteger(window) || window < oldest) {
      await store.delete(key);
    }
  }
}

function turnKey(window: number): string {
  return `${RESTART_TURNS_PREFIX}${window}`;
}

function parseClaim(data: Uint8Array | null): TurnClaim | null {
  if (data === null) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(data));
    return typeof parsed?.claimedAt === "number" ? parsed : null;
  } catch {
    return null;
  }
}
