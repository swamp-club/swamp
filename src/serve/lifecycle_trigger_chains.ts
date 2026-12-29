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
import { MAX_TRIGGER_REPEATS } from "../domain/models/lifecycle_trigger_firing.ts";
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";

export const TRIGGER_CHAINS_PREFIX = "trigger-chains/";

interface ChainDepths {
  depths: number[];
  updatedAt: string;
}

/** one trigger on one behavior within one chain */
export function triggerChainKey(
  chainId: string,
  behaviorId: string,
  triggerId: string,
): string {
  return `${TRIGGER_CHAINS_PREFIX}${
    encodeURIComponent(chainId)
  }/${behaviorId}/${triggerId}`;
}

/** refuses an 11th distinct depth, so a loop stops but fan-in at one depth never does */
export async function countChainDepth(
  store: Pick<ControlPlaneStore, "get" | "put">,
  key: string,
  depth: number,
  now: Date = new Date(),
): Promise<"allowed" | "repeated"> {
  const depths = readDepths(await store.get(key));
  if (depths.includes(depth)) return "allowed";
  if (depths.length >= MAX_TRIGGER_REPEATS) return "repeated";
  const record: ChainDepths = {
    depths: [...depths, depth].sort((a, b) => a - b),
    updatedAt: now.toISOString(),
  };
  await store.put(key, new TextEncoder().encode(JSON.stringify(record)));
  return "allowed";
}

/** deletes chain records idle past the fire-claim TTL */
export async function reapTriggerChains(
  store: Pick<ControlPlaneStore, "list" | "get" | "delete">,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = now.getTime() - FIRE_CLAIM_TTL_MS;
  let reaped = 0;
  for (const key of await store.list(TRIGGER_CHAINS_PREFIX)) {
    const updatedAt = readUpdatedAt(await store.get(key));
    if (!Number.isNaN(updatedAt) && updatedAt >= cutoff) continue;
    await store.delete(key);
    reaped++;
  }
  return reaped;
}

// an unreadable record counts as empty, so a corrupt one never blocks a chain
function readDepths(data: Uint8Array | null): number[] {
  const parsed = parse(data);
  return Array.isArray(parsed?.depths)
    ? parsed.depths.filter((d): d is number => Number.isInteger(d))
    : [];
}

function readUpdatedAt(data: Uint8Array | null): number {
  const parsed = parse(data);
  return typeof parsed?.updatedAt === "string"
    ? new Date(parsed.updatedAt).getTime()
    : Number.NaN;
}

function parse(
  data: Uint8Array | null,
): { depths?: unknown[]; updatedAt?: unknown } | undefined {
  if (data === null) return undefined;
  try {
    const value = JSON.parse(new TextDecoder().decode(data));
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}
