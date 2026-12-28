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

export const SIGNAL_START_RECORD_MAX_BYTES = 16 * 1024;

/** a retry follows only a lost create, so more means heavy contention */
export const SIGNAL_START_CLAIM_ATTEMPTS = 8;

/**
 * how many generations below the highest a repeated idempotency key is looked
 * for: the item's last two starts and the ends above them
 */
const IDEMPOTENCY_GENERATIONS = 4;

function isSinglePathSegment(id: string): boolean {
  return id.length > 0 && !/[\\/]/.test(id) && id !== "." && id !== "..";
}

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
});

export type SignalStart = z.infer<typeof SignalStartSchema>;

export const SignalStartEndSchema = z.object({
  kind: z.literal("end"),
  ...address,
  runId: z.string().uuid(),
  workflowName: z.string().min(1),
  /** refused, or lost before it was recorded: its start names no run */
  notStarted: z.literal(true).optional(),
});

export type SignalStartEnd = z.infer<typeof SignalStartEndSchema>;

export const SignalStartRecordSchema = z.discriminatedUnion("kind", [
  SignalStartSchema,
  SignalStartEndSchema,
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

export type HighestSignalStartRecord =
  | { readonly kind: "none" }
  | { readonly kind: "found"; readonly record: SignalStartRecord }
  | { readonly kind: "unreadable"; readonly generation: number };

export interface SignalStartRecords {
  highestSignalStartRecord(
    at: ScopedWaitKey,
  ): Promise<HighestSignalStartRecord>;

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

  /**
   * the highest record of every held item, or of one workflow's; an ended
   * item's only when its path is in endedOf, so ended items cost no reads
   */
  listSignalStartHeads(
    workflowId?: string,
    endedOf?: ReadonlySet<string>,
  ): Promise<SignalStartRecord[]>;

  /** read from names alone */
  listSignalStartGenerations(at: ScopedWaitKey): Promise<number[]>;

  removeSignalStartRecord(at: SignalStartAddress): Promise<void>;

  /** items of the workflow a run holds, counted from record names alone */
  countOpenSignalStarts(workflowId: string): Promise<number>;

  /** the payloads kept for its starts go with them */
  removeSignalStartRecordsOfWorkflow(workflowId: string): Promise<void>;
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
  highest: HighestSignalStartRecord,
  scope: string | undefined,
): HighestSignalStartRecord {
  return highest.kind === "found" && highest.record.scope !== scope
    ? { kind: "unreadable", generation: highest.record.generation }
    : highest;
}

export async function currentSignalStart(
  store: Pick<SignalStartRecords, "highestSignalStartRecord">,
  item: { workflowId: string; key: string; scope?: string },
): Promise<
  | { readonly kind: "held"; readonly start: SignalStart }
  | { readonly kind: "free" }
  | { readonly kind: "unreadable" }
> {
  const highest = forItem(
    await store.highestSignalStartRecord(scopedWaitKey(item)),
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
  store: Pick<
    SignalStartRecords,
    "highestSignalStartRecord" | "createSignalStartRecord"
  >,
  request: SignalStartRequest,
  now: Date,
): Promise<SignalStartClaim> {
  const at = scopedWaitKey(request);
  for (let attempt = 0; attempt < SIGNAL_START_CLAIM_ATTEMPTS; attempt++) {
    const highest = forItem(
      await store.highestSignalStartRecord(at),
      request.scope,
    );
    if (highest.kind === "unreadable") return { kind: "unreadable" };
    if (highest.kind === "found" && highest.record.kind === "start") {
      return { kind: "held", start: highest.record };
    }
    const start: SignalStart = {
      kind: "start",
      workflowId: request.workflowId,
      key: request.key,
      ...(request.scope !== undefined ? { scope: request.scope } : {}),
      generation: (highest.kind === "found" ? highest.record.generation : 0) +
        1,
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
      stored.kind === "found" && stored.record.kind === "start" &&
      stored.record.runId === start.runId &&
      stored.record.owner?.instanceId === start.owner?.instanceId
    ) return { kind: "acquired", start: stored.record };
    // another claimant or an end took the generation: read again
  }
  return { kind: "contended" };
}

/**
 * answers ended also when a later generation already sits above the start,
 * since then the item was released before
 */
export async function endSignalStart(
  store: Pick<
    SignalStartRecords,
    | "highestSignalStartRecord"
    | "createSignalStartRecord"
    | "listSignalStartGenerations"
    | "removeSignalStartRecord"
  >,
  start: SignalStart,
  now: Date,
  options: { notStarted?: boolean } = {},
): Promise<"ended" | "unreadable"> {
  const at = scopedWaitKey(start);
  for (let attempt = 0; attempt < SIGNAL_START_CLAIM_ATTEMPTS; attempt++) {
    const highest = await store.highestSignalStartRecord(at);
    if (highest.kind === "unreadable") return "unreadable";
    const generation = highest.kind === "found" ? highest.record.generation : 0;
    if (generation !== start.generation) {
      return generation > start.generation ? "ended" : "unreadable";
    }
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
    };
    const stored = await store.createSignalStartRecord(end);
    if (stored.kind === "found") {
      await pruneSignalStarts(store, at);
      return "ended";
    }
  }
  return "unreadable";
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

type LatestStartRecords = Pick<
  SignalStartRecords,
  "highestSignalStartRecord" | "findSignalStartRecord"
>;

/** newest first, from the item's latest few records only */
async function* latestStarts(
  store: LatestStartRecords,
  item: { workflowId: string; key: string; scope?: string },
): AsyncGenerator<{ start: SignalStart; notStarted: boolean }> {
  const at = scopedWaitKey(item);
  const highest = await store.highestSignalStartRecord(at);
  if (highest.kind !== "found") return;
  const top = highest.record.generation;
  let above: SignalStartRecord | undefined;
  for (let each = top; each > top - IDEMPOTENCY_GENERATIONS; each--) {
    if (each < 1) break;
    const stored = each === top
      ? highest
      : await store.findSignalStartRecord({ ...at, generation: each });
    const record = stored.kind === "found" ? stored.record : undefined;
    if (record?.kind === "start" && record.scope === item.scope) {
      yield {
        start: record,
        notStarted: above?.kind === "end" && above.notStarted === true,
      };
    }
    above = record;
  }
}

/**
 * a key names a start of its sender only, as it names a signal of theirs on a
 * wait; looks only at the item's latest few records, and never at a start that
 * names no run
 */
export async function findSignalStart(
  store: LatestStartRecords,
  item: { workflowId: string; key: string; scope?: string },
  matches: (start: SignalStart) => boolean,
): Promise<SignalStart | undefined> {
  for await (const { start, notStarted } of latestStarts(store, item)) {
    if (!notStarted && matches(start)) return start;
  }
  return undefined;
}

/** the starts findSignalStart passes over because they name no run */
export async function findUnrecordedStarts(
  store: LatestStartRecords,
  item: { workflowId: string; key: string; scope?: string },
  matches: (start: SignalStart) => boolean,
): Promise<SignalStart[]> {
  const found: SignalStart[] = [];
  for await (const { start, notStarted } of latestStarts(store, item)) {
    if (notStarted && matches(start)) found.push(start);
  }
  return found;
}

/**
 * items of one workflow whose runs have not ended; a sender inventing scope
 * values past it is refused, as one is past the unclaimed pending scopes
 */
export const MAX_OPEN_SIGNAL_STARTS = 1000;

/** a start sits only over an end or nothing, so an odd highest is a start */
export function isReadHead(
  at: SignalStartAddress,
  endedOf: ReadonlySet<string> | undefined,
): boolean {
  return at.generation % 2 === 1 ||
    endedOf?.has(scopedWaitKeyPath(at)) === true;
}

export function countOpenItems(storeKeys: Iterable<string>): number {
  const heads = new Map<string, number>();
  for (const storeKey of storeKeys) {
    const at = signalStartAddressFromKey(storeKey);
    if (at === undefined) continue;
    const item = scopedWaitKeyPath(at);
    heads.set(item, Math.max(heads.get(item) ?? 0, at.generation));
  }
  let open = 0;
  for (const generation of heads.values()) if (generation % 2 === 1) open++;
  return open;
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
  const highest = await store.highestSignalStartRecord({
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
  store: Pick<
    SignalStartRecords,
    | "listSignalStartHeads"
    | "highestSignalStartRecord"
    | "createSignalStartRecord"
    | "listSignalStartGenerations"
    | "removeSignalStartRecord"
  >,
  runIds: ReadonlySet<string>,
  now: Date,
  workflowId?: string,
): Promise<SignalStart[]> {
  const ended: SignalStart[] = [];
  if (runIds.size === 0) return ended;
  for (const head of await store.listSignalStartHeads(workflowId)) {
    if (head.kind !== "start" || !runIds.has(head.runId)) continue;
    if (await endSignalStart(store, head, now) === "ended") ended.push(head);
  }
  return ended;
}
