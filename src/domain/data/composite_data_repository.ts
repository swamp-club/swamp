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
import {
  assertKindContinues,
  type ReplacedSpec,
  specChangeOf,
} from "./data_kind.ts";
import { dataNamesOf } from "./content_ref_pins.ts";
import type { DataId } from "./data_id.ts";
import type { ModelType, ModelTypeInput } from "../models/model_type.ts";
import { coerceModelType } from "../models/model_type.ts";
import type { Namespace } from "./namespace.ts";
import type {
  AgedDataVersionPage,
  BehaviorRef,
  ContentAvailability,
  DeclaredGarbageBatchOptions,
  DeclaredGarbageBatchResult,
  DeferredWriteReceipt,
  FinalizeVersionOptions,
  FindAllForTypeOptions,
  FindAllGlobalOptions,
  FindVersionsCreatedBeforeOptions,
  ForeignContentFetcher,
  GarbageCollectionResult,
  UnifiedDataRepository,
} from "./repositories.ts";
import type { ResourceLoadGuard } from "./resource_load_guard.ts";
import { ResourceSizePolicy } from "./resource_size_policy.ts";

export class CompositeUnifiedDataRepository implements UnifiedDataRepository {
  readonly namespace: Namespace;
  readonly fetchForeignContent?: ForeignContentFetcher;
  readonly loadGuard?: ResourceLoadGuard;

  // Which repository issued each unsettled deferred version. A receipt
  // carries no lifetime, so settling looks its owner up here.
  private readonly deferredIssuers = new Map<
    string,
    Set<UnifiedDataRepository>
  >();

  constructor(
    private readonly persistent: UnifiedDataRepository,
    private readonly ephemeral: UnifiedDataRepository,
  ) {
    this.namespace = persistent.namespace;
    this.fetchForeignContent = persistent.fetchForeignContent;
    this.loadGuard = persistent.loadGuard;
  }

  resolveResourceSizePolicy(): Promise<ResourceSizePolicy> {
    return this.persistent.resolveResourceSizePolicy?.() ??
      Promise.resolve(ResourceSizePolicy.DEFAULT);
  }

