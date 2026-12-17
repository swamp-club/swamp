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

import type { ChainedAuditEvent } from "./audit_event.ts";
import type { AuditStore } from "./audit_store.ts";
import { CHAIN_SEED_DIGEST, verifyChain } from "./audit_chain.ts";
import type { HmacKeyRegistry } from "./audit_hmac.ts";
import {
  canonicalAuditAction,
  canonicalAuditResource,
  canonicalOptional,
} from "./behavior_spelling.ts";

const MAX_QUERY_LIMIT = 1000;
const MAX_DATE_RANGE_DAYS = 90;
const MAX_LOADED_EVENTS = 50_000;
// a query stops at the first date boundary past this, so a narrow filter over a wide window stays bounded
const MAX_SCANNED_EVENTS = 10 * MAX_LOADED_EVENTS;
const HMAC_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface AuditQueryFilters {
  readonly since?: string;
  readonly until?: string;
  readonly principal?: string;
  readonly category?: string;
  readonly action?: string;
  /** an event matches when its action is any of these */
  readonly actions?: readonly string[];
  readonly outcome?: string;
  readonly resource?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly export?: boolean;
  readonly newest?: boolean;
}

export type AuditStreamFilters = Omit<
  AuditQueryFilters,
  "limit" | "cursor" | "export" | "newest"
>;

export interface AuditQueryResult {
  readonly events: readonly ChainedAuditEvent[];
  readonly cursor?: string;
  readonly total?: number;
  /** the read stopped at a load limit, so total is a lower bound */
  readonly truncated?: boolean;
}

export interface AuditVerifyResult {
  readonly valid: boolean;
  readonly eventsChecked: number;
  readonly brokenAt?: number;
  readonly hmacValid?: boolean;
  readonly hmacChecked?: number;
  readonly hmacFailed?: number;
  readonly message: string;
}

