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
import { auditDayPrefix, sequenceOfAuditKey } from "./audit_event_key.ts";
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
const PARENT_LOOKBACK_DAYS = 90;
const MAX_NAMED_SEQUENCES = 10;
const LOOKBACK_LIST_DAYS = 7;
const LOOKBACK_READ_CONCURRENCY = 16;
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

/** events of one file that follow each other by digest; only the ends are kept */
interface ChainRun {
  readonly first: ChainedAuditEvent;
  /** the first event's parent is in the same file */
  readonly linked: boolean;
  /** when the event after the first was written */
  secondAt?: string;
  last: ChainedAuditEvent;
}

interface ChainFile {
  readonly key: string;
  readonly date: string;
  readonly runs: readonly ChainRun[];
}

type DigestsBySequence = Map<number, Set<string>>;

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

function addDigest(
  digests: DigestsBySequence,
  sequence: number,
  digest: string,
): void {
  const known = digests.get(sequence);
  if (known) known.add(digest);
  else digests.set(sequence, new Set([digest]));
}

function digestsOf(events: readonly ChainedAuditEvent[]): DigestsBySequence {
  const digests: DigestsBySequence = new Map();
  for (const { sequence, digest } of events) {
    addDigest(digests, sequence, digest);
  }
  return digests;
}

/** serves sharing a store fork the chain, so several events can precede one; the digest says which did */
async function findParent(
  event: ChainedAuditEvent,
  digests: DigestsBySequence,
): Promise<string | undefined> {
  for (const digest of digests.get(event.sequence - 1) ?? []) {
    if ((await verifyChain([event], digest)).valid) return digest;
  }
  return undefined;
}

async function linkedRuns(
  events: readonly ChainedAuditEvent[],
): Promise<ChainRun[]> {
  const digests = digestsOf(events);
  const runs: ChainRun[] = [];
  const byLastDigest = new Map<string, ChainRun>();
  for (const event of events) {
    const parent = await findParent(event, digests);
    let run = parent === undefined ? undefined : byLastDigest.get(parent);
    if (run && parent !== undefined) {
      byLastDigest.delete(parent);
      run.secondAt ??= event.timestamp;
      run.last = event;
    } else {
      run = {
        first: event,
        linked: parent !== undefined,
        last: event,
      };
      runs.push(run);
    }
    byLastDigest.set(event.digest, run);
  }
  return runs;
}

async function withoutParentIn(
  events: readonly ChainedAuditEvent[],
  digests: DigestsBySequence,
): Promise<ChainedAuditEvent[]> {
  const left: ChainedAuditEvent[] = [];
  for (const event of events) {
    if (await findParent(event, digests) === undefined) left.push(event);
  }
  return left;
}

interface LinkedRange {
  /** run starts with no parent in the range */
  readonly orphans: readonly ChainedAuditEvent[];
  /** the events nothing follows, one per chain */
  readonly tips: readonly ChainedAuditEvent[];
  /** when the event after a run start was written, by the start's digest */
  readonly followedAt: ReadonlyMap<string, string>;
}

async function linkRange(
  store: AuditStore,
  files: readonly ChainFile[],
): Promise<LinkedRange> {
  const runs = files.flatMap((file) => file.runs);
  const ends = digestsOf(runs.map((run) => run.last));
  const tips = new Map(runs.map((run) => [run.last.digest, run.last]));
  const followedAt = new Map<string, string>();
  let orphans: ChainedAuditEvent[] = [];
  for (const { first, linked, secondAt } of runs) {
    if (secondAt !== undefined) followedAt.set(first.digest, secondAt);
    if (linked) continue;
    const parent = await findParent(first, ends);
    if (parent === undefined) orphans.push(first);
    else {
      tips.delete(parent);
      followedAt.set(parent, first.timestamp);
    }
  }

  // a fork, or a second copy of an event, can start in the middle of another file's run
  for (const { key, runs } of files) {
    const inside = (sequence: number) =>
      runs.some((run) =>
        run.first.sequence <= sequence && sequence < run.last.sequence
      );
    if (
      !orphans.some((event) => inside(event.sequence - 1)) &&
      ![...tips.values()].some((tip) => inside(tip.sequence))
    ) continue;
    const events = (await readEventFile(store, key)).filter(isChained);
    const digests = digestsOf(events);
    orphans = await withoutParentIn(orphans, digests);
    for (const event of events) {
      const parent = await findParent(event, digests);
      if (parent !== undefined) tips.delete(parent);
    }
  }
  return { orphans, tips: [...tips.values()], followedAt };
}

/** an edited or deleted event leaves the chain before it ending early; retention leaves no such end */
function followsCutChain(
  orphan: ChainedAuditEvent,
  { tips, followedAt }: LinkedRange,
): boolean {
  const next = followedAt.get(orphan.digest);
  return next === undefined ||
    tips.some((tip) => tip.sequence < orphan.sequence && tip.timestamp <= next);
}

