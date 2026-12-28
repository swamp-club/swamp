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
  auditDayPrefix,
  sequenceOfAuditKey,
} from "../domain/serve_audit/audit_event_key.ts";
import type { AuditStore } from "../domain/serve_audit/audit_store.ts";
import { runBounded } from "../infrastructure/persistence/bounded_pool.ts";

const LOOKBACK_DAYS = 14;
const UNSEQUENCED_READ_CONCURRENCY = 16;

export interface ChainHead {
  readonly sequence: number;
  readonly previousDigest: string;
}

/** best effort: null when no chained event is found or a read fails */
export async function recoverChainHead(
  store: AuditStore,
  now: Date = new Date(),
): Promise<ChainHead | null> {
  try {
    for (let d = 0; d < LOOKBACK_DAYS; d++) {
      const date = new Date(now.getTime() - d * 86_400_000).toISOString()
        .slice(0, 10);
      const head = await newestOfDay(store, date);
      if (head !== null) return head;
    }
  } catch {
    // best-effort reconstruction
  }
  return null;
}

async function newestOfDay(
  store: AuditStore,
  date: string,
): Promise<ChainHead | null> {
  const sequenced: { key: string; sequence: number }[] = [];
  const unsequenced: string[] = [];
  for (const key of await store.list(auditDayPrefix(date))) {
    const sequence = sequenceOfAuditKey(key);
    if (sequence === null) unsequenced.push(key);
    else sequenced.push({ key, sequence });
  }

  let head: ChainHead | null = null;
  const consider = async (key: string): Promise<void> => {
    const data = await store.get(key);
    const candidate = data === null ? null : highestEvent(data);
    if (
      candidate !== null &&
      (head === null || candidate.sequence > head.sequence)
    ) head = candidate;
  };
  const headSequence = (): number => head?.sequence ?? -1;

  // A peer on an older version writes these, so any of them may hold the head.
  await runBounded(unsequenced, UNSEQUENCED_READ_CONCURRENCY, consider);

  // A name only orders the reads: the head always comes from a stored event.
  sequenced.sort((a, b) => b.sequence - a.sequence);
  for (const { key, sequence } of sequenced) {
    if (headSequence() >= sequence) break;
    await consider(key);
  }
  return head;
}

function highestEvent(data: Uint8Array): ChainHead | null {
  let head: ChainHead | null = null;
  for (const line of new TextDecoder().decode(data).split("\n")) {
    if (!line.trim()) continue;
    try {
      const { version, sequence, digest } = JSON.parse(line) as Record<
        string,
        unknown
      >;
      if (
        version === 1 && typeof sequence === "number" &&
        typeof digest === "string" &&
        sequence > (head?.sequence ?? -1)
      ) head = { sequence, previousDigest: digest };
    } catch {
      // skip malformed
    }
  }
  return head;
}
