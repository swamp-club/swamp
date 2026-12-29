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

import { z } from "zod";
import { maxOf } from "../array_extrema.ts";
import {
  type OrchestratorOwner,
  RecordOwnerField,
} from "../models/worker/orchestrator_owner.ts";
import { generationFromKey } from "./continuation_claim.ts";
import {
  isIdempotencyKey,
  isWaitKey,
  type SignalChain,
  StoredSignalChainSchema,
  WAIT_KEY_FORM,
} from "./signal_wait.ts";
import type { StoredWaitRecord } from "./signal_wait_records.ts";
import {
  isSinglePathSegment,
  raiseSignalStartFloor,
  signalStartFloor,
  type SignalStartFloors,
} from "./signal_start_floor.ts";
import type { SignalItem } from "./workflow_run.ts";
import {
  isWaitScope,
  parseScopedWaitKeyPath,
  sameScopedWaitKey,
  type ScopedWaitKey,
  scopedWaitKey,
  scopedWaitKeyPath,
} from "./wait_scope.ts";

export const SIGNAL_START_PREFIX = "signal-starts/";

/** one marker per item a run holds, for the cap alone: it decides no holder */
export const SIGNAL_OPEN_PREFIX = "signal-open/";

/**
 * how long an ended item's records are kept, and so how late a retry under an
 * idempotency key is still answered with the run it started
 */
export const SIGNAL_START_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const SIGNAL_START_RECORD_MAX_BYTES = 16 * 1024;

/** a retry follows only a lost create, so more means heavy contention */
export const SIGNAL_START_CLAIM_ATTEMPTS = 8;

/** reads of an item before it is given up as changing too fast to read */
const HEAD_READS = 4;

/**
 * how many generations below the highest a repeated idempotency key is looked
 * for: the item's last two starts and the ends above them
 */
const IDEMPOTENCY_GENERATIONS = 4;

const address = {
  workflowId: z.string().refine(
    isSinglePathSegment,
    "must be a single path segment",
  ),
  key: z.string().refine(isWaitKey),
  scope: z.string().refine(isWaitScope).optional(),
  generation: z.number().int().min(1),
  recordedAt: z.string().datetime(),
};

export const SignalStartSchema = z.object({
  kind: z.literal("start"),
  ...address,
  runId: z.string().uuid(),
  /** the name the start was authorized for; ids are not unique */
  workflowName: z.string().min(1),
  receiptId: z.string().uuid(),
  receivedAt: z.string().datetime(),
  submittedBy: z.string().min(1),
  idempotencyKey: z.string().refine(isIdempotencyKey).optional(),
  chain: StoredSignalChainSchema,
  /** the receipt of the held signal this start was made from */
  fromHold: z.string().uuid().optional(),
  /** the serve that claimed the item; none in a record an older serve wrote */
  owner: RecordOwnerField,
  /** times the run was started again after it was lost before being recorded */
  restarts: z.number().int().min(1).optional(),
  /** the run of the end this start was claimed over */
  after: z.string().uuid().optional(),
  /** the floor an item with no records was claimed over */
  floor: z.number().int().min(0).optional(),
});

export type SignalStart = z.infer<typeof SignalStartSchema>;

export const SignalStartEndSchema = z.object({
  kind: z.literal("end"),
  ...address,
  runId: z.string().uuid(),
  workflowName: z.string().min(1),
  /** refused, or lost before it was recorded: its start names no run */
  notStarted: z.literal(true).optional(),
  /** its run is never started again, though a signal sent again starts one */
  givenUp: z.literal(true).optional(),
  /** made for a run nobody recorded, so it counts only over its start */
  unrecorded: z.literal(true).optional(),
});

export type SignalStartEnd = z.infer<typeof SignalStartEndSchema>;

/** the item is being removed and reads as one with no records */
export const SignalStartRetiredSchema = z.object({
  kind: z.literal("retired"),
  ...address,
});

