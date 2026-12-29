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

import type { Data } from "./data.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import type { ModelType } from "../models/model_type.ts";
import { UserError } from "../errors.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  ContentRefError,
  contentRefKey,
  readRef,
} from "./log_content_ref.ts";

// command/shell's type, named here so the pins never load the shell model
const SHELL_TYPE = "command/shell";

/** a log version whose reference keeps a result version stored */
export interface PinningLog {
  readonly name: string;
  readonly version: number;
  readonly ref: ContentRef;
}

export type ContentRefPinReader =
  & Pick<
    UnifiedDataRepository,
    "findByName" | "listVersions" | "findAllForModel"
  >
  & Pick<Partial<UnifiedDataRepository>, "listDataNames">;

/** every data name a model holds, renamed-away names included where listable */
export async function dataNamesOf(
  repo: ContentRefPinReader,
  type: ModelType,
  modelId: string,
): Promise<string[]> {
  if (repo.listDataNames) return await repo.listDataNames(type, modelId);
  return (await repo.findAllForModel(type, modelId)).map((d) => d.name);
}

function resultKey(
  type: ModelType,
  modelId: string,
  data: Data,
): string | undefined {
  if (data.isDeleted || data.checksum === undefined) return undefined;
  return contentRefKey({
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: type.normalized,
    modelId,
    dataId: data.id,
    name: data.name,
    version: data.version,
    sha256: data.checksum,
    logicalSize: 0,
    logicalSha256: data.checksum,
  });
}

/**
 * a version whose metadata cannot be read names no reference and holds no
 * identity a reference could match, so it neither pins nor is pinned
 */
async function readable(
  repo: Pick<UnifiedDataRepository, "findByName">,
  type: ModelType,
  modelId: string,
  name: string,
  version: number,
): Promise<Data | null> {
  try {
    return await repo.findByName(type, modelId, name, version);
  } catch {
    return null;
  }
}

function logId(name: string, version: number): string {
  return `${name}\0${version}`;
}

/** a reference that cannot be read resolves nowhere, so it pins nothing */
function refOf(data: Data): ContentRef | undefined {
  try {
    return readRef(data.tags);
  } catch (error) {
    if (error instanceof ContentRefError) return undefined;
    throw error;
  }
}

class ModelPins {
  readonly #byKey = new Map<string, Map<string, PinningLog>>();
  readonly #keyOfLog = new Map<string, string>();

  add(log: PinningLog): void {
    const key = contentRefKey(log.ref);
    const id = logId(log.name, log.version);
    let logs = this.#byKey.get(key);
    if (!logs) {
      logs = new Map();
      this.#byKey.set(key, logs);
    }
    logs.set(id, log);
    this.#keyOfLog.set(id, key);
  }

  release(name: string, version: number): void {
    const id = logId(name, version);
    const key = this.#keyOfLog.get(id);
    if (key === undefined) return;
    this.#keyOfLog.delete(id);
    const logs = this.#byKey.get(key)!;
    logs.delete(id);
    if (logs.size === 0) this.#byKey.delete(key);
  }

  pinning(key: string): PinningLog | undefined {
    const logs = this.#byKey.get(key);
    if (!logs) return undefined;
    return [...logs.values()].sort((a, b) =>
      a.name.localeCompare(b.name) || a.version - b.version
    )[0];
  }

  get empty(): boolean {
    return this.#byKey.size === 0;
  }

