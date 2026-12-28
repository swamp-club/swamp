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

import { alreadyRenamedError } from "../../domain/data/already_renamed_error.ts";
import { Data, isReservedDataName } from "../../domain/data/data.ts";
import type { DataId } from "../../domain/data/data_id.ts";
import {
  assertKindContinues,
  type ReplacedSpec,
  specChangeOf,
} from "../../domain/data/data_kind.ts";
import { generateDataId } from "../../domain/data/data_id.ts";
import {
  coerceModelType,
  ModelType,
  type ModelTypeInput,
} from "../../domain/models/model_type.ts";
import type { Namespace } from "../../domain/data/namespace.ts";
import { SOLO_NAMESPACE } from "../../domain/data/namespace.ts";
import {
  type AgedDataVersionPage,
  type ContentAvailability,
  type DeferredWriteReceipt,
  EphemeralBudgetExceededError,
  type FindAllForTypeOptions,
  type FindAllGlobalOptions,
  type FindVersionsCreatedBeforeOptions,
  type GarbageCollectionResult,
  OwnershipValidationError,
  type UnifiedDataRepository,
} from "../../domain/data/repositories.ts";
import type { CatalogStore } from "./catalog_store.ts";
import {
  readableContentSync,
  readableStream,
} from "../../domain/data/resolved_content.ts";
import { maxOf } from "../../domain/array_extrema.ts";
import { garbageCollectionToColumn } from "../../domain/data/data_metadata.ts";
import {
  type VersionFacts,
  versionFactsOf,
  versionsBeyondKeepSync,
  type WrittenVersion,
} from "../../domain/data/keep_last_versions.ts";

const SEP = "\0";

function dataKey(
  typeNormalized: string,
  modelId: string,
  dataName: string,
  version: number,
): string {
  return `${typeNormalized}${SEP}${modelId}${SEP}${dataName}${SEP}${version}`;
}

function latestKey(
  typeNormalized: string,
  modelId: string,
  dataName: string,
): string {
  return `${typeNormalized}${SEP}${modelId}${SEP}${dataName}`;
}

export const DEFAULT_EPHEMERAL_MAX_BYTES = 512 * 1024 * 1024;

export class InMemoryUnifiedDataRepository implements UnifiedDataRepository {
  private readonly dataMap = new Map<string, Data>();
  private readonly contentMap = new Map<string, Uint8Array>();
  private readonly latestVersionMap = new Map<string, number>();
  // deferred versions not yet promoted, which may sit below a later latest
  private readonly unpromoted = new Set<string>();
  private readonly allocatedPaths = new Map<string, {
    typeNormalized: string;
    modelId: string;
    data: Data;
    version: number;
  }>();
  private disposed = false;
  private totalBytes = 0;
  private readonly maxBytes: number;

  constructor(
    private readonly catalogStore: CatalogStore,
    public readonly namespace: Namespace = SOLO_NAMESPACE,
    maxBytes?: number,
    private readonly enableWriteGc: boolean = false,
  ) {
    this.maxBytes = maxBytes ?? DEFAULT_EPHEMERAL_MAX_BYTES;
    catalogStore.markPopulated();
  }

