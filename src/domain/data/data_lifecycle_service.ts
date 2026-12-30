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

import { maxOf } from "../array_extrema.ts";
import { getLogger } from "@logtape/logtape";
import type { Data } from "./data.ts";
import type { Lifetime } from "./data_metadata.ts";
import { parseDataDuration } from "./duration.ts";
import type {
  BehaviorDataGuard,
  BehaviorRef,
  UnifiedDataRepository,
} from "./repositories.ts";
import {
  ContentRefPins,
  deleteNameKeepingPinned,
  type NameRemoval,
} from "./content_ref_pins.ts";
import { versionFactsOf } from "./keep_last_versions.ts";
import { nameExpiry } from "./spec_lifetime_expiry.ts";
import type { WorkflowRunRepository } from "../workflows/repositories.ts";
import type { ModelType } from "../models/model_type.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../workflows/workflow_id.ts";

const logger = getLogger(["swamp", "domain", "data", "lifecycle"]);

export interface ExpiredDataInfo {
  type: ModelType;
  modelId: string;
  dataName: string;
  data: Data;
  reason: "duration-expired" | "workflow-deleted" | "job-deleted";
  /** absent when the whole name expired */
  versions?: readonly number[];
  specNames?: readonly string[];
}

export interface VersionGcPreviewInfo {
  type: ModelType;
  modelId: string;
  versionsWouldBeRemoved: number;
  bytesWouldBeReclaimed: number;
}

/** a version kept because a surviving log still shows it */
export interface PinnedVersionId {
  modelType: string;
  modelId: string;
  dataName: string;
  version: number;
}

export interface LifecycleGCResult {
  dataEntriesExpired: number;
  versionsDeleted: number;
  bytesReclaimed: number;
  /** versions kept past their lifetime or limit because a log still shows them */
  versionsPinned?: number;
  pinnedVersions?: PinnedVersionId[];
  dryRun: boolean;
  expiredEntries: Array<{
    type: string;
    modelId: string;
    dataName: string;
    reason: string;
    versionCount: number;
    /** present when only these specs' versions expired and the name remains */
    specNames?: readonly string[];
  }>;
}

export interface DataRetentionResult {
  entriesDeleted: number;
  versionsDeleted: number;
  bytesReclaimed: number;
  /** aged versions kept because a surviving log still shows them */
  versionsPinned?: number;
  pinnedVersions?: PinnedVersionId[];
  more: boolean;
  /**
   * names whose deletion failed and were skipped; retention left them in place,
   * so a caller must not report the cutoff as applied
   */
  failed: number;
  /** names left for a later pass because their behavior was busy */
  busy?: number;
  dryRun: boolean;
}

export interface DeleteDataOlderThanOptions {
  dryRun: boolean;
  /**
   * a name deleted whole counts all its versions and is never split, so a call
   * can pass the limit by the versions of its last name
   */
  limit?: number;
  /**
   * injected so the data context stays independent of the retention context,
   * which owns the exemption list
   */
  isExempt: (modelType: string) => boolean;
  /**
   * lets the repository leave exempt types out of its candidates; isExempt is
   * still checked
   */
  exemptTypes?: readonly string[];
  mayChange?: BehaviorDataGuard;
  offered?: (modelType: string, modelId: string) => boolean;
  /**
   * kept across the batches of one pass so each batch resumes where the last
   * stopped instead of re-reading every kept name; absent, the call scans from
   * the start
   */
  scan?: DataRetentionScan;
}

export interface DataRetentionScan {
  cursor?: string;
  readonly settledNames: Set<string>;
  /** Versions already counted (a dry run lists them again). */
  readonly countedVersions: Set<string>;
}

const RETENTION_PAGE_SIZE = 500;

export interface DeclaredLimitScan {
  cursor?: string;
}

export interface DeclaredLimitBatchResult {
  versionsDeleted: number;
  bytesReclaimed: number;
  touched: string[];
  failed: number;
  /** names left for a later pass because their behavior was busy */
  busy?: number;
  /** kept for a surviving log; never counted as failed */
  versionsPinned?: number;
  more: boolean;
}

/**
 * injected as a port so the service stays decoupled from the definition
 * repository; libswamp wires it with the same lookup swamp model get uses,
 * covering models/ and auto-definitions
 */
export type IsModelLive = (
  type: ModelType,
  modelId: string,
) => Promise<boolean>;

/**
 * data whose owning model definition does not exist; aggregated per (type,
 * modelId), so every data name under an orphaned model is orphaned together
 */
export interface OrphanedDataInfo {
  type: ModelType;
  modelId: string;
  modelName?: string;
  dataNames: string[];
  versionCount: number;
  bytesReclaimed: number;
}