function dateRange(since?: string, until?: string): string[] {
  const start = since
    ? new Date(since)
    : new Date(Date.now() - 24 * 60 * 60 * 1000);
  const end = until ? new Date(until) : new Date();
  if (isNaN(start.getTime())) {
    throw new Error(`Invalid 'since' date: "${since}"`);
  }
  if (isNaN(end.getTime())) {
    throw new Error(`Invalid 'until' date: "${until}"`);
  }
  const dates: string[] = [];
  const current = new Date(start);
  current.setUTCHours(0, 0, 0, 0);
  while (current <= end) {
    dates.push(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

interface LoadedEvents {
  readonly events: ChainedAuditEvent[];
  readonly truncated: boolean;
}

/** a run of consecutive sequences, verified within; only its ends are kept to link it to its neighbours */
interface ChainRun {
  readonly first: ChainedAuditEvent;
  readonly lastSequence: number;
  readonly lastDigest: string;
}

function isChained(event: ChainedAuditEvent): boolean {
  return event.version === 1 && typeof event.sequence === "number" &&
    typeof event.digest === "string";
}

// ties keep write order, then id, so a cut keeps the same events from one request to the next
function byTimestamp(a: ChainedAuditEvent, b: ChainedAuditEvent): number {
  const byTime = a.timestamp.localeCompare(b.timestamp);
  if (byTime !== 0) return byTime;
  const aChained = typeof a.sequence === "number";
  const bChained = typeof b.sequence === "number";
  if (aChained && bChained && a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  if (aChained !== bChained) return aChained ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function readEventFile(
  store: AuditStore,
  key: string,
): Promise<ChainedAuditEvent[]> {
  const data = await store.get(key);
  if (!data) return [];
  const events: ChainedAuditEvent[] = [];
  for (const line of new TextDecoder().decode(data).split("\n")) {
    if (!line.trim()) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (typeof event === "object" && event !== null) {
        events.push(event as ChainedAuditEvent);
      }
    } catch {
      // skip malformed lines
    }
  }
  return events;
}

// newest reads the dates newest first and cuts the oldest events; dates partition by
// event timestamp, so either way no unread date holds an event past the kept end
async function loadEvents(
  store: AuditStore,
  dates: string[],
  matches: (event: ChainedAuditEvent) => boolean,
  newest = false,
): Promise<LoadedEvents> {
  const events: ChainedAuditEvent[] = [];
  let truncated = false;
  let scanned = 0;
  const cut = () => {
    events.sort(byTimestamp);
    if (newest) events.splice(0, events.length - MAX_LOADED_EVENTS);
    else events.length = MAX_LOADED_EVENTS;
    truncated = true;
  };
  const order = newest ? [...dates].reverse() : dates;
  for (const [index, date] of order.entries()) {
    const keys = await store.list(`events/${date}/`);
    for (const key of keys) {
      for (const event of await readEventFile(store, key)) {
        scanned++;
        try {
          if (matches(event)) events.push(event);
        } catch {
          // skip events too malformed to filter
        }
      }
      // trimmed at twice the cap, so a day of many small files is not sorted per file
      if (events.length > 2 * MAX_LOADED_EVENTS) cut();
    }
    if (events.length > MAX_LOADED_EVENTS) cut();
    // files within a date are in no time order, so the date that crosses the cap is read to its end
    if (truncated) break;
    if (scanned >= MAX_SCANNED_EVENTS && index < order.length - 1) {
      truncated = true;
      break;
    }
  }
  return { events, truncated };
}

function consecutiveRuns(
  sorted: readonly ChainedAuditEvent[],
): ChainedAuditEvent[][] {
  const runs: ChainedAuditEvent[][] = [];
  for (const event of sorted) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run && last && event.sequence === last.sequence + 1) run.push(event);
    else runs.push([event]);
  }
  return runs;
}

/**
 * action and resource in the stored spelling, so a behavior-spelled filter
 * selects the same events as the model spelling
 */
function canonicalFilters<F extends AuditQueryFilters>(filters: F): F {
  return {
    ...filters,
    action: canonicalOptional(filters.action, canonicalAuditAction),
    actions: filters.actions?.map(canonicalAuditAction),
    resource: canonicalOptional(filters.resource, canonicalAuditResource),
  };
}

function matchesFilters(
  event: ChainedAuditEvent,
  filters: AuditQueryFilters,
): boolean {
  if (filters.since && event.timestamp < filters.since) return false;
  if (filters.until && event.timestamp > filters.until) return false;
  if (filters.principal && event.principalId !== filters.principal) {
    return false;
  }
  if (filters.category && event.category !== filters.category) return false;
  if (
    filters.action && canonicalAuditAction(event.action) !== filters.action
  ) return false;
  if (
    filters.actions &&
    !filters.actions.includes(canonicalAuditAction(event.action))
  ) return false;
  if (filters.outcome && event.outcome !== filters.outcome) return false;
  if (
    filters.resource &&
    `${event.resourceKind}:${event.resourceName}` !== filters.resource
  ) {
    return false;
  }
  return true;
}

export class AuditQueryService {
  readonly #store: AuditStore;
  readonly #hmacKeyRegistry: HmacKeyRegistry | undefined;

  constructor(store: AuditStore, hmacKeyRegistry?: HmacKeyRegistry) {
    this.#store = store;
    this.#hmacKeyRegistry = hmacKeyRegistry;
  }

  async query(filters: AuditQueryFilters): Promise<AuditQueryResult> {
    const dates = dateRange(filters.since, filters.until);
    if (dates.length > MAX_DATE_RANGE_DAYS) {
      throw new Error(
        `Date range too wide: ${dates.length} days exceeds maximum of ${MAX_DATE_RANGE_DAYS}`,
      );
    }
    const matching = canonicalFilters(filters);
    const { events: filtered, truncated } = await loadEvents(
      this.#store,
      dates,
      (e) => matchesFilters(e, matching),
      filters.newest,
    );
    filtered.sort(byTimestamp);
    const cut = truncated ? { truncated: true } : {};
    const maxLimit = filters.export ? MAX_LOADED_EVENTS : MAX_QUERY_LIMIT;
    const limit = Math.min(filters.limit ?? 100, maxLimit);

    // with newest the cursor pages back toward older events, so pages stay anchored as new events arrive
    if (filters.newest) {
      let end = filtered.length;
      if (filters.cursor) {
        end = filtered.findIndex((e) => e.id === filters.cursor);
        if (end === -1) {
          return {
            events: [],
            cursor: undefined,
            total: filtered.length,
            ...cut,
          };
        }
      }
      const start = Math.max(end - limit, 0);
      return {
        events: filtered.slice(start, end),
        cursor: start > 0 ? filtered[start].id : undefined,
        total: filtered.length,
        ...cut,
      };
    }

    let cursorIndex = 0;
    if (filters.cursor) {
      const idx = filtered.findIndex((e) => e.id === filters.cursor);
      if (idx === -1) {
        return {
          events: [],
          cursor: undefined,
          total: filtered.length,
          ...cut,
        };
      }
      cursorIndex = idx + 1;
    }

    const page = filtered.slice(cursorIndex, cursorIndex + limit);
    const nextCursor = cursorIndex + limit < filtered.length
      ? filtered[cursorIndex + limit - 1]?.id
      : undefined;

    return {
      events: page,
      cursor: nextCursor,
      total: filtered.length,
      ...cut,
    };
  }

  async verify(
    since?: string,
    until?: string,
  ): Promise<AuditVerifyResult> {
    const dates = dateRange(since, until);
    if (dates.length > MAX_DATE_RANGE_DAYS) {
      throw new Error(
        `Date range too wide: ${dates.length} days exceeds maximum of ${MAX_DATE_RANGE_DAYS}`,
      );
    }
    // each file is checked as it is read and only run ends are kept, so a range of any size is checked whole
    const runs: ChainRun[] = [];
    let brokenAt: number | undefined;
    const noteBreak = (result: { valid: boolean; brokenAt?: number }) => {
      if (result.valid || result.brokenAt === undefined) return;
      if (brokenAt === undefined || result.brokenAt < brokenAt) {
        brokenAt = result.brokenAt;
      }
    };
    let chainedCount = 0;
    const hmacAll = { checked: 0, failed: 0 };
    const hmacChained = { checked: 0, failed: 0 };
    for (const date of dates) {
      for (const key of await this.#store.list(`events/${date}/`)) {
        const events = await readEventFile(this.#store, key);
        const chained = events.filter(isChained)
          .sort((a, b) => a.sequence - b.sequence);
        this.#countHmac(events, hmacAll);
        this.#countHmac(chained, hmacChained);
        chainedCount += chained.length;
        for (const run of consecutiveRuns(chained)) {
          noteBreak(await verifyChain(run.slice(1), run[0].digest));
          const last = run[run.length - 1];
          runs.push({
            first: run[0],
            lastSequence: last.sequence,
            lastDigest: last.digest,
          });
        }
      }
    }

    if (chainedCount === 0) {
      return {
        valid: true,
        eventsChecked: 0,
        ...this.#hmacFields(hmacAll),
        message: "No chained events found in the specified time range",
      };
    }

    runs.sort((a, b) => a.first.sequence - b.first.sequence);
    const lowest = runs[0].first.sequence;
    const highest = runs.reduce(
      (max, run) => Math.max(max, run.lastSequence),
      lowest,
    );
    const isPartialRange = lowest > 1;

    if (isPartialRange && chainedCount === 1) {
      return {
        valid: true,
        eventsChecked: 0,
        message:
          `Single event in partial range (sequence ${lowest}) — chain continuity cannot be verified without adjacent events`,
      };
    }

    if (!isPartialRange) {
      noteBreak(await verifyChain([runs[0].first], CHAIN_SEED_DIGEST));
    }
    for (let i = 1; i < runs.length; i++) {
      noteBreak(await verifyChain([runs[i].first], runs[i - 1].lastDigest));
    }

    const eventsChecked = isPartialRange ? chainedCount - 1 : chainedCount;
    const hmac = this.#hmacFields(hmacChained);

    if (brokenAt === undefined) {
      return {
        valid: true,
        eventsChecked,
        ...hmac,
        message:
          `Chain integrity verified: ${eventsChecked} events, sequences ${lowest}-${highest}`,
      };
    }

    return {
      valid: false,
      eventsChecked,
      brokenAt,
      ...hmac,
      message: `Chain integrity broken at sequence ${brokenAt}`,
    };
  }

  #countHmac(
    events: readonly ChainedAuditEvent[],
    totals: { checked: number; failed: number },
  ): void {
    const result = this.verifyHmac(events);
    totals.checked += result.checked;
    totals.failed += result.failed;
  }

  #hmacFields(
    totals: { checked: number; failed: number },
  ): { hmacValid?: boolean; hmacChecked?: number; hmacFailed?: number } {
    if (!this.#hmacKeyRegistry) return {};
    return {
      hmacValid: totals.failed === 0,
      hmacChecked: totals.checked,
      hmacFailed: totals.failed,
    };
  }

  // structural check only: each hmacKeyVersion must be a known key and hashed
  // fields well-formed 64-char hex; full re-verification is impossible as the
  // plaintext is not stored
  verifyHmac(
    events: readonly ChainedAuditEvent[],
  ): { valid: boolean; checked: number; failed: number } {
    if (!this.#hmacKeyRegistry) {
      return { valid: true, checked: 0, failed: 0 };
    }
    let checked = 0;
    let failed = 0;
    for (const event of events) {
      if (event.hmacKeyVersion === undefined) continue;
      checked++;
      const ctx = this.#hmacKeyRegistry.contextForVersion(
        event.hmacKeyVersion,
      );
      if (!ctx) {
        failed++;
        continue;
      }
      let fieldValid = true;
      if (!HMAC_HEX_PATTERN.test(event.resourceName)) {
        fieldValid = false;
      }
      if (event.detail !== undefined && !HMAC_HEX_PATTERN.test(event.detail)) {
        fieldValid = false;
      }
      if (
        event.methodName !== undefined &&
        !HMAC_HEX_PATTERN.test(event.methodName)
      ) {
        fieldValid = false;
      }
      if (
        event.decision?.resourceName !== undefined &&
        !HMAC_HEX_PATTERN.test(event.decision.resourceName)
      ) {
        fieldValid = false;
      }
      if (!fieldValid) {
        failed++;
      }
    }
    return { valid: failed === 0, checked, failed };
  }

  async *queryStream(
    filters: AuditStreamFilters,
  ): AsyncGenerator<ChainedAuditEvent[]> {
    const dates = dateRange(filters.since, filters.until);
    if (dates.length > MAX_DATE_RANGE_DAYS) {
      throw new Error(
        `Date range too wide: ${dates.length} days exceeds maximum of ${MAX_DATE_RANGE_DAYS}`,
      );
    }

    const matching = canonicalFilters(filters);
    for (const date of dates) {
      const keys = await this.#store.list(`events/${date}/`);
      for (const key of keys) {
        const data = await this.#store.get(key);
        if (!data) continue;
        const text = new TextDecoder().decode(data);
        const batch: ChainedAuditEvent[] = [];
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line) as ChainedAuditEvent;
            if (matchesFilters(event, matching)) {
              batch.push(event);
            }
          } catch {
            // skip malformed lines
          }
        }
        if (batch.length > 0) {
          yield batch;
        }
      }
    }
  }
}
