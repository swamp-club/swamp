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
import {
  type Integration,
  INTEGRATION_DATA_NAME,
  INTEGRATION_MODEL_TYPE,
  integrationDefinitionId,
  integrationDefinitionName,
  integrationModel,
  IntegrationSchema,
  withCeiling,
} from "../domain/models/access/integration_model.ts";
import { Ceiling } from "../domain/access/ceiling.ts";
import { Definition } from "../domain/definitions/definition.ts";
import { createResourceWriter } from "../domain/models/data_writer.ts";
import { createModelUpdated } from "../domain/events/types.ts";
import { YamlDefinitionRepository } from "../infrastructure/persistence/yaml_definition_repository.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import type { DelegationRecordLock } from "./delegation_store.ts";

export interface IntegrationStoreDeps {
  readonly repoDir: string;
  readonly repoContext: RepositoryContext;
  readonly lock: (
    modelType: string,
    modelId: string,
  ) => Promise<DelegationRecordLock>;
  readonly confirmReplicated?: () => Promise<void>;
  readonly directory: { reload(): Promise<void> };
}

export type NarrowOutcome =
  | { readonly kind: "narrowed"; readonly integration: Integration }
  | { readonly kind: "unchanged" | "not_owned" | "absent" };

export type CreateOutcome =
  | { readonly kind: "created"; readonly integration: Integration }
  | { readonly kind: "existing"; readonly integration: Integration };

/**
 * serve's own writes of integration records, for the ones it creates per MCP
 * allowlist entry; operators still register theirs through the behavior
 */
export class IntegrationStore {
  readonly #deps: IntegrationStoreDeps;
  readonly #inProcess = new Map<string, Promise<CreateOutcome>>();

  constructor(deps: IntegrationStoreDeps) {
    this.#deps = deps;
  }

  async read(id: string): Promise<Integration | null> {
    const modelId = await integrationDefinitionId(
      integrationDefinitionName(id),
    );
    const content = await this.#deps.repoContext.unifiedDataRepo.getContent(
      INTEGRATION_MODEL_TYPE,
      modelId,
      INTEGRATION_DATA_NAME,
    );
    if (content === null) return null;
    return IntegrationSchema.parse(
      JSON.parse(new TextDecoder().decode(content)),
    );
  }

  /**
   * under the id's record lock, so two nodes creating one id write once and
   * the second reads the first; an existing record is returned untouched
   */
  createIfAbsent(integration: Integration): Promise<CreateOutcome> {
    const key = integration.id;
    const running = this.#inProcess.get(key);
    if (running !== undefined) return running;
    const next = this.#create(integration);
    this.#inProcess.set(key, next);
    const cleanup = () => {
      if (this.#inProcess.get(key) === next) this.#inProcess.delete(key);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  /**
   * narrows a serve-owned MCP integration to what both ceilings allow; never
   * widens, and never writes an operator's integration or a revoked one
   */
  async narrowMcpCeiling(
    id: string,
    entryName: string,
    ceiling: Ceiling,
    at: Date = new Date(),
  ): Promise<NarrowOutcome> {
    // most entries have nothing to narrow: decide that before taking the lock
    const unlocked = narrowable(await this.read(id), entryName, ceiling);
    if (unlocked.kind !== "narrow") return unlocked;
    const deps = this.#deps;
    const name = integrationDefinitionName(id);
    const modelId = await integrationDefinitionId(name);
    const lock = await deps.lock(INTEGRATION_MODEL_TYPE.normalized, modelId);
    let updated: Integration | NarrowOutcome;
    try {
      if (lock.synced) deps.repoContext.catalogStore.invalidate();
      const current = await this.read(id);
      const locked = narrowable(current, entryName, ceiling);
      updated = locked.kind === "narrow"
        ? await withCeiling(current!, locked.ceiling, at)
        : locked;
    } catch (error) {
      await lock.release();
      throw error;
    }
    if ("kind" in updated) {
      await lock.release();
      return updated;
    }
    const record = updated;
    try {
      await this.#inRoot(lock, () => this.#write(modelId, name, record));
      await deps.confirmReplicated?.();
    } finally {
      await deps.directory.reload();
    }
    return { kind: "narrowed", integration: record };
  }

  async #create(integration: Integration): Promise<CreateOutcome> {
    const deps = this.#deps;
    const name = integrationDefinitionName(integration.id);
    const modelId = await integrationDefinitionId(name);
    const lock = await deps.lock(INTEGRATION_MODEL_TYPE.normalized, modelId);
    let existing: Integration | null;
    try {
      if (lock.synced) deps.repoContext.catalogStore.invalidate();
      existing = await this.read(integration.id);
    } catch (error) {
      await lock.release();
      throw error;
    }
    if (existing !== null) {
      await lock.release();
      return { kind: "existing", integration: existing };
    }
    try {
      await this.#inRoot(lock, () => this.#write(modelId, name, integration));
      await deps.confirmReplicated?.();
    } finally {
      await deps.directory.reload();
    }
    return { kind: "created", integration };
  }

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

  async #write(
    modelId: string,
    name: string,
    integration: Integration,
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
        repoContext.definitionRepo.findByName(INTEGRATION_MODEL_TYPE, name),
      create: () =>
        Definition.create({
          id: modelId,
          type: INTEGRATION_MODEL_TYPE.normalized,
          name,
          typeVersion: integrationModel.version,
        }),
      save: (created) =>
        autoDefRepo.save(INTEGRATION_MODEL_TYPE, created, { orStage: true }),
    });
    const { writeResource } = createResourceWriter(
      repoContext.unifiedDataRepo,
      INTEGRATION_MODEL_TYPE,
      modelId,
      integrationModel.resources!,
      undefined,
      undefined,
      undefined,
      undefined,
      name,
    );
    const written = await writeResource(
      "integration",
      INTEGRATION_DATA_NAME,
      IntegrationSchema.parse(integration) as Record<string, unknown>,
    );
    await repoContext.eventBus.publish(
      createModelUpdated(INTEGRATION_MODEL_TYPE.normalized, modelId, name, [
        { name: written.name, version: written.version },
      ]),
    );
  }
}

function narrowable(
  current: Integration | null,
  entryName: string,
  ceiling: Ceiling,
):
  | { readonly kind: "narrow"; readonly ceiling: Ceiling }
  | { readonly kind: "unchanged" | "not_owned" | "absent" } {
  if (current === null) return { kind: "absent" };
  if (current.mcpOAuthEntry !== entryName || current.state !== "active") {
    return { kind: "not_owned" };
  }
  const stored = Ceiling.parse(current.ceiling);
  if (stored.isWithin(ceiling)) return { kind: "unchanged" };
  return {
    kind: "narrow",
    ceiling: ceiling.isWithin(stored) ? ceiling : stored.intersect(ceiling),
  };
}