  saveNow(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<{ version: number; checksum?: string }> {
    const repo = this.routeWrite(data);
    return repo.saveNow?.(type, modelId, data, content) ??
      repo.save(type, modelId, data, content);
  }

  private routeWrite(data: Data): UnifiedDataRepository {
    return data.lifetime === "ephemeral" ? this.ephemeral : this.persistent;
  }

  /**
   * each store checks a name's history it holds; this covers a name whose
   * writes move between the stores with its lifetime
   */
  private async assertKindAcrossStores(
    type: ModelType,
    modelId: string,
    data: Data,
  ): Promise<void> {
    const other = this.routeWrite(data) === this.ephemeral
      ? this.persistent
      : this.ephemeral;
    const version = other.getLatestVersionSync(type, modelId, data.name);
    if (version === null) return;
    assertKindContinues(
      await other.findByName(type, modelId, data.name, version),
      data,
      modelId,
    );
  }

  /**
   * compares the write's spec with the latest a read by name sees, the
   * ephemeral store's when it holds the name, so a write warns once whichever
   * store it lands in
   */
  private async specChangeAcrossStores(
    type: ModelType,
    modelId: string,
    data: Data,
  ): Promise<ReplacedSpec | undefined> {
    for (const repo of [this.ephemeral, this.persistent]) {
      const version = repo.getLatestVersionSync(type, modelId, data.name);
      if (version === null) continue;
      return specChangeOf(
        await repo.findByName(type, modelId, data.name, version),
        data,
      );
    }
    return undefined;
  }

  private recordDeferredIssuer(
    repo: UnifiedDataRepository,
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): void {
    const key = deferredKey({ type, modelId, dataName, version });
    const issuers = this.deferredIssuers.get(key);
    if (issuers) {
      issuers.add(repo);
    } else {
      this.deferredIssuers.set(key, new Set([repo]));
    }
  }

  private receiptsIssuedBy(
    repo: UnifiedDataRepository,
    receipts: DeferredWriteReceipt[],
  ): DeferredWriteReceipt[] {
    const seen = new Set<string>();
    return receipts.filter((receipt) => {
      const key = deferredKey(receipt);
      if (seen.has(key)) return false;
      const issuers = this.deferredIssuers.get(key);
      const issued = issuers ? issuers.has(repo) : repo === this.persistent;
      if (issued) seen.add(key);
      return issued;
    });
  }

  private forgetDeferredIssuers(receipts: DeferredWriteReceipt[]): void {
    for (const receipt of receipts) {
      this.deferredIssuers.delete(deferredKey(receipt));
    }
  }

  async save(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<{ version: number; replacedSpec?: ReplacedSpec }> {
    await this.assertKindAcrossStores(type, modelId, data);
    const replacedSpec = await this.specChangeAcrossStores(
      type,
      modelId,
      data,
    );
    const { replacedSpec: _inner, ...saved } = await this.routeWrite(data)
      .save(type, modelId, data, content);
    return { ...saved, ...(replacedSpec ? { replacedSpec } : {}) };
  }

  append(
    type: ModelType,
    modelId: string,
    dataName: string,
    content: Uint8Array,
  ): Promise<void> {
    return this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null
      ? this.ephemeral.append(type, modelId, dataName, content)
      : this.persistent.append(type, modelId, dataName, content);
  }

  async allocateVersion(
    type: ModelType,
    modelId: string,
    data: Data,
    options?: { deferred?: boolean },
  ): Promise<
    {
      version: number;
      contentPath: string;
      priorVersions: number[];
      durable?: boolean;
      syncContent?: (file: Deno.FsFile, temp?: string) => Promise<void>;
      replacedSpec?: ReplacedSpec;
    }
  > {
    await this.assertKindAcrossStores(type, modelId, data);
    const replacedSpec = await this.specChangeAcrossStores(
      type,
      modelId,
      data,
    );
    const repo = this.routeWrite(data);
    const { replacedSpec: _inner, ...allocated } = await repo.allocateVersion(
      type,
      modelId,
      data,
      options,
    );
    if (options?.deferred) {
      this.recordDeferredIssuer(
        repo,
        type,
        modelId,
        data.name,
        allocated.version,
      );
    }
    return { ...allocated, ...(replacedSpec ? { replacedSpec } : {}) };
  }

  finalizeVersion(
    type: ModelType,
    modelId: string,
    data: Data,
    version: number,
    priorVersions?: number[],
    options?: FinalizeVersionOptions,
  ): Promise<{ size: number; checksum: string; sha256?: string }> {
    return this.routeWrite(data).finalizeVersion(
      type,
      modelId,
      data,
      version,
      priorVersions,
      options,
    );
  }

  delete(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<void> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return this.ephemeral.delete(type, modelId, dataName, version);
    }
    return this.persistent.delete(type, modelId, dataName, version);
  }

  removeLatestMarker(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<void> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return this.ephemeral.removeLatestMarker(type, modelId, dataName);
    }
    return this.persistent.removeLatestMarker(type, modelId, dataName);
  }

  collectGarbage(
    type: ModelType,
    modelId: string,
    options?: { dryRun?: boolean },
  ): Promise<GarbageCollectionResult> {
    return this.persistent.collectGarbage(type, modelId, options);
  }

  async listDataNames(type: ModelType, modelId: string): Promise<string[]> {
    const names = new Set([
      ...await dataNamesOf(this.persistent, type, modelId),
      ...await dataNamesOf(this.ephemeral, type, modelId),
    ]);
    return [...names];
  }

