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

export const COMMAND_LEASE_TTLS_PREFIX = "command-lease-ttls/";

/**
 * a successor's grace after a term of swamp's own leases; a record is never
 * lowered below it, so a term's ordinary leases cost no rewrites
 */
export const SWAMP_COMMAND_LEASE_TTL_MS = 10_000;

export interface CommandLeaseTtlRecord {
  readonly leaderFence: number;
  /** no command lease of the term that may still be live has a longer TTL */
  readonly ttlMs: number;
  /** when the grace its leader applied ended, by that leader's clock */
  readonly graceUntil?: string;
  /** the serve node that led the term, as its peers reach it */
  readonly address?: string;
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
 * an earlier leader grants only while its writer lease is confirmed, which
 * ends before the lead; only another node's terms count, and a missing record
 * only at a takeover, as a node starting alone follows no peer
 */
export function takeoverGraceEndsAt(options: {
  readonly leadAt: number;
  readonly leaderFence: number;
  readonly terms: EarlierTerms | undefined;
  readonly maxTtlMs: number;
  readonly skewMs: number;
  readonly address: string;
  readonly takeover: boolean;
}): number {
  const { leadAt, leaderFence, terms, maxTtlMs, skewMs, address, takeover } =
    options;
  if (terms === undefined) return takeover ? leadAt + maxTtlMs : leadAt;
  let longest = 0;
  let until = leadAt;
  for (const record of terms.records) {
    if (record.leaderFence > leaderFence) continue;
    if (record.address !== address) {
      longest = Math.max(longest, Math.min(record.ttlMs, maxTtlMs));
    }
    if (record.graceUntil !== undefined) {
      const graceUntil = Date.parse(record.graceUntil);
      if (Number.isNaN(graceUntil)) longest = maxTtlMs;
      else until = Math.max(until, graceUntil + skewMs);
    }
  }
  if (takeover && terms.unrecorded.some((fence) => fence <= leaderFence)) {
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
    ...(record.address !== undefined ? { address: record.address } : {}),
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
  const { leaderFence, ttlMs, graceUntil, address } = json as Record<
    string,
    unknown
  >;
  if (
    typeof leaderFence !== "number" || !Number.isSafeInteger(leaderFence) ||
    leaderFence < 1 || typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) || ttlMs < 0 ||
    (graceUntil !== undefined &&
      (typeof graceUntil !== "string" || graceUntil.length > 64 ||
        Number.isNaN(Date.parse(graceUntil)))) ||
    (address !== undefined &&
      (typeof address !== "string" || address.length === 0 ||
        address.length > 512))
  ) {
    return undefined;
  }
  return {
    leaderFence,
    ttlMs,
    ...(graceUntil !== undefined ? { graceUntil: graceUntil as string } : {}),
    ...(address !== undefined ? { address: address as string } : {}),
  };
}
