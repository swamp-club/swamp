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

import { findOrCreateRecord } from "../domain/definitions/find_or_create_record.ts";
import type { DelegationDirectory } from "../domain/access/delegation_directory.ts";
import {
  DELEGATION_DATA_NAME,
  DELEGATION_MODEL_TYPE,
  DELEGATION_SYNC_DATA_NAME,
  DELEGATION_SYNC_DEFINITION_NAME,
  DELEGATION_SYNC_ID,
  delegationDefinitionName,
  delegationModel,
  type DelegationRecord,
  DelegationSchema,
  type DelegationSyncRecord,
  DelegationSyncSchema,
} from "../domain/models/access/delegation_model.ts";
import { Definition } from "../domain/definitions/definition.ts";
import { createResourceWriter } from "../domain/models/data_writer.ts";
import { createModelUpdated } from "../domain/events/types.ts";
import { YamlDefinitionRepository } from "../infrastructure/persistence/yaml_definition_repository.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";

const logger = getSwampLogger(["serve", "delegation-store"]);

export interface DelegationRecordLock {
  readonly synced: boolean;
  push(): Promise<void>;
  release(): Promise<void>;
}

export interface DelegationStoreDeps {
  readonly repoDir: string;
  readonly repoContext: RepositoryContext;
  /** the record's model lock, pulling it fresh on a v2 custom datastore */
  readonly lock: (modelType: string, modelId: string) => Promise<
    DelegationRecordLock
  >;
  readonly confirmReplicated?: () => Promise<void>;
  readonly directory: Pick<DelegationDirectory, "reload">;
}

