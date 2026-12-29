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

import { DefinitionNameTakenError } from "../definitions/definition_name_taken.ts";
import { findOrCreateRecord } from "../definitions/find_or_create_record.ts";
import { getLogger } from "@logtape/logtape";
import {
  type Grant,
  GRANT_MODEL_TYPE,
  grantModel,
} from "../models/access/grant_model.ts";
import { entryIdentityKey, type GrantFileEntry } from "./grant_file.ts";
import {
  isFileSource,
  isGrantsDirSourceName,
  parseFileSourceFilename,
} from "./grant_source.ts";
import { subjectToString } from "./subject.ts";
import { resourceSelectorToString } from "./resource_selector.ts";
import type { MaterializeResult } from "./admin_materializer.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import { Definition } from "../definitions/definition.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import { readStoredGrants } from "./stored_grant_reader.ts";
import { createResourceWriter } from "../models/data_writer.ts";
import type { DataVersionRef } from "../events/types.ts";

const logger = getLogger(["swamp", "grant-file-reconciler"]);

export interface FileGrantStore {
  queryFileGrants(): Promise<
    Map<string, { grant: Grant; modelId: string; instanceName: string }>
  >;
  ensureDefinition(instanceName: string): Promise<string>;
  writeGrant(
    modelId: string,
    instanceName: string,
    grant: Grant,
  ): Promise<void>;
}

function grantIdentityKey(grant: Grant): string {
  const subject = `${grant.subject.kind}:${grant.subject.name}`;
  const actions = [...grant.actions].sort().join(",");
  const resource = `${grant.resource.kind}:${grant.resource.pattern}`;
  const condition = grant.condition?.trim() ?? "";
  return `${subject}|${grant.effect}|${actions}|${resource}|${condition}`;
}

export function buildFileGrant(entry: GrantFileEntry, filename: string): Grant {
  return {
    id: crypto.randomUUID(),
    subject: entry.subject,
    effect: entry.effect,
    actions: entry.actions,
    resource: entry.resource,
    condition: entry.condition,
    methods: entry.methods,
    state: "active",
    source: `file:${filename}`,
    createdBy: { kind: "user", id: "system" },
    createdAt: new Date().toISOString(),
  };
}