  logNames(): Set<string> {
    return new Set([...this.#keyOfLog.keys()].map((id) => id.split("\0")[0]));
  }
}

/**
 * one removal pass's view of which result versions surviving logs still show,
 * read once per model; identity is (type, model, data id, sha256), never the
 * version a reference names. Release a log only once it is really removed.
 */
export class ContentRefPins {
  readonly #repo: ContentRefPinReader;
  readonly #models = new Map<string, Promise<ModelPins>>();

  constructor(repo: ContentRefPinReader) {
    this.#repo = repo;
  }

  #model(type: ModelType, modelId: string): Promise<ModelPins> {
    // only shell logs carry _swamp.contentRef, and a ref names its own model's data
    if (type.normalized !== SHELL_TYPE) return Promise.resolve(new ModelPins());
    const key = JSON.stringify([type.normalized, modelId]);
    let pins = this.#models.get(key);
    if (!pins) {
      pins = this.#load(type, modelId);
      this.#models.set(key, pins);
      // a failed read is retried by the next caller instead of cached
      pins.catch(() => this.#models.delete(key));
    }
    return pins;
  }

  async #load(type: ModelType, modelId: string): Promise<ModelPins> {
    const pins = new ModelPins();
    for (const name of await dataNamesOf(this.#repo, type, modelId)) {
      for (
        const version of await this.#repo.listVersions(type, modelId, name)
      ) {
        const data = await readable(this.#repo, type, modelId, name, version);
        if (data === null || data.isDeleted) continue;
        const ref = refOf(data);
        // a log shows only its own behavior's data, so a ref elsewhere pins nothing
        if (
          ref === undefined || ref.modelType !== type.normalized ||
          ref.modelId !== modelId
        ) continue;
        pins.add({ name, version, ref });
      }
    }
    return pins;
  }

  /** the names holding referencing logs, removed first so their results follow */
  async logNames(type: ModelType, modelId: string): Promise<Set<string>> {
    return (await this.#model(type, modelId)).logNames();
  }

  async pinningLog(
    type: ModelType,
    modelId: string,
    data: Data | null,
  ): Promise<PinningLog | undefined> {
    if (data === null) return undefined;
    const pins = await this.#model(type, modelId);
    if (pins.empty) return undefined;
    const key = resultKey(type, modelId, data);
    return key === undefined ? undefined : pins.pinning(key);
  }

  /** the versions of a name a surviving log still shows, each with that log */
  async pinnedVersions(
    type: ModelType,
    modelId: string,
    name: string,
    versions: readonly number[],
  ): Promise<Map<number, PinningLog>> {
    const pinned = new Map<number, PinningLog>();
    if ((await this.#model(type, modelId)).empty) return pinned;
    for (const version of versions) {
      const log = await this.pinningLog(
        type,
        modelId,
        await readable(this.#repo, type, modelId, name, version),
      );
      if (log !== undefined) pinned.set(version, log);
    }
    return pinned;
  }

  async release(
    type: ModelType,
    modelId: string,
    name: string,
    version: number,
  ): Promise<void> {
    (await this.#model(type, modelId)).release(name, version);
  }

  /** names holding referencing logs first, the rest in their given order */
  async logsFirst<T>(
    type: ModelType,
    modelId: string,
    items: readonly T[],
    nameOf: (item: T) => string,
  ): Promise<T[]> {
    const logs = await this.logNames(type, modelId);
    return [
      ...items.filter((item) => logs.has(nameOf(item))),
      ...items.filter((item) => !logs.has(nameOf(item))),
    ];
  }
}

export function pinnedResultMessage(
  dataName: string,
  version: number,
  log: PinningLog,
): string {
  return `"${dataName}" version ${version} holds the output that log ` +
    `"${log.name}" version ${log.version} shows. Delete that log version ` +
    `first, or pass --force to delete it anyway; the log then says its ` +
    `output is no longer stored.`;
}

export class PinnedResultError extends UserError {
  constructor(
    readonly dataName: string,
    readonly version: number,
    readonly log: PinningLog,
  ) {
    super(pinnedResultMessage(dataName, version, log));
    this.name = "PinnedResultError";
  }
}

export interface NameRemoval {
  readonly deleted: number[];
  readonly pinned: number[];
}

/**
 * removes a name's versions except those a surviving log still shows; given
 * no subset and none pinned, the whole name goes at once. A dry run releases
 * what it would remove, so its count matches a real pass.
 */
export async function deleteNameKeepingPinned(
  repo: Pick<UnifiedDataRepository, "listVersions" | "delete">,
  pins: ContentRefPins,
  type: ModelType,
  modelId: string,
  name: string,
  options: { dryRun: boolean; versions?: readonly number[] },
): Promise<NameRemoval> {
  const versions = options.versions ??
    await repo.listVersions(type, modelId, name);
  const pinned = await pins.pinnedVersions(type, modelId, name, versions);
  const deleted = versions.filter((v) => !pinned.has(v));
  if (pinned.size === 0 && options.versions === undefined) {
    if (!options.dryRun) await repo.delete(type, modelId, name);
    for (const version of deleted) {
      await pins.release(type, modelId, name, version);
    }
  } else {
    for (const version of deleted) {
      if (!options.dryRun) await repo.delete(type, modelId, name, version);
      await pins.release(type, modelId, name, version);
    }
  }
  return { deleted, pinned: [...pinned.keys()] };
}