/** the write was not published, and the record was put back as it was */
export class DelegationWriteFailed extends Error {
  constructor(cause: unknown) {
    super(
      `The delegation change could not be saved: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "DelegationWriteFailed";
  }
}

export type TransitionResult<T> =
  | { readonly write: DelegationRecord; readonly value: T }
  | { readonly write: null; readonly value: T };

/**
 * every change runs under the record's lock and is returned only once published
 * (and replicated on v3), so no caller hands out a token another node won't honour
 */
export class DelegationStore {
  readonly #deps: DelegationStoreDeps;
  readonly #inProcess = new Map<string, Promise<unknown>>();

  constructor(deps: DelegationStoreDeps) {
    this.#deps = deps;
  }

  /** null for a record that does not exist or that this build can't read */
  async readOrNull(id: string): Promise<DelegationRecord | null> {
    try {
      return await this.read(id);
    } catch {
      return null;
    }
  }

  /** what the record holds now, read without a lock; null when there is none */
  async read(id: string): Promise<DelegationRecord | null> {
    const content = await this.#deps.repoContext.unifiedDataRepo.getContent(
      DELEGATION_MODEL_TYPE,
      id,
      DELEGATION_DATA_NAME,
    );
    if (content === null) return null;
    return DelegationSchema.parse(
      JSON.parse(new TextDecoder().decode(content)),
    );
  }

  /**
   * null when none was written or this build can't read it, so the feed starts
   * over; a failed read throws, so a passing outage never resets the cursor
   */
  async readSync(): Promise<DelegationSyncRecord | null> {
    const content = await this.#deps.repoContext.unifiedDataRepo.getContent(
      DELEGATION_MODEL_TYPE,
      DELEGATION_SYNC_ID,
      DELEGATION_SYNC_DATA_NAME,
    );
    if (content === null) return null;
    try {
      return DelegationSyncSchema.parse(
        JSON.parse(new TextDecoder().decode(content)),
      );
    } catch {
      return null;
    }
  }

  /** under the sync record's own lock, so two leaders overlapping never interleave */
  syncTransition<T>(
    change: (
      current: DelegationSyncRecord | null,
    ) => { write: DelegationSyncRecord | null; value: T },
  ): Promise<T> {
    const key = DELEGATION_SYNC_ID;
    const previous = this.#inProcess.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const locks = await this.#deps.lock(
        DELEGATION_MODEL_TYPE.normalized,
        key,
      );
      let result: { write: DelegationSyncRecord | null; value: T };
      try {
        if (locks.synced) this.#deps.repoContext.catalogStore.invalidate();
        result = change(await this.readSync());
      } catch (error) {
        await locks.release();
        throw error;
      }
      if (result.write === null) {
        await locks.release();
        return result.value;
      }
      const written = result.write;
      await this.#inRoot(
        locks,
        () =>
          this.#writeData(
            DELEGATION_SYNC_ID,
            DELEGATION_SYNC_DEFINITION_NAME,
            "sync",
            DELEGATION_SYNC_DATA_NAME,
            written,
          ),
      );
      await this.#deps.confirmReplicated?.();
      return result.value;
    });
    this.#inProcess.set(key, next);
    const cleanup = () => {
      if (this.#inProcess.get(key) === next) this.#inProcess.delete(key);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  async create(record: DelegationRecord): Promise<void> {
    await this.transition(record.id, (current) => {
      if (current !== null) {
        throw new Error(`Delegation ${record.id} already exists`);
      }
      return Promise.resolve({ write: record, value: undefined });
    });
  }

  /**
   * deletes the record when it still matches under the lock; a node whose
   * copy is behind already reads it as ended, and nothing writes it back
   */
  prune(
    id: string,
    applies: (current: DelegationRecord) => boolean,
  ): Promise<boolean> {
    const previous = this.#inProcess.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const deps = this.#deps;
      const locks = await deps.lock(DELEGATION_MODEL_TYPE.normalized, id);
      let current: DelegationRecord | null;
      try {
        if (locks.synced) deps.repoContext.catalogStore.invalidate();
        current = await this.readOrNull(id);
      } catch (error) {
        await locks.release();
        throw error;
      }
      if (current === null || !applies(current)) {
        await locks.release();
        return false;
      }
      try {
        await this.#inRoot(locks, async () => {
          await deps.repoContext.unifiedDataRepo.delete(
            DELEGATION_MODEL_TYPE,
            id,
            DELEGATION_DATA_NAME,
          );
          const definition = await deps.repoContext.definitionRepo.findByName(
            DELEGATION_MODEL_TYPE,
            delegationDefinitionName(id),
          );
          if (definition) {
            await deps.repoContext.definitionRepo.delete(
              DELEGATION_MODEL_TYPE,
              definition.id,
              definition.name,
            );
          }
        });
        await deps.confirmReplicated?.();
      } finally {
        await deps.directory.reload();
      }
      return true;
    });
    this.#inProcess.set(id, next);
    const cleanup = () => {
      if (this.#inProcess.get(id) === next) this.#inProcess.delete(id);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  transition<T>(
    id: string,
    change: (current: DelegationRecord | null) => Promise<TransitionResult<T>>,
  ): Promise<T> {
    const previous = this.#inProcess.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.#locked(id, change));
    this.#inProcess.set(id, next);
    const cleanup = () => {
      if (this.#inProcess.get(id) === next) this.#inProcess.delete(id);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  async #locked<T>(
    id: string,
    change: (current: DelegationRecord | null) => Promise<TransitionResult<T>>,
  ): Promise<T> {
    const deps = this.#deps;
    const locks = await deps.lock(DELEGATION_MODEL_TYPE.normalized, id);
    let result: TransitionResult<T>;
    let current: DelegationRecord | null;
    try {
      if (locks.synced) deps.repoContext.catalogStore.invalidate();
      current = await this.read(id);
      result = await change(current);
    } catch (error) {
      await locks.release();
      throw error;
    }
    if (result.write === null) {
      await locks.release();
      return result.value;
    }
    const written = result.write;
    try {
      await this.#inRoot(locks, () => this.#write(written));
      await deps.confirmReplicated?.();
    } catch (error) {
      await this.#rollBack(id, current, written, error);
      throw new DelegationWriteFailed(error);
    } finally {
      await deps.directory.reload();
    }
    return result.value;
  }

  /**
   * only tokens nobody received need undoing: an end, a refusal or a hold is
   * kept, since publishing it later is safe, and a first write has nothing to
   * restore
   */
  async #rollBack(
    id: string,
    previous: DelegationRecord | null,
    written: DelegationRecord,
    cause: unknown,
  ): Promise<void> {
    logger.warn("Delegation {id} write failed: {error}", {
      id,
      error: cause instanceof Error ? cause.message : String(cause),
    });
    if (
      previous === null || written.phase === "ended" ||
      written.phase === "refused" || written.phase === "suspended"
    ) return;
    // one attempt that never rolls back itself, so a failing restore can't
    // restore the record it was undoing
    try {
      const deps = this.#deps;
      const locks = await deps.lock(DELEGATION_MODEL_TYPE.normalized, id);
      try {
        // a writer that came after the failed one wins: restore only what
        // the failed write itself left
        const now = await this.readOrNull(id);
        if (now?.updatedAt !== written.updatedAt) {
          await locks.release();
          return;
        }
        await this.#inRoot(
          locks,
          () =>
            this.#write({ ...previous, updatedAt: new Date().toISOString() }),
        );
      } finally {
        await deps.directory.reload();
      }
    } catch (error) {
      logger.error(
        "Delegation {id} could not be restored after a failed write; its tokens were never handed out: {error}",
        { id, error: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  /** the push runs only once fn resolved, and its error is held past the release */
  async #inRoot(
    lock: DelegationRecordLock,
    fn: () => Promise<void>,
  ): Promise<void> {
    let pushError: { error: unknown } | undefined;
    try {
      await runInRootUnitOfWork(this.#deps.repoContext, {
        flush: async ({ completed }) => {
          if (!completed) return;
          try {
            await lock.push();
          } catch (error) {
            pushError = { error };
          }
        },
        pushWhen: "completed",
      }, fn);
    } finally {
      await lock.release();
    }
    if (pushError !== undefined) throw pushError.error;
  }

  async #write(record: DelegationRecord): Promise<void> {
    await this.#writeData(
      record.id,
      delegationDefinitionName(record.id),
      "delegation",
      DELEGATION_DATA_NAME,
      record,
    );
  }

  async #writeData(
    id: string,
    name: string,
    resource: "delegation" | "sync",
    dataName: string,
    attrs: object,
  ): Promise<void> {
    const { repoContext, repoDir } = this.#deps;
    const autoDefRepo = new YamlDefinitionRepository(
      repoDir,
      repoContext.eventBus,
      repoContext.autoDefinitionsDir,
      false,
      repoContext.markDirty,
    );
    await findOrCreateRecord({
      find: () =>
        repoContext.definitionRepo.findByName(DELEGATION_MODEL_TYPE, name),
      create: () =>
        Definition.create({
          id,
          type: DELEGATION_MODEL_TYPE.normalized,
          name,
          typeVersion: delegationModel.version,
        }),
      save: (created) =>
        autoDefRepo.save(DELEGATION_MODEL_TYPE, created, { orStage: true }),
    });
    const { writeResource } = createResourceWriter(
      repoContext.unifiedDataRepo,
      DELEGATION_MODEL_TYPE,
      id,
      delegationModel.resources!,
      undefined,
      undefined,
      undefined,
      undefined,
      name,
    );
    const written = await writeResource(
      resource,
      dataName,
      attrs as Record<string, unknown>,
    );
    // named so serve's delegation poller reads this write as its own
    await repoContext.eventBus.publish(
      createModelUpdated(DELEGATION_MODEL_TYPE.normalized, id, name, [
        { name: written.name, version: written.version },
      ]),
    );
  }
}
