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

/**
 * A command lease lives only in its leader's memory, so a new leader grants no
 * lock until any lease an earlier leader granted has ended. An earlier leader
 * grants only while its writer lease is confirmed, which ends before the take
 * (clock skew within the writer lease's allowance), so every such lease ends
 * by the new leader's lead time plus the longest TTL its term recorded; a term
 * records a TTL before granting it, and checks it still leads after.
 */

export const COMMAND_LEASE_TTLS_PREFIX = "command-lease-ttls/";

export interface CommandLeaseTtlRecord {
  readonly leaderFence: number;
  /** no command lease of the term was granted a longer TTL */
  readonly ttlMs: number;
  /** when the grace its leader applied ended, by that leader's clock */
  readonly graceUntil?: string;
}

export interface EarlierTerms {
  readonly records: readonly CommandLeaseTtlRecord[];
  /**
   * terms a serve led without a readable record: one from before records
   * were kept may have granted any TTL
   */
  readonly unrecorded: readonly number[];
}

export interface CommandLeaseTtlStore {
  /** the terms at or below leaderFence */
  earlierTerms(leaderFence: number): Promise<EarlierTerms>;
  record(record: CommandLeaseTtlRecord): Promise<void>;
  removeBelow(leaderFence: number): Promise<void>;
}

export function commandLeaseTtlKeyOf(leaderFence: number): string {
  return `${COMMAND_LEASE_TTLS_PREFIX}${leaderFence}`;
}

export function leaderFenceOfTtlKey(key: string): number | undefined {
  if (!key.startsWith(COMMAND_LEASE_TTLS_PREFIX)) return undefined;
  const segment = key.slice(COMMAND_LEASE_TTLS_PREFIX.length);
  if (!/^[1-9][0-9]{0,15}$/.test(segment)) return undefined;
  const fence = Number(segment);
  return Number.isSafeInteger(fence) ? fence : undefined;
}

/**
 * Unreadable terms count as granting the longest TTL, and an unreadable
 * listing likewise, so a missing record never shortens the grace.
 */
export function takeoverGraceEndsAt(options: {
  readonly leadAt: number;
  readonly leaderFence: number;
  readonly terms: EarlierTerms | undefined;
  readonly maxTtlMs: number;
  readonly skewMs: number;
}): number {
  const { leadAt, leaderFence, terms, maxTtlMs, skewMs } = options;
  if (terms === undefined) return leadAt + maxTtlMs;
  let longest = 0;
  let until = leadAt;
  for (const record of terms.records) {
    if (record.leaderFence > leaderFence) continue;
    longest = Math.max(longest, Math.min(record.ttlMs, maxTtlMs));
    if (record.graceUntil !== undefined) {
      const graceUntil = Date.parse(record.graceUntil);
      if (Number.isNaN(graceUntil)) longest = maxTtlMs;
      else until = Math.max(until, graceUntil + skewMs);
    }
  }
  if (terms.unrecorded.some((fence) => fence <= leaderFence)) {
    longest = maxTtlMs;
  }
  return Math.max(leadAt + longest, until);
}

export function serializeCommandLeaseTtl(
  record: CommandLeaseTtlRecord,
): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    leaderFence: record.leaderFence,
    ttlMs: record.ttlMs,
    ...(record.graceUntil !== undefined
      ? { graceUntil: record.graceUntil }
      : {}),
  }));
}

/** anyone who can write the control plane can write it, so it is checked */
export function parseCommandLeaseTtl(
  bytes: Uint8Array,
): CommandLeaseTtlRecord | undefined {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return undefined;
  }
  const { leaderFence, ttlMs, graceUntil } = json as Record<string, unknown>;
  if (
    typeof leaderFence !== "number" || !Number.isSafeInteger(leaderFence) ||
    leaderFence < 1 || typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) || ttlMs < 0 ||
    (graceUntil !== undefined &&
      (typeof graceUntil !== "string" || graceUntil.length > 64 ||
        Number.isNaN(Date.parse(graceUntil))))
  ) {
    return undefined;
  }
  return {
    leaderFence,
    ttlMs,
    ...(graceUntil !== undefined ? { graceUntil: graceUntil as string } : {}),
  };
}