export type SignalStartRetired = z.infer<typeof SignalStartRetiredSchema>;

export const SignalStartRecordSchema = z.discriminatedUnion("kind", [
  SignalStartSchema,
  SignalStartEndSchema,
  SignalStartRetiredSchema,
]);

export type SignalStartRecord = z.infer<typeof SignalStartRecordSchema>;

export type SignalStartAddress = ScopedWaitKey & {
  readonly generation: number;
};

export function signalStartAddressOf(
  record: SignalStartRecord,
): SignalStartAddress {
  return { ...scopedWaitKey(record), generation: record.generation };
}

export function signalStartWorkflowPrefix(workflowId: string): string {
  if (!isSinglePathSegment(workflowId)) {
    throw new Error(
      `Not a workflow id a signal start can be kept under: ${workflowId}`,
    );
  }
  return `${SIGNAL_START_PREFIX}${workflowId}/`;
}

export function signalStartPrefix(at: ScopedWaitKey): string {
  if (!isSinglePathSegment(at.workflowId)) {
    throw new Error(
      `Not a workflow id a signal start can be kept under: ${at.workflowId}`,
    );
  }
  if (!isWaitKey(at.key)) {
    throw new Error(`A signal key must be ${WAIT_KEY_FORM}, got ${at.key}.`);
  }
  return `${SIGNAL_START_PREFIX}${scopedWaitKeyPath(at)}`;
}

export function signalStartRecordKey(at: SignalStartAddress): string {
  if (!Number.isSafeInteger(at.generation) || at.generation < 1) {
    throw new Error(`Not a signal start generation: ${at.generation}`);
  }
  return `${signalStartPrefix(at)}${at.generation}`;
}

export function signalStartAddressFromKey(
  storeKey: string,
): SignalStartAddress | undefined {
  if (!storeKey.startsWith(SIGNAL_START_PREFIX)) return undefined;
  const parsed = parseScopedWaitKeyPath(
    storeKey.slice(SIGNAL_START_PREFIX.length),
    1,
  );
  if (!parsed) return undefined;
  const generation = generationFromKey(storeKey);
  if (
    generation === undefined || !isSinglePathSegment(parsed.at.workflowId) ||
    !isWaitKey(parsed.at.key)
  ) return undefined;
  return { ...parsed.at, generation };
}

export function signalOpenWorkflowPrefix(workflowId: string): string {
  return SIGNAL_OPEN_PREFIX +
    signalStartWorkflowPrefix(workflowId).slice(SIGNAL_START_PREFIX.length);
}

export function signalOpenKey(at: SignalStartAddress): string {
  return SIGNAL_OPEN_PREFIX +
    signalStartRecordKey(at).slice(SIGNAL_START_PREFIX.length);
}

export function signalOpenAddressFromKey(
  storeKey: string,
): SignalStartAddress | undefined {
  if (!storeKey.startsWith(SIGNAL_OPEN_PREFIX)) return undefined;
  return signalStartAddressFromKey(
    SIGNAL_START_PREFIX + storeKey.slice(SIGNAL_OPEN_PREFIX.length),
  );
}

export function encodeSignalStartRecord(record: SignalStartRecord): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(record));
}

/**
 * a record that is too large, unparseable, or at another address than it is
 * stored under is unreadable, never absent
 */