/** looks for parents in the days before the range, newest first; an object's name bounds the sequences it holds */
async function linkEarlier(
  store: AuditStore,
  firstDate: string,
  orphans: readonly ChainedAuditEvent[],
): Promise<{ orphans: readonly ChainedAuditEvent[]; earlierEvents: boolean }> {
  let left = orphans;
  let earlierEvents = false;
  const start = Date.parse(`${firstDate}T00:00:00.000Z`);
  for (
    let back = 1;
    left.length > 0 && back <= PARENT_LOOKBACK_DAYS;
    back += LOOKBACK_LIST_DAYS
  ) {
    const count = Math.min(
      LOOKBACK_LIST_DAYS,
      PARENT_LOOKBACK_DAYS - back + 1,
    );
    const days = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        store.list(auditDayPrefix(
          new Date(start - (back + i) * 86_400_000).toISOString().slice(0, 10),
        ))),
    );
    for (const keys of days) {
      if (keys.length > 0) earlierEvents = true;
      const named = keys.map((key) => ({
        key,
        highest: sequenceOfAuditKey(key) ?? Infinity,
      })).sort((a, b) => a.highest - b.highest);
      for (let i = 0; i < named.length && left.length > 0;) {
        const lowestParent = left.reduce(
          (min, event) => Math.min(min, event.sequence - 1),
          Infinity,
        );
        if (named[i].highest < lowestParent) {
          i++;
          continue;
        }
        const batch = named.slice(i, i + LOOKBACK_READ_CONCURRENCY);
        i += batch.length;
        const read = await Promise.all(
          batch.map(({ key }) => readEventFile(store, key)),
        );
        left = await withoutParentIn(
          left,
          digestsOf(read.flat().filter(isChained)),
        );
      }
    }
  }
  return { orphans: left, earlierEvents };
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
    const files: ChainFile[] = [];
    const firstOfInstance = new Map<string, number>();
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
        for (const { instanceId, sequence } of chained) {
          const first = firstOfInstance.get(instanceId);
          if (first === undefined || sequence < first) {
            firstOfInstance.set(instanceId, sequence);
          }
        }
        if (chained.length > 0) {
          files.push({ key, date, runs: await linkedRuns(chained) });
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

    const runs = files.flatMap((file) => file.runs);
    const lowestEvent = runs.reduce(
      (min, { first }) => first.sequence < min.sequence ? first : min,
      runs[0].first,
    );
    const lowest = lowestEvent.sequence;
    const highest = runs.reduce(
      (max, run) => Math.max(max, run.last.sequence),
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

    const linked = await linkRange(this.#store, files);
    const chains = linked.tips.length;
    const broken: ChainedAuditEvent[] = [];
    const unchecked: ChainedAuditEvent[] = [];
    const startedEarlier: ChainedAuditEvent[] = [];
    for (const event of linked.orphans) {
      if (event.sequence <= 1) {
        if (!(await verifyChain([event], CHAIN_SEED_DIGEST)).valid) {
          broken.push(event);
        }
      } else if (isPartialRange && event.digest === lowestEvent.digest) {
        unchecked.push(event);
      } else if (event.sequence === firstOfInstance.get(event.instanceId)) {
        startedEarlier.push(event);
      } else {
        broken.push(event);
      }
    }

    const earlier = await linkEarlier(this.#store, dates[0], startedEarlier);
    // retention can remove the parents of the oldest day's chains, so there a missing parent is no evidence
    const oldestDay = files.filter((file) => file.date === files[0].date)
      .flatMap((file) => file.runs.map((run) => run.first));
    const trimmed = !earlier.earlierEvents &&
        oldestDay.every((event) => event.sequence > 1)
      ? new Set(oldestDay)
      : new Set<ChainedAuditEvent>();
    for (const event of earlier.orphans) {
      const exempt = trimmed.has(event) && !followsCutChain(event, linked);
      (exempt ? unchecked : broken).push(event);
    }

    const eventsChecked = chainedCount - unchecked.length;
    const hmac = this.#hmacFields(hmacChained);

    if (broken.length === 0) {
      const several = chains > 1 ? ` in ${chains} chains` : "";
      const unlinked = [
        ...new Map(unchecked.map((e) => [e.digest, e])).values(),
      ];
      const skipped = unlinked.length > 1
        ? `; ${unlinked.length} events (sequences ${
          unlinked.slice(0, MAX_NAMED_SEQUENCES).map((e) => e.sequence)
            .join(", ")
        }${
          unlinked.length > MAX_NAMED_SEQUENCES ? ", ..." : ""
        }) follow events that are not in the range or are no longer stored, and could not be checked`
        : "";
      return {
        valid: true,
        eventsChecked,
        ...hmac,
        message:
          `Chain integrity verified: ${eventsChecked} events${several}, sequences ${lowest}-${highest}${skipped}`,
      };
    }

    const firstBroken = broken.reduce((min, event) =>
      event.sequence < min.sequence ? event : min
    );
    const writer = firstOfInstance.size > 1
      ? `, in an event of serve instance ${firstBroken.instanceId}`
      : "";
    return {
      valid: false,
      eventsChecked,
      brokenAt: firstBroken.sequence,
      ...hmac,
      message:
        `Chain integrity broken at sequence ${firstBroken.sequence}${writer}`,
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
