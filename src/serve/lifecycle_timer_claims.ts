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
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";

export const TIMER_FIRES_PREFIX = "timer-fires/";

/** a firing is one timer of one behavior armed from one record version */
export function timerFireKey(
  behaviorId: string,
  timer: string,
  anchorVersion: number,
): string {
  return `${TIMER_FIRES_PREFIX}${behaviorId}/${
    encodeURIComponent(timer)
  }/${anchorVersion}`;
}

interface TimerFireClaim {
  instanceId: string;
  claimedAt: string;
}

/**
 * claimed: this instance's claim was written; lost: another instance holds it;
 * unsupported: the store cannot claim, which a caller must not read as lost
 */
export type TimerFireClaimResult = "claimed" | "lost" | "unsupported";

export async function claimTimerFire(
  store: Pick<ControlPlaneStore, "putIfAbsent">,
  key: string,
  instanceId: string,
  now: Date = new Date(),
): Promise<TimerFireClaimResult> {
  if (!store.putIfAbsent) return "unsupported";
  const claim: TimerFireClaim = { instanceId, claimedAt: now.toISOString() };
  const written = await store.putIfAbsent(
    key,
    new TextEncoder().encode(JSON.stringify(claim)),
  );
  return written ? "claimed" : "lost";
}

export function timerFireAnchorOf(
  key: string,
): { behaviorId: string; version: number } | undefined {
  if (!key.startsWith(TIMER_FIRES_PREFIX)) return undefined;
  const parts = key.slice(TIMER_FIRES_PREFIX.length).split("/");
  if (parts.length !== 3) return undefined;
  const version = Number(parts[2]);
  if (!Number.isInteger(version)) return undefined;
  return { behaviorId: parts[0], version };
}

/**
 * deletes timer claims older than the fire-claim TTL, aged by their claimedAt
 * since the key holds no time; an unreadable claim is deleted, as a fire record
 * whose time does not parse is. With superseded, a claim is kept unless it also
 * answers true: a failed firing's claim must outlive any TTL while its anchor
 * is current, or the next tick would fire it again
 */
export async function reapTimerFires(
  store: Pick<ControlPlaneStore, "list" | "get" | "delete">,
  now: Date = new Date(),
  superseded?: (behaviorId: string, version: number) => boolean,
): Promise<number> {
  const cutoff = now.getTime() - FIRE_CLAIM_TTL_MS;
  let reaped = 0;
  for (const key of await store.list(TIMER_FIRES_PREFIX)) {
    const claimedAt = await claimTime(store, key);
    if (claimedAt !== undefined && claimedAt >= cutoff) continue;
    if (superseded !== undefined) {
      const anchor = timerFireAnchorOf(key);
      if (
        anchor !== undefined && !superseded(anchor.behaviorId, anchor.version)
      ) {
        continue;
      }
    }
    await store.delete(key);
    reaped++;
  }
  return reaped;
}

async function claimTime(
  store: Pick<ControlPlaneStore, "get">,
  key: string,
): Promise<number | undefined> {
  const data = await store.get(key);
  if (!data) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(data)) as Partial<
      TimerFireClaim
    >;
    const time = typeof parsed.claimedAt === "string"
      ? new Date(parsed.claimedAt).getTime()
      : Number.NaN;
    return Number.isNaN(time) ? undefined : time;
  } catch {
    return undefined;
  }
}