export function decodeSignalStartRecord(
  bytes: Uint8Array | null,
  expected: SignalStartAddress,
): StoredWaitRecord<SignalStartRecord> {
  if (bytes === null) return { kind: "absent" };
  if (bytes.byteLength > SIGNAL_START_RECORD_MAX_BYTES) {
    return { kind: "unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = SignalStartRecordSchema.safeParse(raw);
  if (!parsed.success) return { kind: "unreadable" };
  const record = parsed.data;
  return sameScopedWaitKey(scopedWaitKey(record), expected) &&
      record.generation === expected.generation
    ? { kind: "found", record }
    : { kind: "unreadable" };
}

export type SignalStartHead =
  /** retired is the generation of the record a removal in progress left */
  | { readonly kind: "none"; readonly retired?: number }
  | { readonly kind: "found"; readonly record: SignalStart | SignalStartEnd }
  | { readonly kind: "unreadable"; readonly generation: number };

export interface SignalStartItem {
  readonly at: ScopedWaitKey;
  readonly generations: readonly number[];
}

export interface SignalStartRecords extends SignalStartFloors {
  /**
   * learn whether you won by comparing the returned record with your own,
   * never from the create itself
   */
  createSignalStartRecord(
    record: SignalStartRecord,
  ): Promise<StoredWaitRecord<SignalStartRecord>>;

  findSignalStartRecord(
    at: SignalStartAddress,
  ): Promise<StoredWaitRecord<SignalStartRecord>>;

  /** every item, or one workflow's, read from names alone */
  listSignalStartItems(workflowId?: string): Promise<SignalStartItem[]>;

  /** read from names alone */
  listSignalStartGenerations(at: ScopedWaitKey): Promise<number[]>;

  removeSignalStartRecord(at: SignalStartAddress): Promise<void>;

  /** items of the workflow a run holds, counted from their markers alone */
  countOpenSignalStarts(workflowId: string): Promise<number>;

  listOpenSignalStarts(): Promise<SignalStartAddress[]>;

  markSignalStartOpen(at: SignalStartAddress): Promise<void>;

  unmarkSignalStartOpen(at: SignalStartAddress): Promise<void>;

  /** its records, markers and floors, and the payloads kept for its starts */
  removeSignalStartRecordsOfWorkflow(workflowId: string): Promise<void>;
}

type HeadReads = Pick<
  SignalStartRecords,
  "listSignalStartGenerations" | "findSignalStartRecord"
>;

/**
 * the item's highest record that counts; one written after its item was removed
 * is passed over
 */
export async function signalStartHead(
  store: HeadReads,
  at: ScopedWaitKey,
): Promise<SignalStartHead> {
  let highest = 0;
  for (let attempt = 0; attempt < HEAD_READS; attempt++) {
    const generations = await store.listSignalStartGenerations(at);
    generations.sort((a, b) => b - a);
    highest = generations[0] ?? 0;
    const head = await headAmong(store, at, generations);
    if (head !== undefined) return head;
  }
  // a listing that keeps naming records that are gone says nothing true
  return { kind: "unreadable", generation: highest };
}

/** undefined when a listed record is gone: the listing is out of date */
async function headAmong(
  store: HeadReads,
  at: ScopedWaitKey,
  generations: readonly number[],
): Promise<SignalStartHead | undefined> {
  for (const generation of generations) {
    const stored = await store.findSignalStartRecord({ ...at, generation });
    if (stored.kind === "absent") return undefined;
    if (stored.kind === "unreadable") return { kind: "unreadable", generation };
    const { record } = stored;
    if (record.kind === "retired") return { kind: "none", retired: generation };
    const counts = await countsAt(store, at, record, generations);
    if (counts === "outdated") return undefined;
    if (counts === "void") continue;
    if (counts !== "counts") return { kind: "unreadable", generation: counts };
    return { kind: "found", record };
  }
  return { kind: "none" };
}

/**
 * a start counts over the end it was claimed over, an unrecorded end over its
 * start; either can be written after its item was removed
 */
async function countsAt(
  store: HeadReads,
  at: ScopedWaitKey,
  record: SignalStart | SignalStartEnd,
  generations: readonly number[],
): Promise<"counts" | "void" | "outdated" | number> {
  const under = record.kind === "start"
    ? record.after
    : record.unrecorded && record.runId;
  if (under === undefined) return "counts";
  const generation = record.generation - 1;
  const below = await store.findSignalStartRecord({ ...at, generation });
  if (below.kind === "unreadable") return generation;
  if (below.kind === "absent") {
    return generations.includes(generation) ? "outdated" : "void";
  }
  if (
    below.record.kind !== (record.kind === "start" ? "end" : "start") ||
    below.record.runId !== under
  ) return "void";
  // an end's start held the item, whatever that start was claimed over
  return below.record.kind === "end"
    ? await countsAt(store, at, below.record, generations)
    : "counts";
}

export interface SignalStartRequest {
  workflowId: string;
  workflowName: string;
  key: string;
  scope?: string;
  runId: string;
  receiptId: string;
  receivedAt: string;
  submittedBy: string;
  idempotencyKey?: string;
  chain?: SignalChain;
  fromHold?: string;
  owner?: OrchestratorOwner;
  restarts?: number;
}

export type SignalStartClaim =
  | { readonly kind: "acquired"; readonly start: SignalStart }
  /** a run started for the item has not ended */
  | { readonly kind: "held"; readonly start: SignalStart }
  | { readonly kind: "unreadable" }
  | { readonly kind: "contended" };

/**
 * a record whose scope differs from the one asked for shares only its hash, so
 * it says nothing about this item and is unreadable to it
 */
function forItem(
  highest: SignalStartHead,
  scope: string | undefined,
): SignalStartHead {
  return highest.kind === "found" && highest.record.scope !== scope
    ? { kind: "unreadable", generation: highest.record.generation }
    : highest;
}

export async function currentSignalStart(
  store: HeadReads,
  item: { workflowId: string; key: string; scope?: string },
): Promise<
  | { readonly kind: "held"; readonly start: SignalStart }
  | { readonly kind: "free" }
  | { readonly kind: "unreadable" }
> {
  const highest = forItem(
    await signalStartHead(store, scopedWaitKey(item)),
    item.scope,
  );
  if (highest.kind === "unreadable") return { kind: "unreadable" };
  if (highest.kind === "found" && highest.record.kind === "start") {
    return { kind: "held", start: highest.record };
  }
  return { kind: "free" };
}

/**
 * the item and the signal's idempotency key are taken in one create, so two
 * signals for one item, or one signal twice, start one run
 */
export async function claimSignalStart(
  store:
    & HeadReads
    & Pick<
      SignalStartRecords,
      | "createSignalStartRecord"
      | "removeSignalStartRecord"
      | "listSignalStartFloors"
      | "markSignalStartOpen"
    >,
  request: SignalStartRequest,
  now: Date,
): Promise<SignalStartClaim> {
  const at = scopedWaitKey(request);
  for (let attempt = 0; attempt < SIGNAL_START_CLAIM_ATTEMPTS; attempt++) {
    // before the item: a removal raises the floor first, so an item it emptied
    // is never claimed over the floor from before
    const floor = await signalStartFloor(store, request.workflowId);
    const head = forItem(await signalStartHead(store, at), request.scope);
    if (head.kind === "unreadable") return { kind: "unreadable" };
    if (head.kind === "found" && head.record.kind === "start") {
      return { kind: "held", start: head.record };
    }
    if (head.kind === "none" && (head.retired ?? 0) > floor) continue;
    const start: SignalStart = {
      kind: "start",
      workflowId: request.workflowId,
      key: request.key,
      ...(request.scope !== undefined ? { scope: request.scope } : {}),
      generation: (head.kind === "found" ? head.record.generation : floor) + 1,
      ...(head.kind === "found" ? { after: head.record.runId } : { floor }),
      recordedAt: now.toISOString(),
      runId: request.runId,
      workflowName: request.workflowName,
      receiptId: request.receiptId,
      receivedAt: request.receivedAt,
      submittedBy: request.submittedBy,
      ...(request.idempotencyKey !== undefined
        ? { idempotencyKey: request.idempotencyKey }
        : {}),
      ...(request.chain !== undefined ? { chain: { ...request.chain } } : {}),
      ...(request.fromHold !== undefined ? { fromHold: request.fromHold } : {}),
      ...(request.owner !== undefined ? { owner: { ...request.owner } } : {}),
      ...(request.restarts !== undefined ? { restarts: request.restarts } : {}),
    };
    const stored = await store.createSignalStartRecord(start);
    if (
      // the run id, not the receipt: two releases of one held signal share
      // its receipt, and only one of them starts a run. Two serves starting a
      // lost run again share its run id, so the owner decides between them
      stored.kind !== "found" || stored.record.kind !== "start" ||
      stored.record.runId !== start.runId ||
      stored.record.owner?.instanceId !== start.owner?.instanceId
    ) continue; // another claimant, an end or a removal took the generation
    if (await stands(store, stored.record)) {
      await bestEffort(() =>
        store.markSignalStartOpen({ ...at, generation: start.generation })
      );
      return { kind: "acquired", start: stored.record };
    }
    await store.removeSignalStartRecord({
      ...at,
      generation: start.generation,
    });
  }
  return { kind: "contended" };
}

/**
 * read after the create, since the item may have been removed between the read
 * and the create. A floor raised meanwhile may have let another claimant start
 * above this one, so an item claimed over an old floor is given up
 */
async function stands(
  store: HeadReads & Pick<SignalStartRecords, "listSignalStartFloors">,
  start: SignalStart,
): Promise<boolean> {
  return await isHead(store, start) && await floorIsAsClaimed(store, start);
}

async function isHead(store: HeadReads, start: SignalStart): Promise<boolean> {
  const head = await signalStartHead(store, scopedWaitKey(start));
  return head.kind === "found" && head.record.kind === "start" &&
    head.record.runId === start.runId &&
    head.record.generation === start.generation;
}

async function floorIsAsClaimed(
  store: Pick<SignalStartRecords, "listSignalStartFloors">,
  start: SignalStart,
): Promise<boolean> {
  return start.floor === undefined ||
    await signalStartFloor(store, start.workflowId) === start.floor;
}

/** a marker serves the cap alone and the sweep puts it right */
async function bestEffort(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch {
    return;
  }
}

/**
 * answers ended also when the start is no longer the item's highest record,
 * since then the item was released or removed before
 */
export async function endSignalStart(
  store:
    & HeadReads
    & Pick<
      SignalStartRecords,
      | "createSignalStartRecord"
      | "removeSignalStartRecord"
      | "unmarkSignalStartOpen"
    >,
  start: SignalStart,
  now: Date,
  options: { notStarted?: boolean; unrecorded?: boolean; givenUp?: boolean } =
    {},
): Promise<"ended" | "unreadable"> {
  const at = scopedWaitKey(start);
  for (let attempt = 0; attempt < SIGNAL_START_CLAIM_ATTEMPTS; attempt++) {
    const head = await signalStartHead(store, at);
    if (head.kind === "unreadable") return "unreadable";
    if (
      head.kind === "none" || head.record.generation !== start.generation ||
      head.record.runId !== start.runId
    ) return "ended";
    const end: SignalStartEnd = {
      kind: "end",
      workflowId: start.workflowId,
      key: start.key,
      ...(start.scope !== undefined ? { scope: start.scope } : {}),
      generation: start.generation + 1,
      recordedAt: now.toISOString(),
      runId: start.runId,
      workflowName: start.workflowName,
      ...(options.notStarted ? { notStarted: true as const } : {}),
      ...(options.givenUp ? { givenUp: true as const } : {}),
      ...(options.unrecorded || options.notStarted
        ? { unrecorded: true as const }
        : {}),
    };
    const stored = await store.createSignalStartRecord(end);
    // a removal can have retired the item first: read again
    if (
      stored.kind === "found" && stored.record.kind === "end" &&
      stored.record.runId === start.runId
    ) {
      await bestEffort(() =>
        store.unmarkSignalStartOpen({ ...at, generation: start.generation })
      );
      await pruneSignalStarts(store, at);
      return "ended";
    }
  }
  return "unreadable";
}

/**
 * the order keeps two claimants apart: floor, then the retired record, then the
 * rest, lowest first
 */
export async function removeSignalStartItem(
  store: Pick<
    SignalStartRecords,
    | keyof SignalStartFloors
    | "createSignalStartRecord"
    | "findSignalStartRecord"
    | "listSignalStartGenerations"
    | "removeSignalStartRecord"
    | "unmarkSignalStartOpen"
  >,
  head: SignalStart | SignalStartEnd,
  now: Date,
): Promise<"removed" | "taken"> {
  const at = scopedWaitKey(head);
  let generation = head.generation + 1;
  if (!await retireSignalStart(store, head, generation, now)) {
    const above = await aboveVoidRecords(store, head);
    if (
      above === undefined || !await retireSignalStart(store, head, above, now)
    ) return "taken";
    generation = above;
  }
  if (head.kind === "start") {
    await bestEffort(() =>
      store.unmarkSignalStartOpen({ ...at, generation: head.generation })
    );
  }
  await clearRetiredSignalStart(store, at, generation);
  return "removed";
}

/** false when another record has the generation */
async function retireSignalStart(
  store:
    & SignalStartFloors
    & Pick<SignalStartRecords, "createSignalStartRecord">,
  head: SignalStart | SignalStartEnd,
  generation: number,
  now: Date,
): Promise<boolean> {
  await raiseSignalStartFloor(store, head.workflowId, generation);
  const stored = await store.createSignalStartRecord({
    kind: "retired",
    workflowId: head.workflowId,
    key: head.key,
    ...(head.scope !== undefined ? { scope: head.scope } : {}),
    generation,
    recordedAt: now.toISOString(),
  });
  return stored.kind === "absent" ||
    (stored.kind === "found" && stored.record.kind === "retired");
}

/**
 * a record that does not count can hold the generation above the head, where
 * neither an end nor a removal then fits; undefined when one there counts
 */
async function aboveVoidRecords(
  store: HeadReads,
  head: SignalStart | SignalStartEnd,
): Promise<number | undefined> {
  const at = scopedWaitKey(head);
  const generations = await store.listSignalStartGenerations(at);
  generations.sort((a, b) => b - a);
  const highest = await headAmong(store, at, generations);
  return highest?.kind === "found" && highest.record.kind === head.kind &&
      highest.record.generation === head.generation &&
      highest.record.runId === head.runId
    ? generations[0] + 1
    : undefined;
}

/**
 * releases the item of a run nobody recorded. Its claimant may have stopped
 * before it looked again, so the look is made for it: ending a start that never
 * held the item would let the next claim run beside the one that does
 */
export async function releaseUnrecordedSignalStart(
  store:
    & Parameters<typeof endSignalStart>[0]
    & Parameters<typeof removeSignalStartItem>[0],
  start: SignalStart,
  now: Date,
  options: { notStarted: boolean; mayRemove: () => Promise<boolean> },
): Promise<"released" | "unreadable"> {
  if (
    await isHead(store, start) && !await floorIsAsClaimed(store, start) &&
    await options.mayRemove() &&
    await removeSignalStartItem(store, start, now) === "removed"
  ) return "released";
  const ended = await endSignalStart(store, start, now, {
    notStarted: options.notStarted,
    unrecorded: true,
  });
  return ended === "ended" ? "released" : "unreadable";
}

/** also finishes a removal that was cut off; the retired record goes last */
export async function clearRetiredSignalStart(
  store: Pick<
    SignalStartRecords,
    "listSignalStartGenerations" | "removeSignalStartRecord"
  >,
  at: ScopedWaitKey,
  retired: number,
): Promise<void> {
  const generations = await store.listSignalStartGenerations(at);
  for (const generation of generations.sort((a, b) => a - b)) {
    if (generation > retired) return;
    await store.removeSignalStartRecord({ ...at, generation });
  }
}

/** for an item with records of which none counts: starts nothing holds */
export async function clearVoidSignalStarts(
  store: HeadReads & Pick<SignalStartRecords, "removeSignalStartRecord">,
  item: SignalStartItem,
): Promise<void> {
  const head = await headAmong(
    store,
    item.at,
    item.generations.toSorted((a, b) => b - a),
  );
  if (head?.kind !== "none" || head.retired !== undefined) return;
  for (const generation of item.generations) {
    await store.removeSignalStartRecord({ ...item.at, generation });
  }
}

/**
 * keeps the records findSignalStart reads and never the highest, whose
 * generation the next claim and end build on; best effort, as the next end of
 * the item prunes again
 */
async function pruneSignalStarts(
  store: Pick<
    SignalStartRecords,
    "listSignalStartGenerations" | "removeSignalStartRecord"
  >,
  at: ScopedWaitKey,
): Promise<void> {
  try {
    const generations = await store.listSignalStartGenerations(at);
    const floor = (maxOf(generations) ?? 0) - IDEMPOTENCY_GENERATIONS;
    for (const generation of generations) {
      if (generation > floor) continue;
      await store.removeSignalStartRecord({ ...at, generation });
    }
  } catch {
    return;
  }
}

/** newest first, from the item's latest few records only */
async function* latestStarts(
  store: HeadReads,
  item: { workflowId: string; key: string; scope?: string },
): AsyncGenerator<{ start: SignalStart; end?: SignalStartEnd }> {
  const at = scopedWaitKey(item);
  const head = await signalStartHead(store, at);
  if (head.kind !== "found") return;
  const top = head.record.generation;
  let above: SignalStartRecord | undefined;
  for (let each = top; each > top - IDEMPOTENCY_GENERATIONS; each--) {
    if (each < 1) break;
    const stored = each === top
      ? head
      : await store.findSignalStartRecord({ ...at, generation: each });
    const record = stored.kind === "found" ? stored.record : undefined;
    // below the highest, only a start its own end sits on ever held the item
    const end = above?.kind === "end" && record?.kind === "start" &&
        above.runId === record.runId
      ? above
      : undefined;
    if (
      record?.kind === "start" && record.scope === item.scope &&
      (each === top || end !== undefined)
    ) yield { start: record, ...(end !== undefined ? { end } : {}) };
    above = record;
  }
}

/**
 * a key names a start of its sender only, as it names a signal of theirs on a
 * wait; looks only at the item's latest few records, and never at a start that
 * names no run
 */
export async function findSignalStart(
  store: HeadReads,
  item: { workflowId: string; key: string; scope?: string },
  matches: (start: SignalStart) => boolean,
): Promise<SignalStart | undefined> {
  for await (const { start, end } of latestStarts(store, item)) {
    if (!end?.notStarted && matches(start)) return start;
  }
  return undefined;
}

/**
 * whether a start shows that the lost run must not start again. Only "over"
 * stays true: a live start can still be lost, and its run then needs the
 * payload kept for it
 */
export async function lostRunIsOver(
  store: HeadReads,
  lost: SignalStart,
  replaces: (start: SignalStart) => boolean,
  claimed?: SignalStart,
): Promise<"over" | "live" | "no"> {
  let live = false;
  for await (const { start, end } of latestStarts(store, lost)) {
    if (start.generation === claimed?.generation) continue;
    const same = start.runId === lost.runId;
    if (!same && !replaces(start)) continue;
    if (end === undefined) live = true;
    else if (!end.notStarted || (same && end.givenUp)) return "over";
  }
  return live ? "live" : "no";
}

/**
 * whether the start has an end after which its run never starts again. Read
 * from the end itself, since another serve may have written a different one
 */
export async function isOverForGood(
  store: Pick<SignalStartRecords, "findSignalStartRecord">,
  start: SignalStart,
): Promise<boolean> {
  const stored = await store.findSignalStartRecord({
    ...scopedWaitKey(start),
    generation: start.generation + 1,
  });
  return stored.kind === "found" && stored.record.kind === "end" &&
    stored.record.runId === start.runId &&
    (!stored.record.notStarted || stored.record.givenUp === true);
}

/** the starts findSignalStart passes over because they name no run */
export async function findUnrecordedStarts(
  store: HeadReads,
  item: { workflowId: string; key: string; scope?: string },
  matches: (start: SignalStart) => boolean,
): Promise<SignalStart[]> {
  const found: SignalStart[] = [];
  for await (const { start, end } of latestStarts(store, item)) {
    if (end?.notStarted && matches(start)) found.push(start);
  }
  return found;
}

/**
 * items of one workflow whose runs have not ended; a sender inventing scope
 * values past it is refused, as one is past the unclaimed pending scopes
 */
export const MAX_OPEN_SIGNAL_STARTS = 1000;

export function signalStartItems(
  storeKeys: Iterable<string>,
): SignalStartItem[] {
  const items = new Map<string, { at: ScopedWaitKey; generations: number[] }>();
  for (const storeKey of storeKeys) {
    const found = signalStartAddressFromKey(storeKey);
    if (found === undefined) continue;
    const { generation, ...at } = found;
    const path = scopedWaitKeyPath(at);
    const item = items.get(path);
    if (item) item.generations.push(generation);
    else items.set(path, { at, generations: [generation] });
  }
  return [...items.values()];
}

/** an end is never odd, so an item with an even highest record needs no read */
export function mayBeOpen(item: SignalStartItem): boolean {
  return (maxOf(item.generations) ?? 0) % 2 === 1;
}

export function sentBy(
  sent: { idempotencyKey: string; submittedBy: string },
): (start: SignalStart) => boolean {
  return (start) =>
    start.idempotencyKey === sent.idempotencyKey &&
    start.submittedBy === sent.submittedBy;
}

export function signalItemOf(
  start: Pick<SignalStart, "workflowId" | "key" | "scope">,
): SignalItem {
  const { key, scopeHash } = scopedWaitKey(start);
  return scopeHash === undefined ? { key } : { key, scopeHash };
}

/** reads the one item the run recorded; a run without one lists the workflow */
export async function endSignalStartOfRun(
  store: Parameters<typeof endSignalStartsOfRuns>[0],
  run: { id: string; workflowId: string; signalItem?: SignalItem },
  now: Date,
): Promise<void> {
  if (!run.signalItem) {
    await endSignalStartsOfRuns(store, new Set([run.id]), now, run.workflowId);
    return;
  }
  const highest = await signalStartHead(store, {
    workflowId: run.workflowId,
    key: run.signalItem.key,
    scopeHash: run.signalItem.scopeHash,
  });
  if (
    highest.kind === "found" && highest.record.kind === "start" &&
    highest.record.runId === run.id
  ) {
    await endSignalStart(store, highest.record, now);
  }
}

/**
 * the items these runs hold are released; lists every record name and reads
 * each held item, so it is for deleting runs and runs that recorded no item
 */
export async function endSignalStartsOfRuns(
  store:
    & Parameters<typeof endSignalStart>[0]
    & Pick<SignalStartRecords, "listSignalStartItems">,
  runIds: ReadonlySet<string>,
  now: Date,
  workflowId?: string,
): Promise<SignalStart[]> {
  const ended: SignalStart[] = [];
  if (runIds.size === 0) return ended;
  for (const item of await store.listSignalStartItems(workflowId)) {
    if (!mayBeOpen(item)) continue;
    const head = await signalStartHead(store, item.at);
    if (head.kind !== "found" || head.record.kind !== "start") continue;
    const start = head.record;
    if (!runIds.has(start.runId)) continue;
    if (await endSignalStart(store, start, now) === "ended") ended.push(start);
  }
  return ended;
}