  // Ephemeral data lives only as long as the process, so data retention
  // reads and ages out persistent data alone.
  findVersionsCreatedBefore(
    cutoff: Date,
    options: FindVersionsCreatedBeforeOptions,
  ): Promise<AgedDataVersionPage> {
    if (!this.persistent.findVersionsCreatedBefore) {
      return Promise.resolve({ versions: [] });
    }
    return this.persistent.findVersionsCreatedBefore(cutoff, options);
  }

  declaredGarbageCandidates(
    options: { limit: number; cursor?: string },
  ): Promise<BehaviorRef[]> {
    return this.persistent.declaredGarbageCandidates?.(options) ??
      Promise.resolve([]);
  }

  collectDeclaredGarbageBatch(
    options: DeclaredGarbageBatchOptions,
  ): Promise<DeclaredGarbageBatchResult> {
    if (!this.persistent.collectDeclaredGarbageBatch) {
      return Promise.resolve({
        versionsRemoved: 0,
        bytesReclaimed: 0,
        touched: [],
        failed: 0,
      });
    }
    return this.persistent.collectDeclaredGarbageBatch(options);
  }

  raiseVersionFloor(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<void> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return Promise.resolve();
    }
    if (!this.persistent.raiseVersionFloor) return Promise.resolve();
    return this.persistent.raiseVersionFloor(
      type,
      modelId,
      dataName,
      version,
    );
  }

  async olderSpecLatestVersions(
    type: ModelType,
    modelId: string,
  ): Promise<Array<{ dataName: string; version: number }>> {
    // a name the ephemeral store holds takes none of the persistent store's versions
    const ephemeralNames = new Set(
      this.ephemeral.findAllForModelSync(type, modelId).map((data) =>
        data.name
      ),
    );
    const ephemeral =
      await this.ephemeral.olderSpecLatestVersions?.(type, modelId) ?? [];
    const persistent =
      await this.persistent.olderSpecLatestVersions?.(type, modelId) ?? [];
    return [
      ...ephemeral,
      ...persistent.filter((row) => !ephemeralNames.has(row.dataName)),
    ];
  }

  hasPendingVersions(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<boolean> {
    if (!this.persistent.hasPendingVersions) return Promise.resolve(false);
    return this.persistent.hasPendingVersions(type, modelId, dataName);
  }

  async isStrayVersion(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<boolean> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return false;
    }
    return await this.persistent.isStrayVersion?.(
      type,
      modelId,
      dataName,
      version,
    ) ?? false;
  }

  rename(
    type: ModelType,
    modelId: string,
    oldName: string,
    newName: string,
  ): Promise<
    {
      oldName: string;
      newName: string;
      copiedVersion: number;
      newVersion: number;
    }
  > {
    if (this.ephemeral.getLatestVersionSync(type, modelId, oldName) !== null) {
      return this.ephemeral.rename(type, modelId, oldName, newName);
    }
    return this.persistent.rename(type, modelId, oldName, newName);
  }

  async findByName(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Data | null> {
    const ephResult = await this.ephemeral.findByName(
      type,
      modelId,
      dataName,
      version,
    );
    if (ephResult) return ephResult;
    return this.persistent.findByName(type, modelId, dataName, version);
  }

  async findById(
    type: ModelType,
    modelId: string,
    dataId: DataId,
    version?: number,
  ): Promise<Data | null> {
    const ephResult = await this.ephemeral.findById(
      type,
      modelId,
      dataId,
      version,
    );
    if (ephResult) return ephResult;
    return this.persistent.findById(type, modelId, dataId, version);
  }

  async listVersions(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): Promise<number[]> {
    const ephVersions = await this.ephemeral.listVersions(
      type,
      modelId,
      dataName,
    );
    if (ephVersions.length > 0) return ephVersions;
    return this.persistent.listVersions(type, modelId, dataName);
  }

  async findAllForModel(
    type: ModelTypeInput,
    modelId: string,
    options?: FindAllGlobalOptions,
  ): Promise<Data[]> {
    const coerced = coerceModelType(type);
    const [ephResults, persResults] = await Promise.all([
      this.ephemeral.findAllForModel(coerced, modelId, options),
      this.persistent.findAllForModel(coerced, modelId, options),
    ]);

    const seen = new Set<string>();
    const merged: Data[] = [];
    for (const data of ephResults) {
      seen.add(data.name);
      merged.push(data);
    }
    for (const data of persResults) {
      if (!seen.has(data.name)) merged.push(data);
    }
    return merged;
  }

  async *iterateForModel(
    type: ModelTypeInput,
    modelId: string,
  ): AsyncIterable<Data> {
    const coerced = coerceModelType(type);
    const seen = new Set<string>();
    for await (const data of this.ephemeral.iterateForModel(coerced, modelId)) {
      seen.add(data.name);
      yield data;
    }
    for await (
      const data of this.persistent.iterateForModel(coerced, modelId)
    ) {
      if (!seen.has(data.name)) yield data;
    }
  }

  async findAllForType(
    type: ModelTypeInput,
    options?: FindAllForTypeOptions,
  ): Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  > {
    const coerced = coerceModelType(type);
    const [ephResults, persResults] = await Promise.all([
      this.ephemeral.findAllForType(coerced, options),
      this.persistent.findAllForType(coerced, options),
    ]);

    const seen = new Set<string>();
    const merged: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];
    for (const item of ephResults) {
      seen.add(`${item.modelId}:${item.data.name}`);
      merged.push(item);
    }
    for (const item of persResults) {
      if (!seen.has(`${item.modelId}:${item.data.name}`)) merged.push(item);
    }
    return merged;
  }

  async findAllGlobal(options?: FindAllGlobalOptions): Promise<
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  > {
    const [ephResults, persResults] = await Promise.all([
      this.ephemeral.findAllGlobal(options),
      this.persistent.findAllGlobal(options),
    ]);

    const seen = new Set<string>();
    const merged: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];
    for (const item of ephResults) {
      seen.add(
        `${item.modelType.normalized}:${item.modelId}:${item.data.name}`,
      );
      merged.push(item);
    }
    for (const item of persResults) {
      const key =
        `${item.modelType.normalized}:${item.modelId}:${item.data.name}`;
      if (!seen.has(key)) merged.push(item);
    }
    return merged;
  }

  async getContent(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null> {
    const ephContent = await this.ephemeral.getContent(
      type,
      modelId,
      dataName,
      version,
    );
    if (ephContent) return ephContent;
    return this.persistent.getContent(type, modelId, dataName, version);
  }

  async getStoredContent(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
  ): Promise<Uint8Array | null> {
    const ephContent = await this.ephemeral.getStoredContent(
      type,
      modelId,
      dataName,
      version,
    );
    if (ephContent) return ephContent;
    return this.persistent.getStoredContent(type, modelId, dataName, version);
  }

  ensureContentLocal(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
    knownSize?: number,
  ): Promise<ContentAvailability> {
    const repo = this.holdsEphemerally(
        coerceModelType(type),
        modelId,
        dataName,
        version,
      )
      ? this.ephemeral
      : this.persistent;
    return repo.ensureContentLocal(
      type,
      modelId,
      dataName,
      version,
      knownSize,
    );
  }

  isContentAcceptedSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
    size: number,
  ): boolean {
    const repo = this.holdsEphemerally(type, modelId, dataName, version)
      ? this.ephemeral
      : this.persistent;
    return repo.isContentAcceptedSync(type, modelId, dataName, version, size);
  }

  private holdsEphemerally(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number | undefined,
  ): boolean {
    if (version === undefined) {
      return this.ephemeral.getLatestVersionSync(type, modelId, dataName) !==
        null;
    }
    return this.ephemeral.listVersionsSync(type, modelId, dataName)
      .includes(version);
  }

  async *stream(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): AsyncIterable<Uint8Array> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      yield* this.ephemeral.stream(type, modelId, dataName, version);
      return;
    }
    yield* this.persistent.stream(type, modelId, dataName, version);
  }

  async *streamStored(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): AsyncIterable<Uint8Array> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      yield* this.ephemeral.streamStored(type, modelId, dataName, version);
      return;
    }
    yield* this.persistent.streamStored(type, modelId, dataName, version);
  }

  getPath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): string {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return this.ephemeral.getPath(type, modelId, dataName, version);
    }
    return this.persistent.getPath(type, modelId, dataName, version);
  }

  getContentPath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): string {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return this.ephemeral.getContentPath(type, modelId, dataName, version);
    }
    return this.persistent.getContentPath(type, modelId, dataName, version);
  }

  readablePath(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<string> {
    if (this.ephemeral.getLatestVersionSync(type, modelId, dataName) !== null) {
      return this.ephemeral.readablePath(type, modelId, dataName, version);
    }
    return this.persistent.readablePath(type, modelId, dataName, version);
  }

  nextId(): DataId {
    return this.persistent.nextId();
  }

  getLatestVersionSync(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number | null {
    const ephVersion = this.ephemeral.getLatestVersionSync(
      type,
      modelId,
      dataName,
    );
    if (ephVersion !== null) return ephVersion;
    return this.persistent.getLatestVersionSync(type, modelId, dataName);
  }

  findByNameSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Data | null {
    const ephResult = this.ephemeral.findByNameSync(
      type,
      modelId,
      dataName,
      version,
    );
    if (ephResult) return ephResult;
    return this.persistent.findByNameSync(type, modelId, dataName, version);
  }

  listVersionsSync(
    type: ModelType,
    modelId: string,
    dataName: string,
  ): number[] {
    const ephVersions = this.ephemeral.listVersionsSync(
      type,
      modelId,
      dataName,
    );
    if (ephVersions.length > 0) return ephVersions;
    return this.persistent.listVersionsSync(type, modelId, dataName);
  }

  getContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null {
    const ephContent = this.ephemeral.getContentSync(
      type,
      modelId,
      dataName,
      version,
    );
    if (ephContent) return ephContent;
    return this.persistent.getContentSync(type, modelId, dataName, version);
  }

  getStoredContentSync(
    type: ModelType,
    modelId: string,
    dataName: string,
    version?: number,
  ): Uint8Array | null {
    const ephContent = this.ephemeral.getStoredContentSync(
      type,
      modelId,
      dataName,
      version,
    );
    if (ephContent) return ephContent;
    return this.persistent.getStoredContentSync(
      type,
      modelId,
      dataName,
      version,
    );
  }

  findAllForModelSync(type: ModelType, modelId: string): Data[] {
    const ephResults = this.ephemeral.findAllForModelSync(type, modelId);
    const persResults = this.persistent.findAllForModelSync(type, modelId);

    const seen = new Set<string>();
    const merged: Data[] = [];
    for (const data of ephResults) {
      seen.add(data.name);
      merged.push(data);
    }
    for (const data of persResults) {
      if (!seen.has(data.name)) merged.push(data);
    }
    return merged;
  }

  findSpecLatestForModelSync(type: ModelType, modelId: string): Data[] {
    // content is read by name and version, ephemeral store first, so a name
    // the ephemeral store holds takes none of the persistent store's versions
    const merged = this.ephemeral.findSpecLatestForModelSync(type, modelId);
    const ephemeralNames = new Set(merged.map((data) => data.name));
    for (
      const data of this.persistent.findSpecLatestForModelSync(type, modelId)
    ) {
      if (!ephemeralNames.has(data.name)) merged.push(data);
    }
    return merged;
  }

  findAllGlobalSync(options?: FindAllGlobalOptions): Array<
    { data: Data; modelType: ModelType; modelId: string }
  > {
    const ephResults = this.ephemeral.findAllGlobalSync(options);
    const persResults = this.persistent.findAllGlobalSync(options);

    const seen = new Set<string>();
    const merged: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];
    for (const item of ephResults) {
      seen.add(
        `${item.modelType.normalized}:${item.modelId}:${item.data.name}`,
      );
      merged.push(item);
    }
    for (const item of persResults) {
      const key =
        `${item.modelType.normalized}:${item.modelId}:${item.data.name}`;
      if (!seen.has(key)) merged.push(item);
    }
    return merged;
  }

  async saveDeferred(
    type: ModelType,
    modelId: string,
    data: Data,
    content: Uint8Array,
  ): Promise<DeferredWriteReceipt> {
    await this.assertKindAcrossStores(type, modelId, data);
    const replacedSpec = await this.specChangeAcrossStores(
      type,
      modelId,
      data,
    );
    const repo = this.routeWrite(data);
    const { replacedSpec: _inner, ...receipt } = await repo.saveDeferred(
      type,
      modelId,
      data,
      content,
    );
    this.recordDeferredIssuer(
      repo,
      receipt.type,
      receipt.modelId,
      receipt.dataName,
      receipt.version,
    );
    return { ...receipt, ...(replacedSpec ? { replacedSpec } : {}) };
  }

  async finalizeVersionDeferred(
    type: ModelType,
    modelId: string,
    data: Data,
    version: number,
    priorVersions?: number[],
    options?: FinalizeVersionOptions,
  ): Promise<
    { receipt: DeferredWriteReceipt; size: number; checksum: string }
  > {
    const repo = this.routeWrite(data);
    const result = await repo.finalizeVersionDeferred(
      type,
      modelId,
      data,
      version,
      priorVersions,
      options,
    );
    this.recordDeferredIssuer(repo, type, modelId, data.name, version);
    return result;
  }

  /**
   * promotes persistent first so a persistent failure leaves nothing promoted;
   * a failure keeps the receipts' issuers so the rollback still finds them
   */
  async advanceLatestMarkers(
    receipts: DeferredWriteReceipt[],
  ): Promise<void> {
    for (const repo of [this.persistent, this.ephemeral]) {
      const issued = this.receiptsIssuedBy(repo, receipts);
      if (issued.length > 0) await repo.advanceLatestMarkers(issued);
    }
    this.forgetDeferredIssuers(receipts);
  }

  /**
   * both repositories are attempted, so one failing never strands the other's
   * deferred versions
   */
  async rollbackVersions(
    receipts: DeferredWriteReceipt[],
  ): Promise<void> {
    const errors: unknown[] = [];
    try {
      for (const repo of [this.persistent, this.ephemeral]) {
        const issued = this.receiptsIssuedBy(repo, receipts);
        if (issued.length === 0) continue;
        try {
          await repo.rollbackVersions(issued);
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      this.forgetDeferredIssuers(receipts);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "Rolling back deferred writes failed");
    }
  }

  async findByTaggedName(
    modelName: string,
    dataName: string,
  ): Promise<Array<{ data: Data; modelType: ModelType; modelId: string }>> {
    const ephResults = await this.ephemeral.findByTaggedName(
      modelName,
      dataName,
    );
    const persResults = await this.persistent.findByTaggedName(
      modelName,
      dataName,
    );

    const seen = new Set<string>();
    const merged: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];
    for (const item of ephResults) {
      seen.add(
        `${item.modelType.normalized}:${item.modelId}:${item.data.name}`,
      );
      merged.push(item);
    }
    for (const item of persResults) {
      const key =
        `${item.modelType.normalized}:${item.modelId}:${item.data.name}`;
      if (!seen.has(key)) merged.push(item);
    }
    return merged;
  }
}

function deferredKey(receipt: DeferredWriteReceipt): string {
  return [
    receipt.type.normalized,
    receipt.modelId,
    receipt.dataName,
    receipt.version,
  ].join("\0");
}
