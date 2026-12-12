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
import {
  LIFECYCLE_INTENT_NAME,
  LIFECYCLE_RECORD_NAME,
  type LifecycleIntent,
  LifecycleIntentSchema,
  type LifecycleRecord,
  LifecycleRecordSchema,
} from "./lifecycle.ts";
import type { ModelType } from "./model_type.ts";

export interface LifecycleSubjectKey {
  repo: UnifiedDataRepository;
  type: ModelType;
  modelId: string;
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

// swamp's own records bypass the method writers, whose reservation refuses
// these names; they join whatever unit of work the run is in
async function writeStored(
  key: LifecycleSubjectKey,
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
    tags: { type: "resource", specName: name },
    ownerDefinition: { ownerType: "model-method", ownerRef: key.modelId },
  });
  await writer.writeAll(new TextEncoder().encode(JSON.stringify(value)));
}

export function writeLifecycleRecord(
  key: LifecycleSubjectKey,
  record: LifecycleRecord,
): Promise<void> {
  return writeStored(key, LIFECYCLE_RECORD_NAME, { ...record }, "all");
}

export function writeLifecycleIntent(
  key: LifecycleSubjectKey,
  intent: LifecycleIntent,
): Promise<void> {
  return writeStored(key, LIFECYCLE_INTENT_NAME, { ...intent }, 1);
}