export interface OrphanReclamationResult {
  modelsReclaimed: number;
  dataEntriesReclaimed: number;
  versionsDeleted: number;
  bytesReclaimed: number;
  dryRun: boolean;
  reclaimedModels: Array<{
    type: string;
    modelId: string;
    modelName?: string;
    dataNames: string[];
    versionCount: number;
    bytesReclaimed: number;
    /** only where a team shares the datastore */
    recordedBy?: string[];
  }>;
  leftOut: OrphanLeftOut[];
}

/** orphaned data a prune did not take, being or maybe being another's */
export interface OrphanLeftOut {
  type: string;
  modelId: string;
  modelName?: string;
  dataNames: string[];
  versionCount: number;
  reason: "recorded_by_others" | "refused_create";
  recordedBy: string[];
}

/** who recorded an orphan's data, for a datastore a team shares */
export interface OrphanRecorders {
  /** "unknown" for data the datastore no longer knows the writer of */
  readonly recordedBy: string[];
  /** set unless all of it is known to be the caller's own */
  readonly leaveOut?: OrphanLeftOut["reason"];
  /** set when nobody may take it now, whatever they ask for */
  readonly refusal?: Error;
}

/** undefined where no team shares the datastore, so all of it is the caller's */
export type RecordersOf = (
  type: ModelType,
  modelId: string,
) => Promise<OrphanRecorders | undefined>;

export interface RecordersCaller {
  /** the member asking; undefined for a command on serve's own host */
  readonly principal?: string;
  /** set when serve answers a member, whoever claimed the datastore */
  readonly throughServe?: boolean;
}

export interface DataLifecycleService {
  findExpiredData(): Promise<ExpiredDataInfo[]>;

  /**
   * null when nothing of the name expired; olderSpecLatest is the name's
   * entry from olderSpecLatestByName, the only way past a live latest
   */
  expiryOf(
    type: ModelType,
    modelId: string,
    latest: Data,
    olderSpecLatest?: readonly number[],
  ): Promise<ExpiredDataInfo | null>;

  previewVersionGarbage(): Promise<VersionGcPreviewInfo[]>;

  deleteExpiredData(options?: {
    dryRun?: boolean;
  }): Promise<LifecycleGCResult>;

  /**
   * strict retention: a name whose latest version is older than the cutoff is
   * deleted whole, otherwise only its older versions go; exempt model types and
   * names with an in-flight deferred write are left alone
   */
  deleteDataOlderThan(
    cutoff: Date,
    options: DeleteDataOlderThanOptions,
  ): Promise<DataRetentionResult>;

  /**
   * one bounded batch of each name's declared garbageCollection; the scan
   * carries the position between the batches of one pass
   */
  deleteVersionsBeyondDeclaredLimits(options: {
    limit: number;
    scan: DeclaredLimitScan;
    now: number;
    mayChange?: BehaviorDataGuard;
    offered?: (modelType: string, modelId: string) => boolean;
  }): Promise<DeclaredLimitBatchResult>;

  /** read-only: the behaviors the next declared-limit batch examines */
  declaredLimitCandidates(options: {
    limit: number;
    scan: DeclaredLimitScan;
  }): Promise<BehaviorRef[]>;

  /** read-only: the behaviors the next age batch examines */
  dataOlderThanCandidates(
    cutoff: Date,
    options: Pick<
      DeleteDataOlderThanOptions,
      "limit" | "scan" | "isExempt" | "exemptTypes"
    >,
  ): Promise<BehaviorRef[]>;

  findOrphanedData(isModelLive: IsModelLive): Promise<OrphanedDataInfo[]>;

  deleteOrphanedData(options: {
    isModelLive: IsModelLive;
    dryRun?: boolean;
    recordersOf?: RecordersOf;
    includeOthers?: boolean;
  }): Promise<OrphanReclamationResult>;

  isExpired(data: Data): Promise<boolean>;

  calculateExpiration(lifetime: Lifetime, createdAt: Date): Date | null;
}

export class DefaultDataLifecycleService implements DataLifecycleService {
  constructor(
    private readonly dataRepo: UnifiedDataRepository,
    private readonly workflowRunRepo: WorkflowRunRepository,
  ) {}

  calculateExpiration(lifetime: Lifetime, createdAt: Date): Date | null {
    if (lifetime === "infinite") {
      return null;
    }

    if (lifetime === "ephemeral") {
      // Ephemeral data is routed to the in-memory repository by
      // CompositeUnifiedDataRepository and never reaches persistent storage.
      return null;
    }

    if (lifetime === "job" || lifetime === "workflow") {
      return null;
    }

    try {
      const durationMs = parseDataDuration(lifetime);
      return new Date(createdAt.getTime() + durationMs);
    } catch (error) {
      logger.error("Failed to parse lifetime duration: {lifetime}", {
        lifetime,
        error,
      });
      return null;
    }
  }

