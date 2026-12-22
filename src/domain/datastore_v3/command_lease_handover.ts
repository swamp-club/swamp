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

/** filed beside the kept leases of its leader's prefix, in one record */
export const COMMAND_LEASE_HANDOVER = "handover";

export const MAX_HANDED_OVER_LEASES = 4_096;

export interface HandedOverLease {
  readonly leaseId: string;
  readonly lockKey: string;
  readonly principal: string;
  readonly fence: number;
  readonly ttlMs: number;
  /**
   * without any clock skew allowance, so it never adds up over several
   * handovers; negative for a lease alive only by that allowance
   */
  readonly remainingMs: number;
  /** the lock request it was granted for, which its caller may still cancel */
  readonly requestId?: string;
}

/** what a leader that stops cleanly leaves of its command leases */
export interface CommandLeaseHandover {
  readonly recordedAt: string;
  readonly leases: readonly HandedOverLease[];
}

export interface CommandLeaseHandoverStore {
  saveHandover(
    leaderFence: number,
    handover: CommandLeaseHandover,
  ): Promise<void>;
  /** the one adopt brought under this leader's own prefix, if any */
  readHandover(leaderFence: number): Promise<CommandLeaseHandover | undefined>;
  removeHandover(leaderFence: number): Promise<void>;
}

/**
 * when the lease ends by the recording leader's time, never later than its time
 * left from now, so a clock behind that leader's does not lengthen it. The time
 * left may exceed the TTL: a renewal to a shorter one keeps the later expiry
 */
export function handedOverLeaseEndsAt(
  lease: HandedOverLease,
  recordedAt: string,
  now: number,
  maxTtlMs: number,
): number {
  return Math.min(Date.parse(recordedAt), now) +
    Math.min(lease.remainingMs, maxTtlMs);
}

export function serializeCommandLeaseHandover(
  handover: CommandLeaseHandover,
): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    recordedAt: handover.recordedAt,
    leases: handover.leases.map((lease) => ({
      leaseId: lease.leaseId,
      lockKey: lease.lockKey,
      principal: lease.principal,
      fence: lease.fence,
      ttlMs: lease.ttlMs,
      remainingMs: lease.remainingMs,
      ...(lease.requestId === undefined ? {} : { requestId: lease.requestId }),
    })),
  }));
}

const MAX_FIELD_LENGTH = 1024;

/**
 * anyone who can write the control plane can write it, so every field is
 * checked: an unreadable record is undefined, an unreadable lease left out
 */
export function parseCommandLeaseHandover(
  bytes: Uint8Array,
): CommandLeaseHandover | undefined {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return undefined;
  }
  const { recordedAt, leases } = json as Record<string, unknown>;
  if (
    typeof recordedAt !== "string" || recordedAt.length > 64 ||
    Number.isNaN(Date.parse(recordedAt)) || !Array.isArray(leases)
  ) {
    return undefined;
  }
  return {
    recordedAt,
    leases: leases.slice(0, MAX_HANDED_OVER_LEASES).flatMap((raw) => {
      const lease = parseLease(raw);
      return lease === undefined ? [] : [lease];
    }),
  };
}

function parseLease(raw: unknown): HandedOverLease | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const text = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 &&
    value.length <= MAX_FIELD_LENGTH;
  const { leaseId, lockKey, principal, fence, ttlMs, remainingMs, requestId } =
    raw as Record<string, unknown>;
  if (
    !text(leaseId) || !text(lockKey) || !text(principal) ||
    typeof fence !== "number" || !Number.isSafeInteger(fence) || fence < 1 ||
    typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1 ||
    typeof remainingMs !== "number" || !Number.isSafeInteger(remainingMs) ||
    (requestId !== undefined && !text(requestId))
  ) {
    return undefined;
  }
  return {
    leaseId,
    lockKey,
    principal,
    fence,
    ttlMs,
    remainingMs,
    ...(requestId === undefined ? {} : { requestId }),
  };
}