function methodsEqual(
  a: string[] | undefined,
  b: string[] | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

interface StoredFileGrant {
  grant: Grant;
  modelId: string;
  instanceName: string;
}

// every stored copy of an identity is kept: serve instances sharing a datastore
// can each create a copy, and reconciling only one would leave the other active
// after the entry is removed
function groupByFilename(
  allFileGrants: Map<string, StoredFileGrant>,
): Map<string, Map<string, StoredFileGrant[]>> {
  const byFile = new Map<string, Map<string, StoredFileGrant[]>>();
  for (const [_id, entry] of allFileGrants) {
    if (!isFileSource(entry.grant.source)) continue;
    const filename = parseFileSourceFilename(entry.grant.source);
    let fileMap = byFile.get(filename);
    if (!fileMap) {
      fileMap = new Map();
      byFile.set(filename, fileMap);
    }
    const key = grantIdentityKey(entry.grant);
    const copies = fileMap.get(key);
    if (copies) {
      copies.push(entry);
    } else {
      fileMap.set(key, [entry]);
    }
  }
  return byFile;
}

/**
 * keeps the active copy with the lowest modelId, else the lowest; the order is
 * total, so peers seeing the same copies keep the same one and never revoke
 * every copy
 */
function selectKeeper<T extends { grant: Grant; modelId: string }>(
  copies: readonly T[],
): T {
  const byModelId = [...copies].sort((a, b) =>
    a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0
  );
  return byModelId.find((c) => c.grant.state === "active") ?? byModelId[0];
}

function reconcileOneFile(
  filename: string,
  entries: GrantFileEntry[],
  grantsForFile: Map<string, StoredFileGrant[]>,
  store: FileGrantStore,
): { result: MaterializeResult; writes: Promise<void>[] } {
  const result: MaterializeResult = {
    created: 0,
    updated: 0,
    revoked: 0,
    reactivated: 0,
    unchanged: 0,
  };
  const writes: Promise<void>[] = [];
  const desiredKeys = new Set<string>();

  for (const entry of entries) {
    const key = entryIdentityKey(entry);
    desiredKeys.add(key);

    const copies = grantsForFile.get(key) ?? [];
    const existing = copies.length > 0 ? selectKeeper(copies) : undefined;

    for (const copy of copies) {
      if (copy === existing || copy.grant.state !== "active") continue;
      const revoked: Grant = { ...copy.grant, state: "revoked" };
      writes.push(store.writeGrant(copy.modelId, copy.instanceName, revoked));
      result.revoked++;
      const subjectStr = subjectToString(copy.grant.subject);
      const resourceStr = resourceSelectorToString(copy.grant.resource);
      logger
        .info`Revoked duplicate file grant for ${subjectStr} on ${resourceStr} from ${filename}`;
    }

    if (existing && existing.grant.state === "active") {
      if (!methodsEqual(existing.grant.methods, entry.methods)) {
        const updated: Grant = { ...existing.grant, methods: entry.methods };
        writes.push(
          store.writeGrant(existing.modelId, existing.instanceName, updated),
        );
        result.updated++;
        const subjectStr = subjectToString(entry.subject);
        const resourceStr = resourceSelectorToString(entry.resource);
        logger
          .info`Updated methods on file grant for ${subjectStr} on ${resourceStr} from ${filename}`;
        continue;
      }
      result.unchanged++;
      continue;
    }

    if (existing && existing.grant.state === "revoked") {
      const reactivated: Grant = {
        ...existing.grant,
        state: "active",
        methods: entry.methods,
      };
      writes.push(
        store.writeGrant(
          existing.modelId,
          existing.instanceName,
          reactivated,
        ),
      );
      result.reactivated++;
      const subjectStr = subjectToString(entry.subject);
      const resourceStr = resourceSelectorToString(entry.resource);
      logger
        .info`Re-activated file grant for ${subjectStr} on ${resourceStr} from ${filename}`;
      continue;
    }

    const instanceName = `grant-file-${crypto.randomUUID().slice(0, 16)}`;
    writes.push(
      store.ensureDefinition(instanceName).then((modelId) => {
        const grant = buildFileGrant(entry, filename);
        return store.writeGrant(modelId, instanceName, grant);
      }).catch((error) => {
        if (!(error instanceof DefinitionNameTakenError)) throw error;
        result.created--;
        logger
          .warn`A file grant from ${filename} was not created: another behavior has the name ${instanceName}. It is tried again at the next start or reload`;
      }),
    );
    result.created++;
    const subjectStr = subjectToString(entry.subject);
    const resourceStr = resourceSelectorToString(entry.resource);
    logger
      .info`Created file grant for ${subjectStr} on ${resourceStr} from ${filename}`;
  }

  for (const [key, copies] of grantsForFile) {
    if (desiredKeys.has(key)) continue;
    for (const { grant, modelId, instanceName } of copies) {
      // Revoked grants stay stored as history; they are not part of the file.
      if (grant.state === "revoked") continue;

      const revoked: Grant = { ...grant, state: "revoked" };
      writes.push(store.writeGrant(modelId, instanceName, revoked));
      const subjectStr = subjectToString(grant.subject);
      const resourceStr = resourceSelectorToString(grant.resource);
      result.revoked++;
      logger
        .info`Revoked file grant for ${subjectStr} on ${resourceStr} from ${filename}`;
    }
  }

  return { result, writes };
}

function isAbsolutePathSource(filename: string): boolean {
  return !isGrantsDirSourceName(filename) && /[\\/]/.test(filename);
}

export interface ReconcileAllResult {
  totalCreated: number;
  totalUpdated: number;
  totalRevoked: number;
  totalReactivated: number;
  totalUnchanged: number;
  filesProcessed: number;
  perFile: Map<string, MaterializeResult>;
}

export interface ReconcileAllOptions {
  /**
   * true for a source whose file could not be read or validated; its stored
   * grants are left as they are instead of being reconciled as a deleted file
   */
  isSourceUnavailable?: (filename: string) => boolean;
}

export async function reconcileAllFileGrants(
  fileEntries: Map<string, GrantFileEntry[]>,
  store: FileGrantStore,
  options: ReconcileAllOptions = {},
): Promise<ReconcileAllResult> {
  const allFileGrants = await store.queryFileGrants();
  const grantsByFile = groupByFilename(allFileGrants);

  const perFile = new Map<string, MaterializeResult>();
  const allWrites: Promise<void>[] = [];
  let totalUpdated = 0;
  let totalRevoked = 0;
  let totalReactivated = 0;
  let totalUnchanged = 0;

  for (const [filename, entries] of fileEntries) {
    const grantsForFile = grantsByFile.get(filename) ?? new Map();
    const { result, writes } = reconcileOneFile(
      filename,
      entries,
      grantsForFile,
      store,
    );
    perFile.set(filename, result);
    allWrites.push(...writes);
    totalUpdated += result.updated;
    totalRevoked += result.revoked;
    totalReactivated += result.reactivated;
    totalUnchanged += result.unchanged;
  }

  // a stored source no file maps to is reconciled as a deleted file; this also
  // replaces grants stored under an absolute path, revoked in the same pass
  // that creates them under their mount-independent source
  for (const [filename, grantsForFile] of grantsByFile) {
    if (fileEntries.has(filename)) continue;
    if (options.isSourceUnavailable?.(filename)) continue;
    const { result, writes } = reconcileOneFile(
      filename,
      [],
      grantsForFile,
      store,
    );
    // A deleted file is reported by the reconcile that revokes its grants,
    // and not again once they are all revoked.
    if (result.revoked === 0) continue;
    if (isAbsolutePathSource(filename)) {
      logger
        .info`Revoked ${result.revoked} grant(s) stored under the legacy absolute path ${filename}; grants from --grants-dir and --grants-file are now stored as grants-dir/<name> and grants-file (swamp-club#2848)`;
    }
    perFile.set(filename, result);
    allWrites.push(...writes);
    totalUpdated += result.updated;
    totalRevoked += result.revoked;
    totalReactivated += result.reactivated;
    totalUnchanged += result.unchanged;
  }

  await Promise.all(allWrites);

  // counted once the writes settled, which take back a grant whose name is held
  const totalCreated = [...perFile.values()]
    .reduce((sum, { created }) => sum + created, 0);
  return {
    totalCreated,
    totalUpdated,
    totalRevoked,
    totalReactivated,
    totalUnchanged,
    filesProcessed: fileEntries.size,
    perFile,
  };
}

export const GRANT_DATA_NAME = "grant-main";

export type GrantWrittenHook = (
  modelId: string,
  instanceName: string,
  written: DataVersionRef,
) => Promise<void>;

/**
 * called with the path of each grant definition this store creates, right after
 * it is written, so a caller can re-mark it dirty before pushing
 */
export function createFileGrantStore(
  readRepo: DefinitionRepository,
  writeRepo: DefinitionRepository,
  dataRepo: UnifiedDataRepository,
  onDefinitionSaved?: (path: string) => void,
  onGrantWritten?: GrantWrittenHook,
): FileGrantStore {
  return {
    async queryFileGrants() {
      const fileGrants = new Map<
        string,
        { grant: Grant; modelId: string; instanceName: string }
      >();
      for (const { grant, data, modelId } of await readStoredGrants(dataRepo)) {
        if (!isFileSource(grant.source)) continue;
        fileGrants.set(modelId, {
          grant,
          modelId,
          instanceName: data.tags["modelName"] ?? "",
        });
      }
      return fileGrants;
    },

    async ensureDefinition(instanceName: string) {
      const { definition: { id }, created } = await findOrCreateRecord({
        find: () => readRepo.findByName(GRANT_MODEL_TYPE, instanceName),
        create: () =>
          Definition.create({
            type: GRANT_MODEL_TYPE.normalized,
            name: instanceName,
            // stamped at creation because persistence does not; absent,
            // DefinitionUpgradeService declines to migrate the definition
            typeVersion: grantModel.version,
          }),
        save: (definition) =>
          writeRepo.save(GRANT_MODEL_TYPE, definition, { orStage: true }),
      });
      if (created) {
        onDefinitionSaved?.(writeRepo.getPath(GRANT_MODEL_TYPE, id));
      }
      return id;
    },

    async writeGrant(modelId: string, instanceName: string, grant: Grant) {
      const { writeResource } = createResourceWriter(
        dataRepo,
        GRANT_MODEL_TYPE,
        modelId,
        grantModel.resources!,
        undefined,
        undefined,
        undefined,
        undefined,
        instanceName,
      );
      const { name, version } = await writeResource(
        "grant",
        GRANT_DATA_NAME,
        grant as unknown as Record<string, unknown>,
      );
      await onGrantWritten?.(modelId, instanceName, { name, version });
    },
  };
}