  async isExpired(data: Data): Promise<boolean> {
    const expiration = this.calculateExpiration(
      data.lifetime,
      new Date(data.createdAt),
    );

    if (data.lifetime === "workflow" || data.lifetime === "job") {
      const workflowId = data.ownerDefinition.workflowId;
      const workflowRunId = data.ownerDefinition.workflowRunId;

      if (!workflowId || !workflowRunId) {
        logger.warn(
          "Data '{dataName}' has {lifetime} lifetime but missing workflowId or workflowRunId",
          { dataName: data.name, lifetime: data.lifetime },
        );
        return false;
      }

      try {
        const workflowRun = await this.workflowRunRepo.findById(
          createWorkflowId(workflowId),
          createWorkflowRunId(workflowRunId),
        );
        return workflowRun === null;
      } catch (error) {
        logger.error(
          "Error checking workflow run {workflowId}/{workflowRunId}",
          { workflowId, workflowRunId, error },
        );
        return false; // Don't delete on error
      }
    }

    if (expiration === null) {
      return false;
    }

    return Date.now() > expiration.getTime();
  }

  async expiryOf(
    type: ModelType,
    modelId: string,
    latest: Data,
    olderSpecLatest: readonly number[] = [],
  ): Promise<ExpiredDataInfo | null> {
    // a tombstone keeps a deleted resource's final state until explicitly removed
    if (latest.isDeleted) return null;
    const latestExpired = await this.isExpired(latest);
    let expiredData: Data | null = latestExpired ? latest : null;
    for (const version of latestExpired ? [] : olderSpecLatest) {
      if (version >= latest.version) continue;
      const data = await this.dataRepo.findByName(
        type,
        modelId,
        latest.name,
        version,
      );
      if (data === null || data.isDeleted || !(await this.isExpired(data))) {
        continue;
      }
      if (expiredData === null || data.version > expiredData.version) {
        expiredData = data;
      }
    }
    if (expiredData === null) return null;
    const reason: ExpiredDataInfo["reason"] =
      expiredData.lifetime === "workflow"
        ? "workflow-deleted"
        : expiredData.lifetime === "job"
        ? "job-deleted"
        : "duration-expired";
    const whole: ExpiredDataInfo = {
      type,
      modelId,
      dataName: latest.name,
      data: latest,
      reason,
    };
    // each version read itself, not through the catalog: a live spec missed here would be deleted
    const versions = (await this.dataRepo.listVersions(
      type,
      modelId,
      latest.name,
    )).filter((version) => version <= latest.version);
    if (versions.length <= 1) return latestExpired ? whole : null;
    const read = new Map<number, Data | null>([[latest.version, latest]]);
    const versionData = async (version: number) => {
      if (!read.has(version)) {
        read.set(
          version,
          await this.dataRepo.findByName(type, modelId, latest.name, version),
        );
      }
      return read.get(version)!;
    };
    const expiry = await nameExpiry(
      versions,
      async (version) => {
        const data = await versionData(version);
        return data === null ? null : versionFactsOf(data.tags, data.isDeleted);
      },
      async (version) => {
        if (version === latest.version) return latestExpired;
        const data = await versionData(version);
        return data !== null && await this.isExpired(data);
      },
    );
    if (expiry.kind === "none") return null;
    if (expiry.kind === "whole") return whole;
    // which version ends up latest is not known until a deferred write settles
    if (
      await this.dataRepo.hasPendingVersions?.(type, modelId, latest.name)
    ) {
      return null;
    }
    return {
      ...whole,
      versions: expiry.versions,
      specNames: expiry.specNames,
    };
  }

  /** one repository read per model, kept for a single pass only */
  private olderSpecLatestPass() {
    const byModel = new Map<string, Promise<Map<string, number[]>>>();
    return async (type: ModelType, modelId: string, dataName: string) => {
      const key = `${type.normalized}/${modelId}`;
      let found = byModel.get(key);
      if (found === undefined) {
        // a failed read nominates nothing, so an expired latest still expires
        found = olderSpecLatestByName(this.dataRepo, type, modelId).catch(
          (error) => {
            logger.warn(
              "Could not list older spec versions of {path}",
              { path: key, error },
            );
            return new Map<string, number[]>();
          },
        );
        byModel.set(key, found);
      }
      return (await found).get(dataName) ?? [];
    };
  }

