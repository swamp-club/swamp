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

import type { UnifiedDataRepository } from "../data/repositories.ts";
import { DefaultDataWriter } from "./data_writer.ts";
import { UserError } from "../errors.ts";
import {
  isUnrecordedIntent,
  LIFECYCLE_ERROR_CODES,
  LIFECYCLE_INTENT_NAME,
  LIFECYCLE_RECORD_NAME,
  type LifecycleIntent,
  LifecycleIntentSchema,
  type LifecycleRecord,
  LifecycleRecordSchema,
  type ResolvedLifecycle,
} from "./lifecycle.ts";
import type { ModelType } from "./model_type.ts";
import { adoptState } from "./lifecycle_adopt.ts";
import type { ResourceOutputSpec } from "./model.ts";

export interface LifecycleSubjectKey {
  repo: UnifiedDataRepository;
  type: ModelType;
  modelId: string;
}

/** a write names the behavior, which the catalog indexes as the record's modelName */
export interface LifecycleWriteKey extends LifecycleSubjectKey {
  behaviorName: string;
}

export type StoredRead<T> =
  | { kind: "absent" }
  | { kind: "read"; value: T }
  | { kind: "unreadable" };

async function readStored<T>(
  key: LifecycleSubjectKey,
  name: string,
  parse: (value: unknown) => { success: true; data: T } | { success: false },
): Promise<StoredRead<T>> {
  const bytes = await key.repo.getContent(key.type, key.modelId, name);
  if (bytes === null) return { kind: "absent" };
  let stored: unknown;
  try {
    stored = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = parse(stored);
  return parsed.success
    ? { kind: "read", value: parsed.data }
    : { kind: "unreadable" };
}

export function readLifecycleRecord(
  key: LifecycleSubjectKey,
): Promise<StoredRead<LifecycleRecord>> {
  return readStored(
    key,
    LIFECYCLE_RECORD_NAME,
    (v) => LifecycleRecordSchema.safeParse(v),
  );
}

export function readLifecycleIntent(
  key: LifecycleSubjectKey,
): Promise<StoredRead<LifecycleIntent>> {
  return readStored(
    key,
    LIFECYCLE_INTENT_NAME,
    (v) => LifecycleIntentSchema.safeParse(v),
  );
}

/**
 * the record and the version it was read at; the content is that version's, so
 * the pair always matches, and it is still the latest only under the behavior
 * lock every _lifecycle write takes, so call it only with that lock held
 */
export async function readLifecycleRecordVersioned(
  key: LifecycleSubjectKey,
): Promise<
  | { kind: "absent" }
  | { kind: "read"; value: LifecycleRecord; version: number }
  | { kind: "unreadable" }
> {
  const version = key.repo.getLatestVersionSync(
    key.type,
    key.modelId,
    LIFECYCLE_RECORD_NAME,
  );
  if (version === null) return { kind: "absent" };
  return await readLifecycleRecordVersion(key, version);
}

/** one version of the record, as it was written; any lock is the caller's */
export async function readLifecycleRecordVersion(
  key: LifecycleSubjectKey,
  version: number,
): Promise<
  | { kind: "absent" }
  | { kind: "read"; value: LifecycleRecord; version: number }
  | { kind: "unreadable" }
> {
  const bytes = await key.repo.getContent(
    key.type,
    key.modelId,
    LIFECYCLE_RECORD_NAME,
    version,
  );
  if (bytes === null) return { kind: "absent" };
  let stored: unknown;
  try {
    stored = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = LifecycleRecordSchema.safeParse(stored);
  return parsed.success
    ? { kind: "read", value: parsed.data, version }
    : { kind: "unreadable" };
}

export function listLifecycleRecordVersions(
  key: LifecycleSubjectKey,
): Promise<number[]> {
  return key.repo.listVersions(key.type, key.modelId, LIFECYCLE_RECORD_NAME);
}

export type LifecycleHistoryEntry =
  | { version: number; record: LifecycleRecord }
  | { version: number; unreadable: true };

export interface LifecycleHistoryPage {
  /** newest first */
  entries: LifecycleHistoryEntry[];
  /** pass as before for the next page; absent when none are older */
  nextBefore?: number;
}

/**
 * versions are append-only, so a page needs no lock; one that cannot be read is
 * listed as unreadable rather than dropped, so a page never hides a gap
 */
export async function readLifecycleHistory(
  key: LifecycleSubjectKey,
  options: { limit: number; before?: number },
): Promise<LifecycleHistoryPage> {
  const older = (await listLifecycleRecordVersions(key))
    .filter((v) => options.before === undefined || v < options.before)
    .sort((a, b) => b - a);
  const page = older.slice(0, options.limit);
  const entries: LifecycleHistoryEntry[] = [];
  for (const version of page) {
    const read = await readLifecycleRecordVersion(key, version);
    entries.push(
      read.kind === "read"
        ? { version, record: read.value }
        : { version, unreadable: true },
    );
  }
  return older.length > page.length
    ? { entries, nextBefore: page[page.length - 1] }
    : { entries };
}

// swamp's own records bypass the method writers, whose reservation refuses
// these names; they join whatever unit of work the run is in
async function writeStored(
  key: LifecycleWriteKey,
  name: string,
  value: Record<string, unknown>,
  keepVersions: "all" | 1,
): Promise<void> {
  const writer = new DefaultDataWriter(key.repo, key.type, key.modelId, {
    name,
    specName: name,
    kind: "resource",
    contentType: "application/json",
    lifetime: "infinite",
    // a duration no record outlives keeps the whole history
    garbageCollection: keepVersions === "all" ? "1000y" : 1,
    tags: { type: "resource", specName: name, modelName: key.behaviorName },
    ownerDefinition: { ownerType: "model-method", ownerRef: key.modelId },
  });
  await writer.writeAll(new TextEncoder().encode(JSON.stringify(value)));
}

export function writeLifecycleRecord(
  key: LifecycleWriteKey,
  record: LifecycleRecord,
): Promise<void> {
  return writeStored(key, LIFECYCLE_RECORD_NAME, { ...record }, "all");
}

// durable commits it on its own before the run's unit, so a crash mid-body
// still leaves it; the run's unit never holds it
export function writeLifecycleIntent(
  key: LifecycleWriteKey,
  intent: LifecycleIntent,
  options: { durable?: boolean } = {},
): Promise<void> {
  const repo = key.repo;
  const durableKey = options.durable && repo.saveNow
    ? {
      ...key,
      repo: Object.create(repo, {
        save: { value: repo.saveNow.bind(repo) },
      }) as UnifiedDataRepository,
    }
    : key;
  return writeStored(durableKey, LIFECYCLE_INTENT_NAME, { ...intent }, 1);
}

export interface LifecycleSetResult {
  state: string;
  /** null when the record it replaced could not be read */
  previousState: string | null;
  /** the run whose lost transition this repair cleared, if any */
  settledRunId?: string;
  /** an intent that could not be read was replaced by a settled one */
  clearedUnreadableIntent?: true;
}

/** the behavior adopt reads when there is no record */
export interface AdoptTarget {
  name: string;
  resources?: Record<string, ResourceOutputSpec>;
}

// a failing adopt gives null, so the repair it exists for still goes through
async function stateBeforeAnyRecord(
  key: LifecycleSubjectKey,
  resolved: ResolvedLifecycle,
  adoptTarget: AdoptTarget | undefined,
): Promise<string | null> {
  const { lifecycle } = resolved;
  if (lifecycle.adopt === undefined || adoptTarget === undefined) {
    return lifecycle.initial;
  }
  const adoption = await adoptState(lifecycle, {
    repo: key.repo,
    type: key.type,
    behavior: { id: key.modelId, name: adoptTarget.name },
    ...(adoptTarget.resources ? { resources: adoptTarget.resources } : {}),
  });
  return adoption.kind === "adopted"
    ? adoption.state
    : adoption.kind === "none"
    ? lifecycle.initial
    : null;
}

/**
 * the caller holds the behavior lock; the record is written before the intent
 * is settled, so a crash between them keeps the refusal and set can run again
 */
export async function setLifecycleState(
  key: LifecycleWriteKey,
  resolved: ResolvedLifecycle,
  state: string,
  adoptTarget?: AdoptTarget,
): Promise<LifecycleSetResult> {
  const { lifecycle, owner } = resolved;
  if (!lifecycle.states.includes(state)) {
    throw new UserError(
      `State "${state}" is not in this lifecycle. Its states are: ${
        lifecycle.states.join(", ")
      }.`,
      LIFECYCLE_ERROR_CODES.stateUnknown,
    );
  }
  const stored = await readLifecycleRecord(key);
  const previousState = stored.kind === "read"
    ? stored.value.state
    : stored.kind === "absent"
    ? await stateBeforeAnyRecord(key, resolved, adoptTarget)
    : null;
  const intent = await readLifecycleIntent(key);

  await writeLifecycleRecord(key, {
    state,
    previousState,
    method: null,
    lifecycleOwner: owner,
    transitionedAt: new Date().toISOString(),
  });

  // an intent that cannot be read refuses every run, so it is replaced too
  if (intent.kind === "unreadable") {
    await writeLifecycleIntent(key, {
      runId: crypto.randomUUID(),
      method: "lifecycle set",
      from: previousState ?? state,
      to: state,
      startedAt: new Date().toISOString(),
      settled: true,
    });
    return { state, previousState, clearedUnreadableIntent: true };
  }
  if (intent.kind === "read" && !intent.value.settled) {
    await writeLifecycleIntent(key, { ...intent.value, settled: true });
    // an intent its record answers was never lost, so it is settled silently
    const record = stored.kind === "read" ? stored.value : undefined;
    return isUnrecordedIntent(intent.value, record)
      ? { state, previousState, settledRunId: intent.value.runId }
      : { state, previousState };
  }
  return { state, previousState };
}