  dispose(): void {
    for (const path of this.allocatedPaths.keys()) {
      try {
        Deno.removeSync(path);
      } catch {
        // Best-effort cleanup — file may already be gone
      }
    }
    this.dataMap.clear();
    this.contentMap.clear();
    this.latestVersionMap.clear();
    this.unpromoted.clear();
    this.allocatedPaths.clear();
    this.disposed = true;
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new Error("InMemoryUnifiedDataRepository has been disposed");
    }
  }

  private ensureBudget(additionalBytes: number): void {
    if (this.totalBytes + additionalBytes > this.maxBytes) {
      throw new EphemeralBudgetExceededError(
        this.totalBytes,
        additionalBytes,
        this.maxBytes,
      );
    }
  }

  private catalogUpsert(type: ModelType, modelId: string, data: Data): void {
    this.catalogStore.upsertNewVersion({
      namespace: this.namespace,
      type_normalized: type.normalized,
      model_id: modelId,
      data_name: data.name,
      id: data.id,
      version: data.version,
      is_latest: 1,
      is_step_latest: 1,
      model_name: data.tags["modelName"] ?? "",
      spec_name: data.tags["specName"] ?? "",
      data_type: data.tags["type"] ?? "",
      content_type: data.contentType,
      lifetime: data.lifetime,
      garbage_collection: garbageCollectionToColumn(data.garbageCollection),
      lifecycle: data.lifecycle,
      owner_type: data.ownerDefinition.ownerType,
      streaming: data.streaming ? 1 : 0,
      size: data.size ?? 0,
      created_at: data.createdAt.toISOString(),
      tags: JSON.stringify(data.tags),
      owner_ref: data.ownerDefinition.ownerRef,
      workflow_run_id: data.ownerDefinition.workflowRunId ?? "",
      workflow_name: data.ownerDefinition.workflowName ?? "",
      job_name: data.ownerDefinition.jobName ?? "",
      step_name: data.ownerDefinition.stepName ?? "",
      source: data.ownerDefinition.source ?? "",
    });
  }

  private catalogRemove(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): void {
    this.catalogStore.remove(
      this.namespace,
      type.normalized,
      modelId,
      dataName,
    );
  }

  private getLatestVersionNumber(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number | null {
    const key = latestKey(type.normalized, modelId, dataName);
    return this.latestVersionMap.get(key) ?? null;
  }

  private nextVersion(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number {
    const fromLatest = this.getLatestVersionNumber(type, modelId, dataName) ??
      0;
    const versions = this.listVersionsSync(type, modelId, dataName);
    const fromMap = maxOf(versions) ?? 0;
    return Math.max(fromLatest, fromMap) + 1;
  }

  private versionFactsIn(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): (version: number) => VersionFacts {
    return (version) => {
      const key = dataKey(type.normalized, modelId, dataName, version);
      const data = this.dataMap.get(key);
      const facts = versionFactsOf(data?.tags, data?.isDeleted ?? false);
      // a read by spec skips an unpromoted deferred version, so it hides nothing
      return this.unpromoted.has(key)
        ? { restates: facts.restates, marker: false }
        : facts;
    };
  }

  private pruneExcessVersions(
    type: ModelType,
    modelId: string,
    dataName: string,
    priorVersions: number[],
    cap: number,
    written?: WrittenVersion,
  ): void {
    if (priorVersions.length < cap) return;
    // Room for the version being written: cap - 1 prior observations stay,
    // restatements among them not counted.
    const toRemove = versionsBeyondKeepSync(
      priorVersions,
      cap - 1,
      this.versionFactsIn(type, modelId, dataName),
      written,
    );
    for (const version of toRemove) {
      const key = dataKey(type.normalized, modelId, dataName, version);
      const existing = this.contentMap.get(key);
      if (existing) {
        this.totalBytes -= existing.length;
      }
      this.dataMap.delete(key);
      this.contentMap.delete(key);
      this.unpromoted.delete(key);
    }
  }

  private async computeChecksum(content: Uint8Array): Promise<string> {
    const buffer = new ArrayBuffer(content.length);
    new Uint8Array(buffer).set(content);
    const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
    const hashArray = new Uint8Array(hashBuffer);
    return Array.from(hashArray)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async save(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<{ version: number; replacedSpec?: ReplacedSpec }> {
    this.ensureNotDisposed();

    if (isReservedDataName(data.name)) {
      throw new Error(
        `Data name '${data.name}' is reserved for internal use. Use a different name.`,
      );
    }

    const replacedSpec = this.assertWritable(type, modelId, data);

    const priorVersions = this.listVersionsSync(type, modelId, data.name);
    const newVersion = this.nextVersion(type, modelId, data.name);
    this.ensureBudget(content.length);

    const dataToSave = data.withNewVersion({
      version: newVersion,
      size: content.length,
      checksum: await this.computeChecksum(content),
    });

    const key = dataKey(type.normalized, modelId, data.name, newVersion);
    this.dataMap.set(key, dataToSave);
    this.contentMap.set(key, content);
    this.totalBytes += content.length;
    this.latestVersionMap.set(
      latestKey(type.normalized, modelId, data.name),
      newVersion,
    );

    this.catalogUpsert(type, modelId, dataToSave);

    if (this.enableWriteGc) {
      const gc = data.garbageCollection;
      if (typeof gc === "number") {
        this.pruneExcessVersions(
          type,
          modelId,
          data.name,
          priorVersions,
          gc,
          versionFactsOf(dataToSave.tags, dataToSave.isDeleted),
        );
      }
    }

    return { version: newVersion, ...(replacedSpec ? { replacedSpec } : {}) };
  }

  async append(
    type: ModelType,
    modelId: string,
    dataName: string,
    content: Uint8Array,
  ): Promise<void> {
    this.ensureNotDisposed();

    const latestVersion = this.getLatestVersionNumber(type, modelId, dataName);
    if (latestVersion === null) {
      throw new Error(`No existing data found for "${dataName}"`);
    }

    const data = this.findByNameSync(type, modelId, dataName, latestVersion);
    if (!data?.streaming) {
      throw new Error(`Data "${dataName}" is not configured for streaming`);
    }

    this.ensureBudget(content.length);

    const key = dataKey(type.normalized, modelId, dataName, latestVersion);
    const existing = this.contentMap.get(key) ?? new Uint8Array(0);
    const merged = new Uint8Array(existing.length + content.length);
    merged.set(existing);
    merged.set(content, existing.length);
    this.contentMap.set(key, merged);
    this.totalBytes += content.length;

    const updatedData = data.withNewVersion({
      version: latestVersion,
      size: merged.length,
      checksum: await this.computeChecksum(merged),
    });
    this.dataMap.set(key, updatedData);
    this.catalogUpsert(type, modelId, updatedData);
  }

  async allocateVersion(
    type: ModelType,
    modelId: string,
    data: Data,
  ): Promise<
    {
      version: number;
      contentPath: string;
      priorVersions: number[];
      replacedSpec?: ReplacedSpec;
    }
  > {
    this.ensureNotDisposed();

    if (isReservedDataName(data.name)) {
      throw new Error(
        `Data name '${data.name}' is reserved for internal use. Use a different name.`,
      );
    }

    const replacedSpec = this.assertWritable(type, modelId, data);

    const priorVersions = this.listVersionsSync(type, modelId, data.name);
    const newVersion = this.nextVersion(type, modelId, data.name);
    const contentPath = await Deno.makeTempFile({
      prefix: "swamp-ephemeral-",
    });

    this.allocatedPaths.set(contentPath, {
      typeNormalized: type.normalized,
      modelId,
      data,
      version: newVersion,
    });

    return {
      version: newVersion,
      contentPath,
      priorVersions,
      ...(replacedSpec ? { replacedSpec } : {}),
    };
  }

  async finalizeVersion(
    type: ModelType,
    modelId: string,
    data: Data,
    version: number,
    priorVersions?: number[],
  ): Promise<{ size: number; checksum: string }> {
    this.ensureNotDisposed();

    let tempPath: string | undefined;
    for (const [path, alloc] of this.allocatedPaths) {
      if (
        alloc.typeNormalized === type.normalized &&
        alloc.modelId === modelId &&
        alloc.data.name === data.name &&
        alloc.version === version
      ) {
        tempPath = path;
        break;
      }
    }

    let content: Uint8Array;
    if (tempPath) {
      content = await Deno.readFile(tempPath);
      await Deno.remove(tempPath).catch(() => {});
      this.allocatedPaths.delete(tempPath);
    } else {
      content = new Uint8Array(0);
    }

    this.ensureBudget(content.length);

    const checksum = await this.computeChecksum(content);
    const size = content.length;

    const dataToSave = data.withNewVersion({
      version,
      size,
      checksum,
    });

    const key = dataKey(type.normalized, modelId, data.name, version);
    this.dataMap.set(key, dataToSave);
    this.contentMap.set(key, content);
    this.totalBytes += content.length;
    this.latestVersionMap.set(
      latestKey(type.normalized, modelId, data.name),
      version,
    );

    this.catalogUpsert(type, modelId, dataToSave);

    const gc = data.garbageCollection;
    if (typeof gc === "number" && priorVersions) {
      this.pruneExcessVersions(
        type,
        modelId,
        data.name,
        priorVersions,
        gc,
        versionFactsOf(dataToSave.tags, dataToSave.isDeleted),
      );
    }

    return { size, checksum };
  }

  async saveDeferred(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<DeferredWriteReceipt> {
    this.ensureNotDisposed();

    if (isReservedDataName(data.name)) {
      throw new Error(
        `Data name '${data.name}' is reserved for internal use. Use a different name.`,
      );
    }

    const replacedSpec = this.assertWritable(type, modelId, data);

    const newVersion = this.nextVersion(type, modelId, data.name);
    this.ensureBudget(content.length);

    const dataToSave = data.withNewVersion({
      version: newVersion,
      size: content.length,
      checksum: await this.computeChecksum(content),
    });

    const key = dataKey(type.normalized, modelId, data.name, newVersion);
    this.dataMap.set(key, dataToSave);
    this.contentMap.set(key, content);
    this.totalBytes += content.length;
    this.unpromoted.add(key);
    // latestVersionMap is not updated here: the version is deferred until
    // promoted

    return {
      type,
      modelId,
      dataName: data.name,
      version: newVersion,
      ...(replacedSpec ? { replacedSpec } : {}),
    };
  }

  async finalizeVersionDeferred(
    type: ModelType,
    modelId: string,
    data: Data,
    version: number,
    _priorVersions?: number[],
  ): Promise<
    { receipt: DeferredWriteReceipt; size: number; checksum: string }
  > {
    this.ensureNotDisposed();

    let tempPath: string | undefined;
    for (const [path, alloc] of this.allocatedPaths) {
      if (
        alloc.typeNormalized === type.normalized &&
        alloc.modelId === modelId &&
        alloc.data.name === data.name &&
        alloc.version === version
      ) {
        tempPath = path;
        break;
      }
    }

    let content: Uint8Array;
    if (tempPath) {
      content = await Deno.readFile(tempPath);
      await Deno.remove(tempPath).catch(() => {});
      this.allocatedPaths.delete(tempPath);
    } else {
      content = new Uint8Array(0);
    }

    this.ensureBudget(content.length);

    const checksum = await this.computeChecksum(content);
    const size = content.length;

    const dataToSave = data.withNewVersion({ version, size, checksum });

    const key = dataKey(type.normalized, modelId, data.name, version);
    this.dataMap.set(key, dataToSave);
    this.contentMap.set(key, content);
    this.totalBytes += content.length;
    this.unpromoted.add(key);
    // latestVersionMap is not updated here: the version is deferred until
    // promoted

    return {
      receipt: { type, modelId, dataName: data.name, version },
      size,
      checksum,
    };
  }

  advanceLatestMarkers(
    receipts: DeferredWriteReceipt[],
  ): Promise<void> {
    for (const receipt of receipts) {
      const data = this.dataMap.get(
        dataKey(
          receipt.type.normalized,
          receipt.modelId,
          receipt.dataName,
          receipt.version,
        ),
      );
      this.unpromoted.delete(
        dataKey(
          receipt.type.normalized,
          receipt.modelId,
          receipt.dataName,
          receipt.version,
        ),
      );
      if (!data) {
        // Allocated and never finalized: there is no version to promote, so
        // the marker must not name one.
        this.releaseAllocation(receipt);
        continue;
      }
      this.latestVersionMap.set(
        latestKey(receipt.type.normalized, receipt.modelId, receipt.dataName),
        receipt.version,
      );
      // A deferred version has no catalog row until it is promoted.
      this.catalogUpsert(receipt.type, receipt.modelId, data);
      if (!this.enableWriteGc) continue;
      const gc = data.garbageCollection;
      if (typeof gc === "number") {
        // Keep the newest `gc` versions, counting the promoted one, as the
        // filesystem repository does. This repository has no pending state,
        // so unlike it, another in-flight deferred version counts too.
        this.pruneExcessVersions(
          receipt.type,
          receipt.modelId,
          receipt.dataName,
          this.listVersionsSync(
            receipt.type,
            receipt.modelId,
            receipt.dataName,
          ),
          gc + 1,
        );
      }
    }
    return Promise.resolve();
  }

  rollbackVersions(
    receipts: DeferredWriteReceipt[],
  ): Promise<void> {
    for (const receipt of receipts) {
      const key = dataKey(
        receipt.type.normalized,
        receipt.modelId,
        receipt.dataName,
        receipt.version,
      );
      const content = this.contentMap.get(key);
      if (content) {
        this.totalBytes -= content.length;
      }
      this.dataMap.delete(key);
      this.contentMap.delete(key);
      this.unpromoted.delete(key);
      this.releaseAllocation(receipt);
    }
    return Promise.resolve();
  }

  private releaseAllocation(receipt: DeferredWriteReceipt): void {
    for (const [path, alloc] of this.allocatedPaths) {
      if (
        alloc.typeNormalized === receipt.type.normalized &&
        alloc.modelId === receipt.modelId &&
        alloc.data.name === receipt.dataName &&
        alloc.version === receipt.version
      ) {
        try {
          Deno.removeSync(path);
        } catch {
          // Best-effort cleanup — file may already be gone
        }
        this.allocatedPaths.delete(path);
      }
    }
  }

  findAllGlobal(options?: FindAllGlobalOptions): Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  > {
    this.ensureNotDisposed();
    return Promise.resolve(this.findAllGlobalSync(options));
  }

  findAllForType(
    type: ModelTypeInput,
    // Nothing held in memory is ever unreadable.
    _options?: FindAllForTypeOptions,
  ): Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  > {
    this.ensureNotDisposed();
    type = coerceModelType(type);
    const results: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];

    for (const [key, version] of this.latestVersionMap) {
      const parts = key.split(SEP);
      if (parts[0] !== type.normalized) continue;
      const dKey = dataKey(parts[0], parts[1], parts[2], version);
      const data = this.dataMap.get(dKey);
      if (data && !data.isDeleted) {
        results.push({
          data,
          modelType: type,
          modelId: parts[1],
        });
      }
    }

    return Promise.resolve(results);
  }

  findByName(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Data | null> {
    this.ensureNotDisposed();
    return Promise.resolve(
      this.findByNameSync(coerceModelType(type), modelId, dataName, version),
    );
  }

  findById(
    _type: ModelType,
    _modelId: string,
    dataId: DataId,
    version?: number,
  ): Promise<Data | null> {
    this.ensureNotDisposed();

    for (const data of this.dataMap.values()) {
      if (data.id === dataId) {
        if (version !== undefined && data.version !== version) continue;
        return Promise.resolve(data);
      }
    }
    return Promise.resolve(null);
  }

  listVersions(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<number[]> {
    this.ensureNotDisposed();
    return Promise.resolve(this.listVersionsSync(type, modelId, dataName));
  }

  findAllForModel(
    type: ModelTypeInput,
    modelId: string,
  ): Promise<Data[]> {
    this.ensureNotDisposed();
    return Promise.resolve(
      this.findAllForModelSync(coerceModelType(type), modelId),
    );
  }

  /** Held in memory, so reading lazily saves nothing; see findAllForModel. */
  async *iterateForModel(
    type: ModelTypeInput,
    modelId: string,
  ): AsyncIterable<Data> {
    yield* await this.findAllForModel(type, modelId);
  }

  // async, so a refused reference rejects rather than throwing at the call
  async getContent(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null> {
    this.ensureNotDisposed();
    return await Promise.resolve(
      this.getContentSync(coerceModelType(type), modelId, dataName, version),
    );
  }

  /** Content held in memory is always complete; nothing hydrates it. */
  ensureContentLocal(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<ContentAvailability> {
    this.ensureNotDisposed();
    const content = this.getStoredContentSync(
      coerceModelType(type),
      modelId,
      dataName,
      version,
    );
    return Promise.resolve(content === null ? "missing" : "current");
  }

  isContentAcceptedSync(): boolean {
    return true;
  }

  async *stream(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): AsyncIterable<Uint8Array> {
    this.ensureNotDisposed();
    const versionToRead = version ??
      this.getLatestVersionNumber(type, modelId, dataName);
    if (versionToRead === null) return;
    yield* readableStream(
      { type, modelId, dataName, version: versionToRead },
      this.streamStored(type, modelId, dataName, versionToRead),
      this,
    );
  }

  getStoredContent(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null> {
    this.ensureNotDisposed();
    return Promise.resolve(
      this.getStoredContentSync(
        coerceModelType(type),
        modelId,
        dataName,
        version,
      ),
    );
  }

  async *streamStored(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): AsyncIterable<Uint8Array> {
    this.ensureNotDisposed();
    const content = this.getStoredContentSync(
      type,
      modelId,
      dataName,
      version,
    );
    if (content) {
      yield content;
    }
  }

  delete(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<void> {
    this.ensureNotDisposed();

    if (version !== undefined) {
      const key = dataKey(type.normalized, modelId, dataName, version);
      const content = this.contentMap.get(key);
      if (content) this.totalBytes -= content.length;
      this.dataMap.delete(key);
      this.contentMap.delete(key);
      this.unpromoted.delete(key);

      const latest = this.getLatestVersionNumber(type, modelId, dataName);
      if (latest === version) {
        const remaining = this.listVersionsSync(type, modelId, dataName);
        if (remaining.length > 0) {
          this.latestVersionMap.set(
            latestKey(type.normalized, modelId, dataName),
            remaining[remaining.length - 1],
          );
        } else {
          this.latestVersionMap.delete(
            latestKey(type.normalized, modelId, dataName),
          );
          this.catalogRemove(type, modelId, dataName);
        }
      }
    } else {
      const versions = this.listVersionsSync(type, modelId, dataName);
      for (const v of versions) {
        const key = dataKey(type.normalized, modelId, dataName, v);
        const content = this.contentMap.get(key);
        if (content) this.totalBytes -= content.length;
        this.dataMap.delete(key);
        this.contentMap.delete(key);
        this.unpromoted.delete(key);
      }
      this.latestVersionMap.delete(
        latestKey(type.normalized, modelId, dataName),
      );
      this.catalogRemove(type, modelId, dataName);
    }
    return Promise.resolve();
  }

  removeLatestMarker(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<void> {
    this.ensureNotDisposed();
    this.latestVersionMap.delete(
      latestKey(type.normalized, modelId, dataName),
    );
    return Promise.resolve();
  }

  collectGarbage(
    type: ModelType,
    modelId: string,
    options?: { dryRun?: boolean },
  ): Promise<GarbageCollectionResult> {
    this.ensureNotDisposed();
    let versionsRemoved = 0;
    let bytesReclaimed = 0;

    const toProcess = new Map<string, number[]>();
    for (const [key] of this.dataMap) {
      const parts = key.split(SEP);
      if (parts[0] !== type.normalized || parts[1] !== modelId) continue;
      const dataName = parts[2];
      const version = parseInt(parts[3], 10);
      if (!toProcess.has(dataName)) toProcess.set(dataName, []);
      toProcess.get(dataName)!.push(version);
    }

    for (const [dataName, versions] of toProcess) {
      versions.sort((a, b) => a - b);
      const latest = this.getLatestVersionNumber(type, modelId, dataName);
      const latestData = latest
        ? this.dataMap.get(
          dataKey(type.normalized, modelId, dataName, latest),
        )
        : undefined;
      if (!latestData) continue;

      const keep = latestData.garbageCollection;
      if (typeof keep !== "number") continue;
      if (versions.length <= keep) continue;

      const toRemove = versionsBeyondKeepSync(
        versions,
        keep,
        this.versionFactsIn(type, modelId, dataName),
      );
      for (const v of toRemove) {
        const key = dataKey(type.normalized, modelId, dataName, v);
        const content = this.contentMap.get(key);
        bytesReclaimed += content?.length ?? 0;
        versionsRemoved++;

        if (!options?.dryRun) {
          if (content) this.totalBytes -= content.length;
          this.dataMap.delete(key);
          this.contentMap.delete(key);
          this.unpromoted.delete(key);
        }
      }
    }

    return Promise.resolve({ versionsRemoved, bytesReclaimed });
  }

  rename(
    type: ModelType,
    modelId: string,
    oldName: string,
    newName: string,
  ): Promise<{
    oldName: string;
    newName: string;
    copiedVersion: number;
    newVersion: number;
  }> {
    this.ensureNotDisposed();

    const latest = this.getLatestVersionNumber(type, modelId, oldName);
    if (latest === null) {
      throw new Error(`No existing data found for "${oldName}"`);
    }

    const oldKey = dataKey(type.normalized, modelId, oldName, latest);
    const oldData = this.dataMap.get(oldKey);
    const oldContent = this.contentMap.get(oldKey);
    if (!oldData || !oldContent) {
      throw new Error(`No existing data found for "${oldName}"`);
    }
    if (oldData.isDeleted) {
      throw alreadyRenamedError(
        oldName,
        this.findByNameSync(type, modelId, oldName),
      );
    }

    const newVersion = this.nextVersion(type, modelId, newName);
    const newData = Data.create({
      id: oldData.id,
      name: newName,
      version: newVersion,
      contentType: oldData.contentType,
      lifetime: oldData.lifetime,
      garbageCollection: oldData.garbageCollection,
      streaming: oldData.streaming,
      tags: oldData.tags,
      ownerDefinition: oldData.ownerDefinition,
      size: oldData.size,
      checksum: oldData.checksum,
    });

    const newKey = dataKey(type.normalized, modelId, newName, newVersion);
    this.dataMap.set(newKey, newData);
    this.contentMap.set(newKey, oldContent);
    this.latestVersionMap.set(
      latestKey(type.normalized, modelId, newName),
      newVersion,
    );

    const tombstoneVersion = latest + 1;
    const tombstone = oldData.withRenameMarker({
      version: tombstoneVersion,
      renamedTo: newName,
    });
    const tombstoneKey = dataKey(
      type.normalized,
      modelId,
      oldName,
      tombstoneVersion,
    );
    this.dataMap.set(tombstoneKey, tombstone);
    this.contentMap.set(tombstoneKey, new TextEncoder().encode("{}"));
    this.latestVersionMap.set(
      latestKey(type.normalized, modelId, oldName),
      tombstoneVersion,
    );

    this.catalogUpsert(type, modelId, newData);

    return Promise.resolve({
      oldName,
      newName,
      copiedVersion: latest,
      newVersion,
    });
  }

  getPath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): string {
    return `ephemeral://${type.normalized}/${modelId}/${dataName}/${version}`;
  }

  getContentPath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): string {
    return `ephemeral://${type.normalized}/${modelId}/${dataName}/${version}/raw`;
  }

  readablePath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<string> {
    return Promise.resolve(
      this.getContentPath(type, modelId, dataName, version),
    );
  }

  nextId(): DataId {
    return generateDataId();
  }

  getLatestVersionSync(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number | null {
    this.ensureNotDisposed();
    return this.getLatestVersionNumber(type, modelId, dataName);
  }

  findByNameSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Data | null {
    this.ensureNotDisposed();
    return this.findByNameWithDepth(type, modelId, dataName, version, 0);
  }

  /**
   * ownership is checked against a rename marker's target, as reads resolve
   * it; the kind against the stored latest, which a marker resets
   */
  private assertWritable(
    type: ModelType,
    modelId: string,
    data: Data,
  ): ReplacedSpec | undefined {
    const existing = this.findByNameSync(type, modelId, data.name);
    if (existing && !existing.isOwnedBy(data.ownerDefinition)) {
      throw new OwnershipValidationError(
        data.name,
        existing.ownerDefinition,
        data.ownerDefinition,
      );
    }
    const version = this.getLatestVersionNumber(type, modelId, data.name);
    const latest = version === null
      ? undefined
      : this.dataMap.get(dataKey(type.normalized, modelId, data.name, version));
    assertKindContinues(latest, data, modelId);
    return specChangeOf(latest, data);
  }

  private findByNameWithDepth(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number | undefined,
    depth: number,
  ): Data | null {
    const v = version ?? this.getLatestVersionNumber(type, modelId, dataName);
    if (v === null) return null;

    const key = dataKey(type.normalized, modelId, dataName, v);
    const data = this.dataMap.get(key);
    if (!data) return null;

    if (data.isRenamed && data.renamedTo) {
      if (depth >= 5) return null;
      return this.findByNameWithDepth(
        type,
        modelId,
        data.renamedTo,
        undefined,
        depth + 1,
      );
    }

    return data;
  }

  listVersionsSync(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number[] {
    this.ensureNotDisposed();
    const prefix = `${type.normalized}${SEP}${modelId}${SEP}${dataName}${SEP}`;
    const versions: number[] = [];

    for (const key of this.dataMap.keys()) {
      if (key.startsWith(prefix)) {
        const v = parseInt(key.slice(prefix.length), 10);
        if (!isNaN(v)) versions.push(v);
      }
    }

    return versions.sort((a, b) => a - b);
  }

  getContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null {
    const versionToRead = version ??
      this.getLatestVersionNumber(type, modelId, dataName);
    if (versionToRead === null) return null;
    return readableContentSync(
      { type, modelId, dataName, version: versionToRead },
      this.getStoredContentSync(type, modelId, dataName, versionToRead),
      this,
    );
  }

  getStoredContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null {
    this.ensureNotDisposed();

    const v = version ?? this.getLatestVersionNumber(type, modelId, dataName);
    if (v === null) return null;

    const key = dataKey(type.normalized, modelId, dataName, v);
    return this.contentMap.get(key) ?? null;
  }

  findAllForModelSync(type: ModelType, modelId: string): Data[] {
    this.ensureNotDisposed();
    const results: Data[] = [];
    const seen = new Set<string>();

    for (const [key, version] of this.latestVersionMap) {
      const parts = key.split(SEP);
      if (parts[0] !== type.normalized || parts[1] !== modelId) continue;
      const dataName = parts[2];
      if (seen.has(dataName)) continue;

      const dKey = dataKey(type.normalized, modelId, dataName, version);
      const data = this.dataMap.get(dKey);
      if (data && !data.isDeleted) {
        seen.add(dataName);
        results.push(data);
      }
    }

    return results;
  }

  findSpecLatestForModelSync(type: ModelType, modelId: string): Data[] {
    const results = this.findAllForModelSync(type, modelId);
    const prefix = `${type.normalized}${SEP}${modelId}${SEP}`;
    const versionsByName = new Map<string, Data[]>();
    for (const [key, data] of this.dataMap) {
      if (!key.startsWith(prefix) || this.unpromoted.has(key)) continue;
      const versions = versionsByName.get(data.name) ?? [];
      versions.push(data);
      versionsByName.set(data.name, versions);
    }
    for (const latest of [...results]) {
      const seen = new Set([latest.tags["specName"]]);
      const older = (versionsByName.get(latest.name) ?? [])
        .filter((d) => d.version < latest.version)
        .sort((a, b) => b.version - a.version);
      for (const data of older) {
        if (data.isDeleted) break;
        const specName = data.tags["specName"];
        if (!specName || seen.has(specName)) continue;
        seen.add(specName);
        results.push(data);
      }
    }
    return results;
  }

  findAllGlobalSync(options?: FindAllGlobalOptions): Array<
    { data: Data; modelType: ModelType; modelId: string }
  > {
    this.ensureNotDisposed();
    const results: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];

    for (const [key, version] of this.latestVersionMap) {
      const parts = key.split(SEP);
      const typeNorm = parts[0];
      const modelId = parts[1];
      const dataName = parts[2];

      const dKey = dataKey(typeNorm, modelId, dataName, version);
      const data = this.dataMap.get(dKey);
      if (data?.isRenamed && data.renamedTo) {
        options?.renames?.push({
          modelType: ModelType.create(typeNorm),
          modelId,
          dataName,
          renamedTo: data.renamedTo,
        });
      }
      if (data && !data.isDeleted) {
        results.push({
          data,
          modelType: ModelType.create(typeNorm),
          modelId,
        });
      }
    }

    return results;
  }

  findByTaggedName(
    modelName: string,
    dataName: string,
  ): Promise<Array<{ data: Data; modelType: ModelType; modelId: string }>> {
    this.ensureNotDisposed();
    // reads latest versions directly because findAllGlobalSync drops deletion
    // markers, which this lookup returns
    const results: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];
    for (const [key, version] of this.latestVersionMap) {
      const [typeNorm, modelId, name] = key.split(SEP);
      if (name !== dataName) continue;
      const data = this.dataMap.get(dataKey(typeNorm, modelId, name, version));
      if (
        data && !data.isRenamed && data.tags["modelName"] === modelName
      ) {
        results.push({ data, modelType: ModelType.create(typeNorm), modelId });
      }
    }
    return Promise.resolve(results);
  }

  /**
   * A version is in flight when it is above the latest marker (or the name
   * has none): this repository promotes a deferred write by moving the
   * marker to it.
   */
  private isPendingVersion(
    typeNormalized: string,
    modelId: string,
    dataName: string,
    version: number,
  ): boolean {
    const latest = this.latestVersionMap.get(
      latestKey(typeNormalized, modelId, dataName),
    );
    return latest === undefined || version > latest;
  }

  findVersionsCreatedBefore(
    cutoff: Date,
    options: FindVersionsCreatedBeforeOptions,
  ): Promise<AgedDataVersionPage> {
    this.ensureNotDisposed();
    const after = options.cursor === undefined
      ? undefined
      : JSON.parse(options.cursor) as { createdAt: number; key: string };
    const excluded = new Set(options.excludeTypes ?? []);
    const entries: Array<{ key: string; createdAt: number; data: Data }> = [];
    for (const [key, data] of this.dataMap) {
      const [typeNorm, modelId, dataName, version] = key.split(SEP);
      const createdAt = data.createdAt.getTime();
      if (createdAt >= cutoff.getTime() || excluded.has(typeNorm)) continue;
      if (this.isPendingVersion(typeNorm, modelId, dataName, Number(version))) {
        continue;
      }
      if (
        after &&
        (createdAt < after.createdAt ||
          (createdAt === after.createdAt && key <= after.key))
      ) continue;
      entries.push({ key, createdAt, data });
    }
    entries.sort((a, b) =>
      a.createdAt - b.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    );
    const page = entries.slice(0, options.limit);
    const last = page[page.length - 1];
    return Promise.resolve({
      versions: page.map(({ key, data }) => {
        const [typeNorm, modelId, dataName, version] = key.split(SEP);
        return {
          type: ModelType.create(typeNorm),
          modelId,
          dataName,
          version: Number(version),
          createdAt: data.createdAt,
          size: data.size ?? 0,
        };
      }),
      cursor: last && entries.length > options.limit
        ? JSON.stringify({ createdAt: last.createdAt, key: last.key })
        : undefined,
    });
  }

  olderSpecLatestVersions(
    type: ModelType,
    modelId: string,
  ): Promise<Array<{ dataName: string; version: number }>> {
    this.ensureNotDisposed();
    const latest = new Map(
      this.findAllForModelSync(type, modelId).map((data) => [
        data.name,
        data.version,
      ]),
    );
    return Promise.resolve(
      this.findSpecLatestForModelSync(type, modelId)
        .filter((data) => latest.get(data.name) !== data.version)
        .map((data) => ({ dataName: data.name, version: data.version })),
    );
  }

  hasPendingVersions(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<boolean> {
    this.ensureNotDisposed();
    return Promise.resolve(
      this.listVersionsSync(type, modelId, dataName).some((version) =>
        this.isPendingVersion(type.normalized, modelId, dataName, version)
      ),
    );
  }
}