  async findExpiredData(): Promise<ExpiredDataInfo[]> {
    const expired: ExpiredDataInfo[] = [];

    const allData = await this.dataRepo.findAllGlobal();
    const nominated = this.olderSpecLatestPass();
    for (const { data, modelType, modelId } of allData) {
      try {
        const found = await this.expiryOf(
          modelType,
          modelId,
          data,
          await nominated(modelType, modelId, data.name),
        );
        if (found) expired.push(found);
      } catch (error) {
        logger.error(
          "Error checking data {path}",
          {
            path: `${modelType.toDirectoryPath()}/${modelId}/${data.name}`,
            error,
          },
        );
      }
    }

    return expired;
  }

  async previewVersionGarbage(): Promise<VersionGcPreviewInfo[]> {
    const previews: VersionGcPreviewInfo[] = [];
    const allData = await this.dataRepo.findAllGlobal();
    const seen = new Set<string>();
    for (const { modelType, modelId } of allData) {
      const key = `${modelType.toDirectoryPath()}/${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      try {
        const result = await this.dataRepo.collectGarbage(
          modelType,
          modelId,
          { dryRun: true },
        );
        if (result.versionsRemoved > 0) {
          previews.push({
            type: modelType,
            modelId,
            versionsWouldBeRemoved: result.versionsRemoved,
            bytesWouldBeReclaimed: result.bytesReclaimed,
          });
        }
      } catch (error) {
        logger.error(
          "Error previewing version GC on {path}",
          { path: key, error },
        );
      }
    }
    return previews;
  }

  async deleteExpiredData(options?: {
    dryRun?: boolean;
  }): Promise<LifecycleGCResult> {
    const dryRun = options?.dryRun ?? false;

    // Single findAllGlobal() scan — reused for both expired-data detection
    // and version GC's unique-model iteration
    const allData = await this.dataRepo.findAllGlobal();

    const expiredData: ExpiredDataInfo[] = [];
    const nominated = this.olderSpecLatestPass();
    for (const { data, modelType, modelId } of allData) {
      try {
        const found = await this.expiryOf(
          modelType,
          modelId,
          data,
          await nominated(modelType, modelId, data.name),
        );
        if (found) expiredData.push(found);
      } catch (error) {
        console.error(
          `Error checking data ${modelType.toDirectoryPath()}/${modelId}/${data.name}:`,
          error,
        );
      }
    }

    let versionsDeleted = 0;
    let bytesReclaimed = 0;
    let versionsPinned = 0;
    const pinnedVersions: PinnedVersionId[] = [];
    const expiredEntries: LifecycleGCResult["expiredEntries"] = [];
    const pins = new ContentRefPins(this.dataRepo);

    const expire = async (
      expired: ExpiredDataInfo,
      versions?: readonly number[],
    ) => {
      const { type, modelId, dataName } = expired;
      const listed = versions ?? expired.versions ??
        await this.dataRepo.listVersions(type, modelId, dataName);
      // measured before the removal takes the files
      const sizes = new Map<number, number>();
      for (const version of listed) {
        sizes.set(
          version,
          await this.storedSize(type, modelId, dataName, version),
        );
      }
      const removal = await deleteExpiredVersions(
        this.dataRepo,
        pins,
        expired,
        { dryRun, ...(versions === undefined ? {} : { versions }) },
      );
      for (const version of removal.deleted) {
        bytesReclaimed += sizes.get(version) ?? 0;
      }
      versionsDeleted += removal.deleted.length;
      return removal;
    };

    // a name kept for a log goes again after the rest, its log among them
    const kept: Array<{ expired: ExpiredDataInfo; pinned: number[] }> = [];
    const counts = new Map<ExpiredDataInfo, number>();
    for (const expired of expiredData) {
      const removal = await expire(expired);
      counts.set(expired, removal.deleted.length);
      if (removal.pinned.length > 0) {
        kept.push({ expired, pinned: removal.pinned });
      }
    }
    for (const { expired, pinned } of kept) {
      const removal = await expire(expired, pinned);
      counts.set(expired, counts.get(expired)! + removal.deleted.length);
      versionsPinned += removal.pinned.length;
      for (const version of removal.pinned) {
        pinnedVersions.push({
          modelType: expired.type.normalized,
          modelId: expired.modelId,
          dataName: expired.dataName,
          version,
        });
      }
    }
    for (const expired of expiredData) {
      expiredEntries.push({
        type: expired.type.toDirectoryPath(),
        modelId: expired.modelId,
        dataName: expired.dataName,
        reason: expired.reason,
        versionCount: counts.get(expired)!,
        ...(expired.specNames ? { specNames: expired.specNames } : {}),
      });
    }

    const seen = new Set<string>();
    for (const { modelType, modelId } of allData) {
      const key = `${modelType.toDirectoryPath()}/${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      try {
        const result = await this.dataRepo.collectGarbage(
          modelType,
          modelId,
          { dryRun },
        );
        versionsDeleted += result.versionsRemoved;
        bytesReclaimed += result.bytesReclaimed;
        versionsPinned += result.versionsPinned ?? 0;
        for (const { dataName, version } of result.pinnedVersions ?? []) {
          pinnedVersions.push({
            modelType: modelType.normalized,
            modelId,
            dataName,
            version,
          });
        }
      } catch (error) {
        logger.error(
          "Error running GC on {path}",
          { path: `${modelType.toDirectoryPath()}/${modelId}`, error },
        );
      }
    }

    return {
      dataEntriesExpired: expiredEntries.length,
      versionsDeleted,
      bytesReclaimed,
      versionsPinned,
      pinnedVersions,
      dryRun,
      expiredEntries,
    };
  }

  private async storedSize(
    type: ModelType,
    modelId: string,
    dataName: string,
    version: number,
  ): Promise<number> {
    try {
      const contentPath = this.dataRepo.getContentPath(
        type,
        modelId,
        dataName,
        version,
      );
      return (await Deno.stat(contentPath)).size;
    } catch {
      return 0;
    }
  }

  async deleteDataOlderThan(
    cutoff: Date,
    options: DeleteDataOlderThanOptions,
  ): Promise<DataRetentionResult> {
    const { dryRun, limit, isExempt } = options;
    const pinnedVersions: PinnedVersionId[] = [];
    const result: DataRetentionResult = {
      entriesDeleted: 0,
      versionsDeleted: 0,
      bytesReclaimed: 0,
      more: false,
      failed: 0,
      versionsPinned: 0,
      pinnedVersions,
      dryRun,
    };
    const repo = this.dataRepo;
    if (!repo.findVersionsCreatedBefore) return result;
    const pins = new ContentRefPins(repo);
    const keep = (
      type: ModelType,
      modelId: string,
      dataName: string,
      versions: Iterable<number>,
    ) => {
      for (const version of versions) {
        result.versionsPinned = (result.versionsPinned ?? 0) + 1;
        pinnedVersions.push({
          modelType: type.normalized,
          modelId,
          dataName,
          version,
        });
      }
    };

    // Names already settled (deleted whole, or skipped) and versions already
    // counted. A dry run deletes nothing, so later pages list them again.
    const scan = options.scan;
    const settledNames = scan?.settledNames ?? new Set<string>();
    const countedVersions = scan?.countedVersions ?? new Set<string>();
    const atLimit = () =>
      limit !== undefined && result.versionsDeleted >= limit;

    let cursor: string | undefined = scan?.cursor;
    do {
      // The page a batch stops in is read again by the next one; the names
      // it settled are skipped there.
      const pageCursor = cursor;
      if (scan) scan.cursor = pageCursor;
      const page = await repo.findVersionsCreatedBefore(cutoff, {
        limit: RETENTION_PAGE_SIZE,
        cursor,
        excludeTypes: options.exemptTypes,
      });
      cursor = page.cursor;

      const groups = new Map<string, typeof page.versions>();
      for (const aged of page.versions) {
        const key = [aged.type.normalized, aged.modelId, aged.dataName].join(
          "\0",
        );
        const group = groups.get(key);
        if (group) group.push(aged);
        else groups.set(key, [aged]);
      }

      for (
        const [nameKey, group] of await this.logGroupsFirst(
          groups,
          pins,
          isExempt,
        )
      ) {
        if (settledNames.has(nameKey)) continue;
        const { type, modelId, dataName } = group[0];
        if (isExempt(type.normalized)) {
          settledNames.add(nameKey);
          continue;
        }
        if (atLimit()) {
          result.more = true;
          return result;
        }
        try {
          if (
            options.mayChange !== undefined &&
            !(await options.mayChange(type.normalized, modelId))
          ) {
            // past the behaviors locked for this batch: the next batch, which
            // re-reads this page, locks it first
            if (options.offered?.(type.normalized, modelId) === false) {
              result.more = true;
              return result;
            }
            settledNames.add(nameKey);
            result.busy = (result.busy ?? 0) + 1;
            continue;
          }
          // An in-flight deferred write would be lost with its name, and
          // which version will be latest is not known until it settles.
          if (await repo.hasPendingVersions?.(type, modelId, dataName)) {
            settledNames.add(nameKey);
            continue;
          }
          const latestVersion = repo.getLatestVersionSync(
            type,
            modelId,
            dataName,
          );
          if (latestVersion === null) {
            // No promoted latest to judge the name by; leave it.
            settledNames.add(nameKey);
            continue;
          }
          // Read the latest version itself, not a rename's target.
          const latest = await repo.findByName(
            type,
            modelId,
            dataName,
            latestVersion,
          );

          if (
            latest &&
            latest.createdAt.getTime() < cutoff.getTime()
          ) {
            const sizes = new Map(group.map((v) => [v.version, v.size]));
            const versions = await repo.listVersions(type, modelId, dataName);
            // delete version by version, never the name's directory: a writer
            // without the global lock may add a version after this read, and
            // the per-version path keeps it and re-points latest
            const listed = versions.filter((v) => v <= latestVersion)
              .sort((a, b) => a - b);
            const pinned = await pins.pinnedVersions(
              type,
              modelId,
              dataName,
              listed,
            );
            const removable = listed.filter((v) => !pinned.has(v));
            let bytes = 0;
            for (const version of removable) {
              bytes += sizes.get(version) ??
                (await repo.findByName(type, modelId, dataName, version))
                  ?.size ??
                0;
            }
            if (!dryRun) {
              // recorded first, so a write after the name is emptied continues
              // above its last number and never reuses one another clone may
              // hold
              const newest = maxOf(listed);
              if (newest !== undefined) {
                await repo.raiseVersionFloor?.(
                  type,
                  modelId,
                  dataName,
                  newest,
                );
              }
              for (const version of removable) {
                await repo.delete(type, modelId, dataName, version);
                await pins.release(type, modelId, dataName, version);
              }
            } else {
              for (const version of removable) {
                await pins.release(type, modelId, dataName, version);
              }
            }
            settledNames.add(nameKey);
            if (pinned.size === 0) result.entriesDeleted++;
            result.versionsDeleted += removable.length;
            result.bytesReclaimed += bytes;
            keep(type, modelId, dataName, pinned.keys());
            continue;
          }

          // The latest version is within retention: trim only the older
          // versions, through the per-version path that keeps the latest
          // marker and catalog flags consistent.
          for (const aged of group) {
            if (aged.version >= latestVersion) continue;
            const versionKey = `${nameKey}\0${aged.version}`;
            if (countedVersions.has(versionKey)) continue;
            if (atLimit()) {
              result.more = true;
              return result;
            }
            countedVersions.add(versionKey);
            const pinned = await pins.pinnedVersions(
              type,
              modelId,
              dataName,
              [aged.version],
            );
            if (pinned.size > 0) {
              keep(type, modelId, dataName, [aged.version]);
              continue;
            }
            if (!dryRun) {
              await repo.delete(type, modelId, dataName, aged.version);
            }
            await pins.release(type, modelId, dataName, aged.version);
            result.versionsDeleted++;
            result.bytesReclaimed += aged.size;
          }
          // Rows come oldest first and the latest is the name's newest, so
          // once it is among them every older version has been seen: the
          // name is settled, and later batches of the pass skip it.
          if (group.some((aged) => aged.version === latestVersion)) {
            settledNames.add(nameKey);
          }
        } catch (error) {
          logger.error(
            "Error applying data retention to {path}",
            {
              path: `${type.toDirectoryPath()}/${modelId}/${dataName}`,
              error,
            },
          );
          settledNames.add(nameKey);
          result.failed++;
        }
      }
    } while (cursor !== undefined);

    if (scan) scan.cursor = undefined;
    return result;
  }

  /**
   * a page's names holding referencing logs go first, so a log aged out with
   * its result releases it within the page
   */
  private async logGroupsFirst<
    T extends { type: ModelType; modelId: string; dataName: string },
  >(
    groups: Map<string, T[]>,
    pins: ContentRefPins,
    isExempt: (modelType: string) => boolean,
  ): Promise<Array<[string, T[]]>> {
    const first: Array<[string, T[]]> = [];
    const rest: Array<[string, T[]]> = [];
    for (const entry of groups) {
      const { type, modelId, dataName } = entry[1][0];
      let holdsLogs = false;
      try {
        holdsLogs = !isExempt(type.normalized) &&
          (await pins.logNames(type, modelId)).has(dataName);
      } catch {
        // the name's own pin check fails again and counts it failed
      }
      (holdsLogs ? first : rest).push(entry);
    }
    return [...first, ...rest];
  }

  declaredLimitCandidates(options: {
    limit: number;
    scan: DeclaredLimitScan;
  }): Promise<BehaviorRef[]> {
    return this.dataRepo.declaredGarbageCandidates?.({
      limit: options.limit,
      ...(options.scan.cursor !== undefined
        ? { cursor: options.scan.cursor }
        : {}),
    }) ?? Promise.resolve([]);
  }

  async dataOlderThanCandidates(
    cutoff: Date,
    options: Pick<
      DeleteDataOlderThanOptions,
      "limit" | "scan" | "isExempt" | "exemptTypes"
    >,
  ): Promise<BehaviorRef[]> {
    const repo = this.dataRepo;
    if (!repo.findVersionsCreatedBefore) return [];
    const settled = options.scan?.settledNames ?? new Set<string>();
    const behaviors = new Map<string, BehaviorRef>();
    let cursor = options.scan?.cursor;
    let versions = 0;
    do {
      const page = await repo.findVersionsCreatedBefore(cutoff, {
        limit: RETENTION_PAGE_SIZE,
        cursor,
        excludeTypes: options.exemptTypes,
      });
      cursor = page.cursor;
      for (const aged of page.versions) {
        const type = aged.type.normalized;
        if (options.isExempt(type)) continue;
        if (settled.has([type, aged.modelId, aged.dataName].join("\0"))) {
          continue;
        }
        behaviors.set(`${type}\0${aged.modelId}`, {
          modelType: type,
          modelId: aged.modelId,
        });
        versions++;
      }
    } while (
      cursor !== undefined &&
      (options.limit === undefined || versions < options.limit)
    );
    return [...behaviors.values()];
  }

  async deleteVersionsBeyondDeclaredLimits(options: {
    limit: number;
    scan: DeclaredLimitScan;
    now: number;
    mayChange?: BehaviorDataGuard;
    offered?: (modelType: string, modelId: string) => boolean;
  }): Promise<DeclaredLimitBatchResult> {
    if (!this.dataRepo.collectDeclaredGarbageBatch) {
      return {
        versionsDeleted: 0,
        bytesReclaimed: 0,
        touched: [],
        failed: 0,
        more: false,
      };
    }
    const batch = await this.dataRepo.collectDeclaredGarbageBatch({
      limit: options.limit,
      cursor: options.scan.cursor,
      now: options.now,
      ...(options.mayChange ? { mayChange: options.mayChange } : {}),
      ...(options.offered ? { offered: options.offered } : {}),
    });
    options.scan.cursor = batch.cursor;
    return {
      versionsDeleted: batch.versionsRemoved,
      bytesReclaimed: batch.bytesReclaimed,
      touched: batch.touched,
      failed: batch.failed,
      versionsPinned: batch.versionsPinned ?? 0,
      busy: batch.busy ?? 0,
      more: batch.cursor !== undefined,
    };
  }

  async findOrphanedData(
    isModelLive: IsModelLive,
  ): Promise<OrphanedDataInfo[]> {
    const allData = await this.dataRepo.findAllGlobal();

    // Group by (type, modelId) — the consistency boundary for a model's data.
    const groups = new Map<
      string,
      { type: ModelType; modelId: string; items: Data[] }
    >();
    for (const { data, modelType, modelId } of allData) {
      if (data.isDeleted) continue;
      const key = `${modelType.toDirectoryPath()}/${modelId}`;
      let group = groups.get(key);
      if (!group) {
        group = { type: modelType, modelId, items: [] };
        groups.set(key, group);
      }
      group.items.push(data);
    }

    const orphans: OrphanedDataInfo[] = [];
    for (const group of groups.values()) {
      // A model is orphaned iff its definition no longer exists. This check
      // matches `swamp model get` semantics (models/ AND auto-definitions/).
      if (await isModelLive(group.type, group.modelId)) continue;

      const dataNames = [...new Set(group.items.map((d) => d.name))];
      let versionCount = 0;
      let bytesReclaimed = 0;
      for (const name of dataNames) {
        const versions = await this.dataRepo.listVersions(
          group.type,
          group.modelId,
          name,
        );
        versionCount += versions.length;
        for (const version of versions) {
          const contentPath = this.dataRepo.getContentPath(
            group.type,
            group.modelId,
            name,
            version,
          );
          try {
            const stat = await Deno.stat(contentPath);
            bytesReclaimed += stat.size;
          } catch {
            // Ignore stat errors for missing files
          }
        }
      }

      orphans.push({
        type: group.type,
        modelId: group.modelId,
        // Report entries carry no modelName tag — take it from whichever
        // item has a non-empty one.
        modelName: group.items
          .map((d) => d.tags["modelName"])
          .find((n) => n !== undefined && n !== ""),
        dataNames,
        versionCount,
        bytesReclaimed,
      });
    }

    return orphans;
  }

  async deleteOrphanedData(options: {
    isModelLive: IsModelLive;
    dryRun?: boolean;
    recordersOf?: RecordersOf;
    includeOthers?: boolean;
  }): Promise<OrphanReclamationResult> {
    const dryRun = options.dryRun ?? false;
    const { taken: orphans, leftOut } = await splitByRecorder(
      await this.findOrphanedData(options.isModelLive),
      options.recordersOf,
      options.includeOthers ?? false,
    );

    let versionsDeleted = 0;
    let bytesReclaimed = 0;
    let dataEntriesReclaimed = 0;
    const reclaimedModels: OrphanReclamationResult["reclaimedModels"] = [];

    const pins = new ContentRefPins(this.dataRepo);
    for (const orphan of orphans) {
      bytesReclaimed += orphan.bytesReclaimed;
      dataEntriesReclaimed += orphan.dataNames.length;

      if (dryRun) {
        versionsDeleted += orphan.versionCount;
      } else {
        // the model's logs go first, so each releases the result it shows
        const names = await pins.logsFirst(
          orphan.type,
          orphan.modelId,
          orphan.dataNames,
          (name) => name,
        );
        for (const name of names) {
          const removal = await deleteNameKeepingPinned(
            this.dataRepo,
            pins,
            orphan.type,
            orphan.modelId,
            name,
            { dryRun: false },
          );
          versionsDeleted += removal.deleted.length;
        }
      }

      reclaimedModels.push({
        type: orphan.type.toDirectoryPath(),
        modelId: orphan.modelId,
        modelName: orphan.modelName,
        dataNames: orphan.dataNames,
        versionCount: orphan.versionCount,
        bytesReclaimed: orphan.bytesReclaimed,
        ...(orphan.recordedBy === undefined
          ? {}
          : { recordedBy: orphan.recordedBy }),
      });
    }

    return {
      modelsReclaimed: orphans.length,
      dataEntriesReclaimed,
      versionsDeleted,
      bytesReclaimed,
      dryRun,
      reclaimedModels,
      leftOut,
    };
  }
}

/** each name's spec-latest versions below its latest, from one read of the model */
export async function olderSpecLatestByName(
  repo: Pick<UnifiedDataRepository, "olderSpecLatestVersions">,
  type: ModelType,
  modelId: string,
): Promise<Map<string, number[]>> {
  const byName = new Map<string, number[]>();
  for (
    const { dataName, version } of await repo.olderSpecLatestVersions?.(
      type,
      modelId,
    ) ?? []
  ) {
    byName.set(dataName, [...byName.get(dataName) ?? [], version]);
  }
  return byName;
}

/**
 * removes what expired of a name, keeping versions a surviving log shows;
 * versions narrows a second pass over the pinned ones
 */
export async function deleteExpiredVersions(
  repo: Pick<
    UnifiedDataRepository,
    "listVersions" | "delete" | "raiseVersionFloor"
  >,
  pins: ContentRefPins,
  expired: Pick<
    ExpiredDataInfo,
    "type" | "modelId" | "dataName" | "versions"
  >,
  options: { dryRun: boolean; versions?: readonly number[] },
): Promise<NameRemoval> {
  const { type, modelId, dataName } = expired;
  const versions = options.versions ?? expired.versions;
  if (expired.versions !== undefined && !options.dryRun) {
    // raised first, so a later write never reuses a deleted newest version's number
    const newest = maxOf(expired.versions);
    if (newest !== undefined) {
      await repo.raiseVersionFloor?.(type, modelId, dataName, newest);
    }
  }
  return await deleteNameKeepingPinned(repo, pins, type, modelId, dataName, {
    dryRun: options.dryRun,
    ...(versions === undefined ? {} : { versions }),
  });
}

export async function splitByRecorder(
  orphans: readonly OrphanedDataInfo[],
  recordersOf: RecordersOf | undefined,
  includeOthers: boolean,
): Promise<{
  taken: (OrphanedDataInfo & { recordedBy?: string[] })[];
  leftOut: OrphanLeftOut[];
}> {
  const taken: (OrphanedDataInfo & { recordedBy?: string[] })[] = [];
  const leftOut: OrphanLeftOut[] = [];
  for (const orphan of orphans) {
    const recorders = await recordersOf?.(orphan.type, orphan.modelId);
    if (recorders === undefined) {
      taken.push(orphan);
      continue;
    }
    const { recordedBy, leaveOut, refusal } = recorders;
    if (includeOthers && refusal !== undefined) throw refusal;
    if (leaveOut === undefined || includeOthers) {
      taken.push({ ...orphan, recordedBy });
      continue;
    }
    const { type, modelId, modelName, dataNames, versionCount } = orphan;
    leftOut.push({
      type: type.toDirectoryPath(),
      modelId,
      modelName,
      dataNames,
      versionCount,
      reason: leaveOut,
      recordedBy,
    });
  }
  return { taken, leftOut };
}
