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
import { createHash } from "node:crypto";
import { isIdempotencyKey } from "../domain/workflows/signal_wait.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";

export const TRIGGER_FIRES_PREFIX = "trigger-fires/";

/** one trigger on one target behavior for one event: a slot, or a source record */
export function triggerFireKey(
  behaviorId: string,
  triggerId: string,
  event: string,
): string {
  return `${TRIGGER_FIRES_PREFIX}${behaviorId}/${triggerId}/${
    encodeURIComponent(event)
  }`;
}

/**
 * the idempotency key of the signal a firing sends: one firing always gives the
 * same key, so a retry that already landed is answered as a duplicate
 */
export function triggerSignalKey(
  behaviorId: string,
  triggerEventId: string,
  event: string,
): string {
  const plain = `lt:${behaviorId}:${triggerEventId}:${event}`;
  if (isIdempotencyKey(plain)) return plain;
  const parts = JSON.stringify([behaviorId, triggerEventId, event]);
  return `lt:${createHash("sha256").update(parts).digest("hex")}`;
}

/**
 * deletes trigger claims older than the fire-claim TTL; a slot or a source
 * record is never offered again after a lead seeds past it, so an old claim
 * guards nothing
 */
export async function reapTriggerFires(
  store: Pick<ControlPlaneStore, "list" | "get" | "delete">,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = now.getTime() - FIRE_CLAIM_TTL_MS;
  let reaped = 0;
  for (const key of await store.list(TRIGGER_FIRES_PREFIX)) {
    const data = await store.get(key);
    let claimedAt = Number.NaN;
    try {
      const parsed = data
        ? JSON.parse(new TextDecoder().decode(data)) as { claimedAt?: unknown }
        : {};
      if (typeof parsed.claimedAt === "string") {
        claimedAt = new Date(parsed.claimedAt).getTime();
      }
    } catch {
      // unreadable, so reaped
    }
    if (!Number.isNaN(claimedAt) && claimedAt >= cutoff) continue;
    await store.delete(key);
    reaped++;
  }
  return reaped;
}
