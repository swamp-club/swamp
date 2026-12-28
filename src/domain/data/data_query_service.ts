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

import { getLogger } from "@logtape/logtape";
import { join } from "@std/path";
import { Environment } from "cel-js";
import { coerceBigIntsShared } from "../../infrastructure/cel/cel_evaluator.ts";
import {
  type CatalogRow,
  type CatalogRowSource,
  type CatalogSortOrder,
  type CatalogStore,
  type PublishedRowRef,
  SPEC_LATEST_ROWS,
  SPEC_STEP_LATEST_ROWS,
} from "../../infrastructure/persistence/catalog_store.ts";
import { UserError } from "../errors.ts";
import {
  type QueryCursorPosition,
  type QuerySort,
  querySortTagKey,
} from "./query_sort.ts";
import { isUnreadableContentError } from "../datastore/unreadable_content.ts";
import {
  runDetached,
  setActiveSpanAttributes,
  withSpan,
} from "../../infrastructure/tracing/mod.ts";
import { isSafePathSegment } from "./foreign_catalog_export.ts";
import {
  type ContentAvailability,
  type ForeignContentFetcher,
  isForeignNamespace,
  type RenameForward,
  type UnifiedDataRepository,
} from "./repositories.ts";

export type { ForeignContentFetcher };
import type { DataRecord } from "./data_record.ts";
import {
  assertTypeChecks,
  type ASTNode,
  buildSpecNameFallback,
  calledModelFunctions,
  collectLatestRunWorkflows,
  collectModelReferences,
  collectRootIdentifiers,
  extractIntegerEquality,
  extractModelCall,
  extractModelNameEquality,
  extractStringEquality,
  extractTypeTagEquality,
  extractWorkflowRunIdLatestRun,
  HISTORY_OPT_IN_FIELDS,
  LATEST_RUN_FUNCTION,
  MODEL_FUNCTION,
  MODEL_FUNCTIONS,
  predicateConstrainsName,
  referencesAttributes,
  referencesContent,
  selectReadsContent,
  type SpecNameFallback,
  validateFieldReferences,
} from "./query_predicate.ts";
import { isJsonMediaType, isTextContentType } from "./content_type.ts";
import { findSpecCollisions, type SpecCollision } from "./spec_collision.ts";
import {
  type QueryProgram,
  type QueryView,
  QueryViewRefusal,
} from "./query_view.ts";
import {
  type ContentEncoding,
  encodeLoadableContent,
} from "./content_encoding.ts";
import { BinaryContentPredicateError } from "./binary_content_predicate_error.ts";
import {
  type LoadedItemRef,
  resourceLoadGuardOf,
  ResourceTooLargeToLoadError,
} from "./resource_load_guard.ts";
import { ModelType } from "../models/model_type.ts";
import type { Data } from "./data.ts";
import { isContentRef } from "./log_content_ref.ts";
import { ensureReferencedResultLocal } from "./readable_path.ts";
import {
  decodeRecordContent,
  fromRow,
  type RecordContentIdentity,
} from "./data_record_mapper.ts";
import { specNameClashRemedy } from "./spec_name_clash.ts";
import { garbageCollectionToColumn } from "./data_metadata.ts";
import { logicalSizeOf } from "./log_content_ref.ts";
import {
  readableOrStored,
  readableOrStoredSync,
  type StoredVersion,
} from "./resolved_content.ts";

export { type QueryProgram, type QueryView, QueryViewRefusal };

const logger = getLogger(["swamp", "domain", "data", "query"]);

function modelUnavailable(ast: ASTNode): UserError {
  const fn = modelFunctionAsTyped(ast);
  const noun = fn === MODEL_FUNCTION ? "model" : "behavior";
  return new UserError(
    `${fn}() is only available in swamp data query; ` +
      `here, match the ${noun} with modelId and modelType, e.g. ` +
      `modelId == "<definition id>"`,
  );
}

function modelFunctionAsTyped(ast: ASTNode): string {
  const called = calledModelFunctions(ast);
  return called.length === 1 ? called[0] : MODEL_FUNCTION;
}

const MAX_RENAME_HOPS = 5;

function renameKey(namespace: string, type: string, modelId: string): string {
  return `${namespace}\0${type}\0${modelId}`;
}

function collectModelReferencesLenient(selectAst: ASTNode): boolean {
  try {
    return collectModelReferences(selectAst).length > 0;
  } catch {
    // A malformed model() call is still a model() call.
    return true;
  }
}

function latestRunUnavailable(): UserError {
  return new UserError(
    `${LATEST_RUN_FUNCTION}() is only available in swamp data query; ` +
      `here, compare workflowRunId with the run id as a string, e.g. ` +
      `workflowRunId == "<run-id>"`,
  );
}

/**
 * throws what a data.query() call with these arguments throws before it reads a
 * record; an argument left out is not known yet
 */
export function assertDataQueryArguments(
  env: Environment,
  { predicate, select }: { predicate?: string; select?: string },
): void {
  const ast = predicate === undefined
    ? undefined
    : env.parse(predicate).ast as ASTNode;
  const selectAst = select ? env.parse(select).ast as ASTNode : undefined;
  for (const part of [ast, selectAst]) {
    if (part && collectLatestRunWorkflows(part).length > 0) {
      throw latestRunUnavailable();
    }
  }
  if (ast) {
    validateFieldReferences(collectRootIdentifiers(ast));
    if (collectModelReferences(ast).length > 0) throw modelUnavailable(ast);
  }
  if (selectAst) assertSelectNamesNoModel(selectAst);
  if (predicate !== undefined) {
    assertTypeChecks(env, predicate, "query predicate");
  }
  if (select) assertTypeChecks(env, select, "--select");
}

function assertSelectNamesNoModel(selectAst: ASTNode): void {
  if (!collectModelReferencesLenient(selectAst)) return;
  throw new UserError(
    `${modelFunctionAsTyped(selectAst)}() can only be used in the ` +
      `query predicate, not in --select`,
  );
}

/**
 * mirrors CatalogStore.upsertNewVersion: is_latest is the highest version per
 * group; model-method rows keep is_step_latest only at the top, step rows per
 * step_name above the top model-method version
 */
export function computeLatestFlags(rows: CatalogRow[]): void {
  const groups = new Map<string, CatalogRow[]>();
  for (const row of rows) {
    const key =
      `${row.namespace}\0${row.type_normalized}\0${row.model_id}\0${row.data_name}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(row);
  }

  for (const group of groups.values()) {
    let overallMax = -1;
    let globalMax = -1;
    for (const row of group) {
      if (row.version > overallMax) overallMax = row.version;
      if (row.step_name === "" && row.version > globalMax) {
        globalMax = row.version;
      }
    }

    const maxVersionPerStep = new Map<string, number>();
    for (const row of group) {
      if (row.step_name !== "" && row.version < globalMax) continue;
      if (row.step_name !== "") {
        const cur = maxVersionPerStep.get(row.step_name);
        if (cur === undefined || row.version > cur) {
          maxVersionPerStep.set(row.step_name, row.version);
        }
      }
    }

    for (const row of group) {
      row.is_latest = row.version === overallMax ? 1 : 0;
      if (row.step_name === "") {
        row.is_step_latest = row.version === overallMax ? 1 : 0;
      } else if (row.version < globalMax) {
        row.is_step_latest = 0;
      } else {
        const maxForStep = maxVersionPerStep.get(row.step_name);
        row.is_step_latest = row.version === maxForStep ? 1 : 0;
      }
    }
  }
}

const backfillsByCatalog = new WeakMap<
  CatalogStore,
  {
    dataRepo: UnifiedDataRepository;
    generation: number;
    promise: Promise<void>;
  }
>();

const BACKFILL_CHUNK_ROWS = 1000;

const POPULATE_ROLE = "swamp.data.catalog.populate.role";

interface BackfillWalk {
  controller: AbortController;
  /** never rejects */
  settled: Promise<void>;
}

// per catalog, not per service: a stop or a failed stale walk must reach every
// service on it, and after a failed one the next read waits, so a failure that
// persists reaches a caller
const walksByCatalog = new WeakMap<
  CatalogStore,
  { stopped: boolean; staleWalkFailed: boolean; walks: Set<BackfillWalk> }
>();

function walksOf(catalog: CatalogStore) {
  let state = walksByCatalog.get(catalog);
  if (!state) {
    state = { stopped: false, staleWalkFailed: false, walks: new Set() };
    walksByCatalog.set(catalog, state);
  }
  return state;
}

const STALE_READ_IDLE_CAP_MS = 50;

export interface EnsurePopulatedOptions {
  /**
   * a catalog that was complete before is read as it stands while a walk
   * rebuilds it; only reads that back no authorization, deletion or
   * completeness decision may pass it
   */
  allowStale?: boolean;
}

function storedVersionOf(record: DataRecord): StoredVersion {
  return {
    type: ModelType.create(record.modelType),
    modelId: record.modelId,
    dataName: record.name,
    version: record.version,
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// a turn back within the larger of this and twice the timer's floor found
// nothing else queued; a coarse platform timer must not read as load
const RESUME_IDLE_FLOOR_MS = 6;
// a walk yields at most this long in a row, so it finishes on a busy server
const DEFAULT_MATCH_YIELD_CAP_MS = 100;
// the shortest turn measured in this process: the platform timer's floor,
// which it only approaches from above, so a walk starting under load knows idle
let timerFloorMs = Infinity;

// yields until a turn comes back fast, so queued requests run before the next
// slice
async function yieldUntilDrained(capMs: number): Promise<void> {
  const started = performance.now();
  while (true) {
    const before = performance.now();
    await yieldToEventLoop();
    const back = performance.now() - before;
    timerFloorMs = Math.min(timerFloorMs, back);
    if (back <= Math.max(RESUME_IDLE_FLOOR_MS, 2 * timerFloorMs)) return;
    if (performance.now() - started >= capMs) return;
  }
}

type NamedRow = Pick<
  CatalogRow,
  "namespace" | "type_normalized" | "model_id" | "data_name"
>;

/** rows of one data name are contiguous, as collectRows produces them */
export function nameAlignedChunks<T extends NamedRow>(
  rows: readonly T[],
  size: number,
): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let previous: T | undefined;
  for (const row of rows) {
    const sameName = previous !== undefined &&
      previous.namespace === row.namespace &&
      previous.type_normalized === row.type_normalized &&
      previous.model_id === row.model_id &&
      previous.data_name === row.data_name;
    if (chunk.length >= size && !sameName) {
      chunks.push(chunk);
      chunk = [];
    }
    chunk.push(row);
    previous = row;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

export type LatestWorkflowRunResolver = (
  workflow: string,
) => Promise<string | null>;

type LatestRuns = ReadonlyMap<string, string | null>;

const NO_LATEST_RUNS: LatestRuns = new Map();

export interface ResolvedModelReference {
  modelType: string;
  modelId: string;
}

export type ModelReferenceResolver = (
  idOrName: string,
) => Promise<ResolvedModelReference>;

type ResolvedModels = ReadonlyMap<string, ResolvedModelReference>;

const NO_MODELS: ResolvedModels = new Map();

/** serve refuses a longer query predicate from a worker */
export const MAX_CAPABILITY_PREDICATE_LENGTH = 4096;

export interface DataQueryOptions {
  limit?: number;
  /** advice for a page refused on what it already holds, from a caller with a limit */
  pageRemedy?: string;
  select?: string;
  loadAttributes?: boolean;
  /**
   * only findBySpec and findByTag set this, so every step's output stays
   * visible; records of an older step's latest report isLatest: false
   */
  latestPerStep?: boolean;
  /**
   * off by default so predicates and projections see an empty path; only the
   * CEL data.* namespace opts in, never results that leave the process (serve,
   * workers)
   */
  includeContentPath?: boolean;
  /**
   * Keeps only the matched records this accepts, before any projection, so
   * a projected result never carries a record the caller may not read.
   */
  include?: (record: DataRecord) => Promise<boolean>;
  /**
   * compared as stored strings, so pass every stored form (bare and
   * @-prefixed); the CEL data.* namespace passes control-plane types so
   * expressions can never read those records
   */
  excludeModelTypes?: readonly string[];
  /**
   * passed per call so each caller decides whose workflows may be resolved;
   * without it a query that calls latestRun fails
   */
  latestRunResolver?: LatestWorkflowRunResolver;
  /**
   * passed per call so each caller decides whose models may be resolved;
   * without it a query that calls model fails
   */
  modelResolver?: ModelReferenceResolver;
  /**
   * expression-facing view: tagged sensitive fields read as Secrets and a
   * refusal propagates as QueryViewRefusal; absent on every other path, which
   * reads records as stored
   */
  view?: QueryView;
  sort?: QuerySort;
  after?: QueryCursorPosition;
  /** see EnsurePopulatedOptions.allowStale */
  allowStaleCatalog?: boolean;
}

export interface DataQueryPage {
  results: DataRecord[] | unknown[];
  last?: QueryCursorPosition;
  /** found before projection, among records include accepted; absent when none */
  specCollisions?: SpecCollision[];
}

export interface LatestRecordOptions {
  includeContentPath?: boolean;
  excludeModelTypes?: readonly string[];
}

/**
 * Most foreign bodies a service keeps. A serve process keeps one service for
 * its lifetime, so the cache must not grow with every record ever read.
 */
const FOREIGN_CONTENT_CACHE_ENTRIES = 256;

interface QueryViolation {
  record: DataRecord;
  matchesBefore: number;
  error?: ResourceTooLargeToLoadError;
}

const ROW_MATCHED = "row";
/** the catalog is no longer read: hydration reads files only */
const ROWS_READ = "rows-read";
type MatchStep = typeof ROW_MATCHED | typeof ROWS_READ;

const QUERY_CATALOG_READ = "swamp.data.query.catalog_read";
const QUERY_SNAPSHOT_WAIT_MS = "swamp.data.query.snapshot_wait_ms";

/** one query's time spent waiting for a snapshot, across all its passes */
interface SnapshotWait {
  ms: number;
}
// slices of the event loop a match holds before it yields; each yield costs
// a clamped timer turn, so shorter slices slow a broad query
const DEFAULT_MATCH_SLICE_MS = 20;

interface MatchResult {
  records: DataRecord[];
  selectParsed?: (ctx: Record<string, unknown>) => unknown;
  selectReadsContent: boolean;
  selectReadsAttributes: boolean;
  /**
   * rows whose predicate read content of a non-text type, or whose content was
   * too large to load; never matches, the caller raises the error, or
   * BinaryContentPredicateError, only for a row it may read
   */
  violations: QueryViolation[];
  hitLimit: boolean;
  positions: QueryCursorPosition[];
  constrainsName: boolean;
}

interface ProjectedContent {
  content: unknown;
  contentEncoding: ContentEncoding | null;
}

function catalogRowKey(row: NamedRow & { version: number }): string {
  return [
    row.namespace,
    row.type_normalized,
    row.model_id,
    row.data_name,
    row.version,
  ].join("\0");
}

export interface DataQueryServiceOptions {
  filterStaleRows?: boolean;
  /**
   * false for a v3 repository context: its catalog is the read model's, which
   * the context catches up and marks populated before any query
   */
  backfill?: boolean;
  /**
   * the local cache holds every file the datastore does (no lazy hydration),
   * so a rebuild may drop a row whose metadata is gone; without it only rows
   * above a walked name's latest marker are dropped
   */
  localCacheComplete?: boolean;
  /** tests pass 0 to yield after every row */
  matchSliceMs?: number;
  /** tests raise it so coarse timers cannot cut a drain short */
  matchYieldCapMs?: number;
}

function nameKeyOf(row: NamedRow): string {
  return [row.namespace, row.type_normalized, row.model_id, row.data_name]
    .join("\0");
}

export function createQueryEnvironment(): Environment {
  return new Environment({
    unlistedVariablesAreDyn: true,
    homogeneousAggregateLiterals: false,
  });
}

export interface RecordedDataOwner {
  readonly modelType: string;
  readonly modelId: string;
  readonly modelName: string;
}

function recordIdentity(record: DataRecord): RecordContentIdentity {
  return {
    modelName: record.modelName,
    dataName: record.name,
    version: record.version,
  };
}

function loadedItemOf(record: DataRecord): LoadedItemRef {
  return {
    modelType: record.modelType,
    modelName: record.modelName,
    dataName: record.name,
    version: record.version,
  };
}

export class DataQueryService {
  private readonly queryEnv: Environment;
  private readonly foreignContentCache = new Map<string, Uint8Array>();
  private readonly filterStaleRows: boolean;
  private readonly backfill: boolean;
  private readonly localCacheComplete: boolean;
  private staleIdleUntil = 0;
  private readonly matchSliceMs: number;
  private readonly matchYieldCapMs: number;

  constructor(
    private readonly catalogStore: CatalogStore,
    private readonly dataRepo: UnifiedDataRepository,
    options?: DataQueryServiceOptions,
  ) {
    this.filterStaleRows = options?.filterStaleRows ?? false;
    this.backfill = options?.backfill ?? true;
    this.localCacheComplete = options?.localCacheComplete ?? false;
    this.matchSliceMs = options?.matchSliceMs ?? DEFAULT_MATCH_SLICE_MS;
    this.matchYieldCapMs = options?.matchYieldCapMs ??
      DEFAULT_MATCH_YIELD_CAP_MS;
    this.queryEnv = createQueryEnvironment();
  }

  /**
   * the owners the catalog records for a behavior name or id in this
   * repository's namespace, for data whose definition is gone
   */
  async findRecordedOwners(
    idOrName: string,
    dataName?: string,
  ): Promise<RecordedDataOwner[]> {
    await this.ensurePopulated();
    return this.catalogStore.recordedOwners(
      idOrName,
      this.dataRepo.namespace,
      dataName,
    ).map((row) => ({
      modelType: row.type_normalized,
      modelId: row.model_id,
      modelName: row.model_name,
    }));
  }

  /** backfills an unpopulated catalog first; reads only this repository's namespace */
  async findRunArtifactOwners(
    modelName: string,
    dataName: string,
  ): Promise<Array<{ modelType: string; modelId: string }>> {
    await this.ensurePopulated();
    return this.catalogStore.ownersByModelName(
      modelName,
      dataName,
      this.dataRepo.namespace,
    ).map((row) => ({ modelType: row.type_normalized, modelId: row.model_id }));
  }

  /**
   * recorded owners a query would still return data for: where stale rows are
   * filtered, an owner whose files a clone sharing the datastore deleted is
   * no owner; content the datastore may still owe keeps its owner
   */
  async findRecordedOwnersWithData(
    idOrName: string,
  ): Promise<RecordedDataOwner[]> {
    const owners = await this.findRecordedOwners(idOrName);
    if (!this.filterStaleRows || this.dataRepo.contentMayBeOwed?.() === true) {
      return owners;
    }
    return owners.filter((owner) => {
      const type = ModelType.create(owner.modelType);
      return this.catalogStore.latestOwnerVersions(
        owner.modelType,
        owner.modelId,
        this.dataRepo.namespace,
      ).some((row) => {
        try {
          Deno.statSync(
            this.dataRepo.getContentPath(
              type,
              owner.modelId,
              row.data_name,
              row.version,
            ),
          );
          return true;
        } catch {
          return false;
        }
      });
    });
  }

  async findRecordedNames(
    modelType: string,
    modelId: string,
  ): Promise<string[]> {
    await this.ensurePopulated();
    return this.catalogStore.recordedNames(
      modelType,
      modelId,
      this.dataRepo.namespace,
    );
  }

  async getLatestRecord(
    modelName: string,
    dataName: string,
    namespace?: string,
    options?: LatestRecordOptions,
  ): Promise<DataRecord | null> {
    const includePath = options?.includeContentPath ?? false;
    const populated = this.catalogStore.isPopulated();
    // Every lookup below goes through this one query, so excluded types are
    // dropped in SQL on every path and never shadow another type's row.
    const latestRow = () =>
      this.catalogStore.findLatestRow(
        modelName,
        dataName,
        namespace,
        options?.excludeModelTypes,
      );

    const inFlight = populated ? undefined : this.backfillInFlight(false);
    if (inFlight) {
      await inFlight;
      return await this.buildRecordFromRow(latestRow(), includePath);
    }

    const row = latestRow();
    if (row) {
      if (populated) {
        if (dataName === row.spec_name) {
          this.checkSpecNameAmbiguity(
            row.spec_name,
            modelName,
            namespace,
            options?.excludeModelTypes,
          );
        }
        return await this.buildRecordFromRow(row, includePath);
      }
      // catalog not populated, so the row may predate a pull or another
      // repository's write; prefer the version the on-disk latest marker names
      const current = this.refreshFromLatestMarker(row);
      if (current) return await this.buildRecordFromRow(current, includePath);
      // guards against stale rows left behind after invalidate()
      if (await this.rowHasContent(row)) {
        return await this.buildRecordFromRow(row, includePath);
      }
    }

    if (populated) return null;

    await this.scopedBackfill(modelName, dataName);
    const freshRow = latestRow();
    if (!freshRow) return null;
    if (!(await this.rowHasContent(freshRow))) return null;
    return await this.buildRecordFromRow(freshRow, includePath);
  }

  /**
   * returns null when the row is current, the data is gone, the marker names a
   * rename marker, or the row is another namespace's; a deletion marker is
   * served like any other version
   */
  private refreshFromLatestMarker(row: CatalogRow): CatalogRow | null {
    if (row.namespace !== this.dataRepo.namespace) return null;
    const type = ModelType.create(row.type_normalized);
    const latest = this.dataRepo.getLatestVersionSync(
      type,
      row.model_id,
      row.data_name,
    );
    if (latest === null || latest === row.version) return null;
    const data = this.dataRepo.findByNameSync(
      type,
      row.model_id,
      row.data_name,
      latest,
    );
    if (!data || data.isRenamed) return null;
    // rows above the marker gone from disk would outrank its version in
    // upsertNewVersion; a higher promoted version still on disk means the
    // marker lags, so the row stands. Unpromoted deferred writes do not count
    const higherParams = [
      row.namespace,
      row.type_normalized,
      row.model_id,
      row.data_name,
      latest,
    ];
    // +namespace keeps SQLite off idx_namespace, which walks the whole namespace
    const higherWhere =
      "+namespace = ? AND type_normalized = ? AND model_id = ? AND data_name = ? AND version > ?";
    // A pending row (an in-flight deferred write) may have no metadata on
    // disk yet; it is not stale.
    const gone = [
      ...this.catalogStore.iterateFiltered(
        `${higherWhere} AND is_pending = 0`,
        higherParams,
      ),
    ]
      .filter((stale) =>
        !this.dataRepo.findByNameSync(
          type,
          row.model_id,
          row.data_name,
          stale.version,
        )
      )
      .map((stale) => stale.version);
    this.catalogStore.bulkRemoveVersions(
      row.namespace,
      row.type_normalized,
      row.model_id,
      row.data_name,
      gone,
      computeLatestFlags,
    );
    // read the flags after the removal: it recomputes them, which can flag a
    // higher row that is still on disk
    const higherOnDisk = [
      ...this.catalogStore.iterateFiltered(
        `${higherWhere} AND (is_latest = 1 OR is_step_latest = 1)`,
        higherParams,
      ),
    ].length > 0;
    if (higherOnDisk) return null;
    const current = this.toCatalogRow(data, type, row.model_id, true);
    this.catalogStore.upsertNewVersion(current);
    return current;
  }

  /**
   * uses the async read so a lazy-hydration datastore, which syncs metadata
   * only, fetches the raw file instead of the row being mistaken for stale
   */
  private async rowHasContent(row: CatalogRow): Promise<boolean> {
    const content = await this.dataRepo.getStoredContent(
      ModelType.create(row.type_normalized),
      row.model_id,
      row.data_name,
      row.version,
    );
    return content !== null;
  }

  /**
   * rows with the same id under another type are left by a retyped model (data
   * prune reclaims them as orphaned), so they are not peers
   */
  checkSpecNameAmbiguity(
    specName: string,
    modelName: string,
    namespace?: string,
    excludeModelTypes: readonly string[] = [],
    resolved?: { modelType: ModelType; modelId: string },
  ): void {
    if (!specName) return;
    if (!this.catalogStore.isPopulated()) {
      this.backfillSync();
    }
    const names = this.clashingDataNames(
      specName,
      modelName,
      namespace,
      excludeModelTypes,
      resolved,
    );
    if (names) {
      throw new UserError(
        `Ambiguous data.latest() match: "${specName}" is both a data name ` +
          `of "${modelName}" and the spec of ${names.length} data items ` +
          `(${names.join(", ")}). ` +
          specNameClashRemedy(modelName, specName, namespace),
      );
    }
  }

  /**
   * the data names that make data.latest(modelName, specName) ambiguous, or
   * null; never backfills, so a write can ask without rebuilding the catalog
   */
  specNameClash(
    specName: string,
    modelName: string,
    namespace?: string,
    excludeModelTypes: readonly string[] = [],
    resolved?: { modelType: ModelType; modelId: string },
  ): string[] | null {
    if (!specName) return null;
    // write-through keeps a never-backfilled catalog current for new writes,
    // but its older rows may be stale, so those are confirmed on disk
    return this.clashingDataNames(
      specName,
      modelName,
      namespace,
      excludeModelTypes,
      resolved,
      !this.catalogStore.isPopulated(),
    );
  }

  private clashingDataNames(
    specName: string,
    modelName: string,
    namespace: string | undefined,
    excludeModelTypes: readonly string[],
    resolved: { modelType: ModelType; modelId: string } | undefined,
    confirmOnDisk = false,
  ): string[] | null {
    // Excluded rows are neither peers nor named in the error.
    let peers = this.catalogStore.findLatestRowsBySpecName(
      modelName,
      specName,
      namespace,
    ).filter((r) =>
      !excludeModelTypes.includes(r.type_normalized) &&
      (!resolved || r.model_id !== resolved.modelId ||
        r.type_normalized === resolved.modelType.normalized)
    );
    // only a lookup by the spec's own name can mean the spec, so without a
    // peer of that name every name is unambiguous
    const clashes = () =>
      peers.length >= 2 && peers.some((r) => r.data_name === specName);
    if (!clashes()) return null;
    if (confirmOnDisk) {
      peers = peers.filter((r) =>
        this.dataRepo.findByNameSync(
          ModelType.create(r.type_normalized),
          r.model_id,
          r.data_name,
        ) !== null
      );
      if (!clashes()) return null;
    }
    return peers.map((r) => r.data_name).sort();
  }

  latestDataNamesForSpec(
    modelName: string,
    specName: string,
    namespace?: string,
    excludeModelTypes: readonly string[] = [],
  ): string[] {
    if (!specName) return [];
    if (!this.catalogStore.isPopulated()) {
      this.backfillSync();
    }
    return this.catalogStore
      .findLatestRowsBySpecName(modelName, specName, namespace)
      .filter((r) => !excludeModelTypes.includes(r.type_normalized))
      .sort((a, b) =>
        a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0
      )
      .map((r) => r.data_name);
  }

  /**
   * makes content local and current first: fromRow reads synchronously, so an
   * absent or stale body would read as empty or old attributes. Other
   * namespaces get attributes from the remote
   */
  private async buildRecordFromRow(
    row: CatalogRow | null,
    includeContentPath: boolean,
  ): Promise<DataRecord | null> {
    if (!row) return null;
    // As the full context's data.latest() does, a failed download never
    // fails a lookup that would otherwise succeed.
    try {
      await this.ensureRowContent(row);
    } catch (error) {
      // a record the v3 datastore could not materialise fails the lookup with
      // its code instead of reading as empty
      if (isUnreadableContentError(error)) throw error;
      logger
        .debug`Could not hydrate ${row.model_name}/${row.data_name}@v${row.version}: ${
        String(error)
      }`;
    }
    const record = fromRow(row, this.dataRepo, true, true, includeContentPath);
    await this.hydrateForeignRecord(record);
    return record;
  }

  /**
   * a missing body or failed fetch leaves attributes empty and is retried on
   * the next read, so one transient failure never empties a record for the
   * process life; an unmaterialisable record fails the read
   */
  private async hydrateForeignRecord(record: DataRecord): Promise<void> {
    if (
      record.contentType !== "application/json" ||
      Object.keys(record.attributes).length > 0
    ) return;
    const bytes = await this.guardedForeignContent(record, 0, undefined);
    if (!bytes) return;
    const text = decodeRecordContent(bytes, recordIdentity(record));
    try {
      record.attributes = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Invalid JSON — leave attributes empty
    }
  }

  /**
   * refused on its recorded size before the fetch, so an oversized body is
   * never downloaded; a JSON body is then priced on its parsed structure
   */
  private async guardedForeignContent(
    record: DataRecord,
    heldBytes: number,
    remedy: string | undefined,
  ): Promise<Uint8Array | null> {
    if (
      !this.dataRepo.fetchForeignContent ||
      !isForeignNamespace(record.namespace, this.dataRepo)
    ) return null;
    const guard = resourceLoadGuardOf(this.dataRepo);
    const item = loadedItemOf(record);
    const isJson = record.contentType === "application/json";
    // JSON past the text-length limit keeps the decode's own error code, as
    // fromRow's does, so it is fetched and refused there
    const sizeRefusal = guard.refusalFor(
      item,
      logicalSizeOf(record) ?? 0,
      heldBytes,
      remedy,
    );
    if (sizeRefusal && (sizeRefusal.reason === "memory" || !isJson)) {
      throw sizeRefusal;
    }
    const bytes = await this.foreignContent(record);
    if (bytes && isJson) {
      const refusal = guard.parseRefusalFor(
        item,
        bytes,
        heldBytes,
        remedy,
      );
      if (refusal?.reason === "memory") throw refusal;
    }
    return bytes;
  }

  /**
   * a body is fetched once per service; a fetch that finds the record
   * unreadable is rethrown rather than read as absent
   */
  private async foreignContent(
    record: DataRecord,
  ): Promise<Uint8Array | null> {
    const fetcher = this.dataRepo.fetchForeignContent;
    if (!fetcher || !isForeignNamespace(record.namespace, this.dataRepo)) {
      return null;
    }
    // the row is another namespace's to write, so no field may step out of that
    // namespace's data tree; the solo namespace is the empty segment, reached
    // only by a fetcher that reads it
    if (
      (record.namespace !== "" && !isSafePathSegment(record.namespace)) ||
      !record.modelType.split("/").every(isSafePathSegment) ||
      !isSafePathSegment(record.modelId) ||
      !isSafePathSegment(record.name) ||
      !Number.isSafeInteger(record.version) || record.version < 0
    ) {
      logger
        .debug`Not fetching ${record.namespace}:${record.modelName}/${record.name}@v${record.version}: its catalog row does not name a path inside that namespace`;
      return null;
    }
    const relPath =
      `data/${record.modelType}/${record.modelId}/${record.name}/${record.version}/raw`;
    const cacheKey = `${record.namespace}:${relPath}`;
    const cached = this.foreignContentCache.get(cacheKey);
    if (cached) return cached;
    let bytes: Uint8Array | null;
    try {
      bytes = await fetcher(record.namespace, relPath);
    } catch (error) {
      // a record the datastore could not materialise fails the read with its
      // code instead of reading as empty
      if (isUnreadableContentError(error)) throw error;
      logger
        .debug`Could not fetch ${record.namespace}:${record.modelName}/${record.name}@v${record.version}: ${
        String(error)
      }`;
      return null;
    }
    if (!bytes) return null;
    if (this.foreignContentCache.size >= FOREIGN_CONTENT_CACHE_ENTRIES) {
      // Maps iterate in insertion order, so this drops the oldest body.
      for (const oldest of this.foreignContentCache.keys()) {
        this.foreignContentCache.delete(oldest);
        break;
      }
    }
    this.foreignContentCache.set(cacheKey, bytes);
    return bytes;
  }

  private async ensureRowContent(
    row: CatalogRow,
  ): Promise<ContentAvailability | undefined> {
    return await this.ensureContentOf({
      namespace: row.namespace,
      modelType: row.type_normalized,
      modelId: row.model_id,
      name: row.data_name,
      version: row.version,
      size: row.size,
      tags: row.tags,
    });
  }

  /**
   * a referenced log's result is made local with it, as the synchronous
   * readers resolve the log from the result
   */
  private async ensureContentOf(item: {
    namespace: string;
    modelType: string;
    modelId: string;
    name: string;
    version: number;
    size: number;
    tags?: string | Record<string, string>;
  }): Promise<ContentAvailability | undefined> {
    if (
      item.namespace !== this.dataRepo.namespace ||
      typeof this.dataRepo.ensureContentLocal !== "function"
    ) return undefined;
    const type = ModelType.create(item.modelType);
    const availability = await this.dataRepo.ensureContentLocal(
      type,
      item.modelId,
      item.name,
      item.version,
      item.size,
    );
    const tags = typeof item.tags === "string"
      ? parseRowTags(item.tags)
      : item.tags;
    if (availability !== "missing" && tags && isContentRef(tags)) {
      await ensureReferencedResultLocal(this.dataRepo, type, item.modelId, {
        name: item.name,
        version: item.version,
        tags,
      });
    }
    return availability;
  }

  private async scopedBackfill(
    modelName: string,
    dataName: string,
  ): Promise<void> {
    const items = await this.dataRepo.findByTaggedName(modelName, dataName);

    for (const { data: latest, modelType, modelId } of items) {
      // A deletion marker is the name's latest row, as in a full backfill.
      if (latest.isRenamed) continue;
      this.catalogStore.upsertNewVersion(
        this.toCatalogRow(latest, modelType, modelId, true),
      );
    }
  }

  /** true when the read is answered stale */
  async ensurePopulated(options?: EnsurePopulatedOptions): Promise<boolean> {
    if (this.catalogStore.isPopulated() || !this.backfill) return false;
    const stale = options?.allowStale === true &&
      !walksOf(this.catalogStore).staleWalkFailed &&
      this.catalogStore.wasPopulated();
    await withSpan(
      "swamp.data.catalog.populate",
      { "swamp.data.catalog.generation": this.catalogStore.generation() },
      async (span) => {
        if (stale) {
          span.setAttribute(POPULATE_ROLE, "stale");
          // a walk in flight, even an overtaken one, refreshes these rows, so
          // never a second; once stopped, a walk would outlive the catalog
          if (
            !walksOf(this.catalogStore).stopped && !this.backfillInFlight(true)
          ) {
            this.startBackfill(true);
          }
          return;
        }
        const inFlight = this.backfillInFlight(false);
        span.setAttribute(POPULATE_ROLE, inFlight ? "joined" : "ran");
        await (inFlight ?? this.startBackfill(false));
      },
    );
    return stale;
  }

  /** covers every service's walks on this catalog, not only this one's */
  async backfillsSettled(): Promise<void> {
    const { walks } = walksOf(this.catalogStore);
    await Promise.all([...walks].map((walk) => walk.settled));
  }

  /**
   * aborts every service's walks on this catalog and refuses new ones; resolves
   * once each settled or waitMs passed, as an aborted walk writes nothing past
   * its next yield
   */
  async stopBackfills(options?: { waitMs?: number }): Promise<void> {
    const state = walksOf(this.catalogStore);
    state.stopped = true;
    for (const walk of state.walks) walk.controller.abort();
    const settled = this.backfillsSettled();
    if (options?.waitMs === undefined) return await settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.waitMs);
    });
    try {
      await Promise.race([settled, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  // shared by every service on this catalog that reads the same data, so the
  // queries that find it unpopulated walk the disk once between them; one an
  // invalidation overtook cannot populate, so only a stale reader joins it
  private backfillInFlight(
    anyGeneration: boolean,
  ): Promise<void> | undefined {
    if (!this.backfill) return undefined;
    const entry = backfillsByCatalog.get(this.catalogStore);
    if (entry?.dataRepo !== this.dataRepo) return undefined;
    return anyGeneration || entry.generation === this.catalogStore.generation()
      ? entry.promise
      : undefined;
  }

  private startBackfill(stale: boolean): Promise<void> {
    const state = walksOf(this.catalogStore);
    if (state.stopped) {
      // the catalog is about to close, so a read that waits fails instead
      return Promise.reject(
        new DOMException("The data catalog is closing", "AbortError"),
      );
    }
    const generation = this.catalogStore.generation();
    const controller = new AbortController();
    const entry = {
      dataRepo: this.dataRepo,
      generation,
      promise: Promise.resolve(),
    };
    const walk = () => this.backfillAsync(generation, controller.signal);
    // a stale reader replies before the walk ends, so the walk roots its own
    // trace; the flag is set before the entry goes, so a read after a failure
    // either joins it and gets its error or sees the flag and waits
    entry.promise = (stale ? runDetached(walk) : walk()).then(
      () => {
        state.staleWalkFailed = false;
      },
      (error) => {
        if (stale && !controller.signal.aborted) state.staleWalkFailed = true;
        throw error;
      },
    ).finally(() => {
      if (backfillsByCatalog.get(this.catalogStore) === entry) {
        backfillsByCatalog.delete(this.catalogStore);
      }
    });
    backfillsByCatalog.set(this.catalogStore, entry);
    const tracked: BackfillWalk = {
      controller,
      settled: entry.promise.then(
        () => {},
        (error) => {
          // a waiting caller receives the error itself
          if (!stale || controller.signal.aborted) return;
          logger
            .warn`Rebuilding the data catalog failed; queries answer from the previous catalog and the next one waits for a retry: ${error}`;
        },
      ).finally(() => state.walks.delete(tracked)),
    };
    state.walks.add(tracked);
    return entry.promise;
  }

  specNameFallback(predicate: string): SpecNameFallback | null {
    try {
      return buildSpecNameFallback(
        this.queryEnv.parse(predicate).ast as ASTNode,
      );
    } catch {
      return null;
    }
  }

  /**
   * attributes are returned as stored: vault references in sensitive fields are
   * never resolved here; callers needing the secret resolve it and record it in
   * RunSensitiveValues
   */
  async query(
    predicate: string,
    options?: DataQueryOptions,
  ): Promise<DataRecord[] | unknown[]> {
    return (await this.runQuery(predicate, options)).results;
  }

  queryPage(
    predicate: string,
    options?: DataQueryOptions,
  ): Promise<DataQueryPage> {
    return this.runQuery(predicate, options);
  }

  // a stale read beside a rebuild first yields the event loop for at least a
  // turn, and as long as the last one ran up to a cap, so back-to-back reads
  // cannot starve the walk's I/O
  private async paced<T>(run: () => Promise<T>): Promise<T> {
    if (this.backfillInFlight(true)) {
      const idleMs = Math.max(0, this.staleIdleUntil - performance.now());
      await new Promise((resolve) => setTimeout(resolve, idleMs));
    }
    const started = performance.now();
    try {
      return await run();
    } finally {
      const ended = performance.now();
      this.staleIdleUntil = Math.max(
        this.staleIdleUntil,
        ended + Math.min(ended - started, STALE_READ_IDLE_CAP_MS),
      );
    }
  }

  private async runQuery(
    predicate: string,
    options?: DataQueryOptions,
  ): Promise<DataQueryPage> {
    // Resolved before the catalog is touched, so a query that cannot
    // resolve its runs fails without a backfill.
    const latestRuns = await this.resolveLatestRuns(predicate, options);
    const models = await this.resolveModels(predicate, options);
    const stale = await this.ensurePopulated({
      allowStale: options?.allowStaleCatalog,
    });
    const match = () => this.matchPage(predicate, options, latestRuns, models);
    return stale ? await this.paced(match) : await match();
  }

  private async matchPage(
    predicate: string,
    options: DataQueryOptions | undefined,
    latestRuns: LatestRuns,
    models: ResolvedModels,
  ): Promise<DataQueryPage> {
    let results: DataRecord[] | unknown[];
    let last: QueryCursorPosition | undefined;
    let specCollisions: SpecCollision[] = [];
    // limit applies to returned records so hidden or stale rows never shorten a
    // page: match in growing batches until met, never the whole catalog;
    // without include the first batch is the limit
    const include = options?.include;
    const limit = options?.limit ?? Infinity;
    let batch = Number.isFinite(limit)
      ? (include ? limit * 4 : limit)
      : undefined;
    // Shared across batches, so a row is downloaded at most once.
    const tried = new Set<string>();
    const snapshotWait: SnapshotWait = { ms: 0 };
    while (true) {
      const matched = await this.matchWithHydration(
        predicate,
        {
          ...options,
          limit: batch,
        },
        latestRuns,
        tried,
        models,
        snapshotWait,
      );
      // walk violations and matches in evaluation order and stop where the page
      // fills; a violation the caller may not read is dropped so the error
      // never names an item outside their reach
      const accepted: DataRecord[] = [];
      let lastAccepted: QueryCursorPosition | undefined;
      let nextViolation = 0;
      for (
        let i = 0;
        i <= matched.records.length && accepted.length < limit;
        i++
      ) {
        for (
          ;
          nextViolation < matched.violations.length &&
          matched.violations[nextViolation].matchesBefore <= i;
          nextViolation++
        ) {
          const { record, error } = matched.violations[nextViolation];
          if (!include || await include(record)) {
            throw error ?? new BinaryContentPredicateError(record);
          }
        }
        const record = matched.records[i];
        if (record && (!include || await include(record))) {
          accepted.push(record);
          lastAccepted = matched.positions[i];
        }
      }
      // stale rows dropped during hydration can shorten a batch, so only
      // stopping short of the batch limit means matches ran out; a wider batch
      // re-matches from the start and tried prevents re-downloads
      if (
        accepted.length >= limit || batch === undefined || !matched.hitLimit
      ) {
        // before projection so a select that reads attributes sees them, after
        // include so a record the caller may not read is never fetched
        if (!matched.selectParsed || matched.selectReadsAttributes) {
          for (const record of accepted) {
            await this.hydrateForeignRecord(record);
          }
        }
        if (matched.constrainsName) {
          specCollisions = findSpecCollisions(accepted);
        }
        results = this.project(
          accepted,
          matched.selectParsed,
          await this.projectedContents(
            accepted,
            matched.selectReadsContent,
            options?.pageRemedy,
          ),
          options,
        );
        last = lastAccepted;
        break;
      }
      batch *= 4;
    }

    setActiveSpanAttributes({
      [QUERY_SNAPSHOT_WAIT_MS]: Math.round(snapshotWait.ms),
    });
    return {
      results,
      ...(last && { last }),
      ...(specCollisions.length > 0 && { specCollisions }),
    };
  }

  querySync(
    predicate: string,
    options?: DataQueryOptions,
  ): DataRecord[] | unknown[] {
    if (!this.catalogStore.isPopulated()) {
      this.backfillSync();
    }
    return this.executeQuery(predicate, options);
  }

  private executeQuery(
    predicate: string,
    options?: DataQueryOptions,
  ): DataRecord[] | unknown[] {
    const matched = this.executeMatch(
      predicate,
      options,
      undefined,
      undefined,
      undefined,
      true,
    );
    if (matched.violations.length > 0) {
      const [{ record, error }] = matched.violations;
      throw error ?? new BinaryContentPredicateError(record);
    }
    return this.project(
      matched.records,
      matched.selectParsed,
      matched.selectReadsContent
        ? this.projectedContentsSync(matched.records, options?.pageRemedy)
        : undefined,
      options,
    );
  }

  private async resolveLatestRuns(
    predicate: string,
    options?: DataQueryOptions,
  ): Promise<LatestRuns> {
    const workflows = this.latestRunWorkflows(
      this.queryEnv.parse(predicate).ast as ASTNode,
      options?.select,
    );
    if (workflows.length === 0) return NO_LATEST_RUNS;
    const resolver = options?.latestRunResolver;
    if (!resolver) throw latestRunUnavailable();
    const latestRuns = new Map<string, string | null>();
    for (const workflow of workflows) {
      latestRuns.set(workflow, await resolver(workflow));
    }
    return latestRuns;
  }

  private latestRunWorkflows(predicateAst: ASTNode, select?: string): string[] {
    const workflows = new Set(collectLatestRunWorkflows(predicateAst));
    if (select) {
      const selectAst = this.queryEnv.parse(select).ast as ASTNode;
      for (const workflow of collectLatestRunWorkflows(selectAst)) {
        workflows.add(workflow);
      }
    }
    return [...workflows];
  }

  /**
   * a clone, so the shared environment and concurrent queries never see another
   * query's runs
   */
  private latestRunEnv(
    workflows: string[],
    latestRuns: LatestRuns,
    base: Environment = this.queryEnv,
  ): Environment {
    // Every call must have been resolved: an unregistered call would fail
    // on each row, and per-row failures are skipped, not reported.
    if (workflows.some((workflow) => !latestRuns.has(workflow))) {
      throw latestRunUnavailable();
    }
    return base.clone().registerFunction(
      `${LATEST_RUN_FUNCTION}(string): dyn`,
      (workflow: string) => latestRuns.get(workflow) ?? null,
    );
  }

  /**
   * field references are validated first, so an invalid predicate never costs a
   * definition lookup
   */
  private async resolveModels(
    predicate: string,
    options?: DataQueryOptions,
  ): Promise<ResolvedModels> {
    const ast = this.queryEnv.parse(predicate).ast as ASTNode;
    validateFieldReferences(collectRootIdentifiers(ast));
    const references = collectModelReferences(ast);
    if (references.length === 0) return NO_MODELS;
    const resolver = options?.modelResolver;
    if (!resolver) throw modelUnavailable(ast);
    const models = new Map<string, ResolvedModelReference>();
    for (const reference of references) {
      models.set(reference, await resolver(reference));
    }
    return models;
  }

  /**
   * the catalog only nominates models; each hop is decided by the rename marker
   * on disk as data get reads it, so a forward that a later write or delete
   * ended is never followed. Loops resolve to nothing
   */
  private resolveRenameForwards(
    dataName: string,
    onlyModel?: ResolvedModelReference,
  ): Map<string, string> {
    const targets = new Map<string, string>();
    const ownNamespace = this.dataRepo.namespace;
    for (const forward of this.catalogStore.findRenamesFrom(dataName)) {
      const { namespace, type_normalized: type, model_id: modelId } = forward;
      // A top-level model() already limits the rows to one model.
      if (
        onlyModel &&
        (type !== onlyModel.modelType || modelId !== onlyModel.modelId)
      ) continue;
      // Forwards are recorded only for this repository's namespace, whose
      // markers are on local disk.
      if (namespace !== ownNamespace) continue;
      let target: string | null;
      try {
        target = this.followRenameMarkers(
          ModelType.create(type),
          modelId,
          dataName,
        );
      } catch (error) {
        // An unreadable marker skips this one model rather than failing a
        // query that matches other models' data.
        logger
          .debug`Not following rename forwards from ${dataName} under ${type}/${modelId}: ${error}`;
        continue;
      }
      if (target !== null) {
        targets.set(renameKey(namespace, type, modelId), target);
      }
    }
    return targets;
  }

  private followRenameMarkers(
    modelType: ModelType,
    modelId: string,
    dataName: string,
  ): string | null {
    const renamedTo = (name: string): string | null => {
      const latest = this.dataRepo.getLatestVersionSync(
        modelType,
        modelId,
        name,
      );
      if (latest === null) return null;
      const data = this.dataRepo.findByNameSync(
        modelType,
        modelId,
        name,
        latest,
      );
      return data?.isRenamed && data.renamedTo ? data.renamedTo : null;
    };
    const seen = new Set([dataName]);
    let target = renamedTo(dataName);
    for (let hop = 1; target !== null; hop++) {
      if (seen.has(target) || hop > MAX_RENAME_HOPS) return null;
      seen.add(target);
      const next = renamedTo(target);
      if (next === null) break;
      target = next;
    }
    return target;
  }

  /**
   * sync matching cannot download, so lazy rows would return empty attributes;
   * download missing bodies of rows include accepts, rematch, and double the
   * limit only when a pass reaches untried rows
   */
  private async matchWithHydration(
    predicate: string,
    options: DataQueryOptions | undefined,
    latestRuns: LatestRuns,
    tried = new Set<string>(),
    models: ResolvedModels = NO_MODELS,
    snapshotWait: SnapshotWait = { ms: 0 },
  ): Promise<MatchResult> {
    let collectLimit = options?.limit;
    let downloadedBefore = false;
    while (true) {
      const missing = new Map<string, CatalogRow>();
      const matched = await this.executeMatchAsync(
        predicate,
        { ...options, limit: collectLimit },
        missing,
        latestRuns,
        models,
        snapshotWait,
      );
      let hydrated = false;
      for (const [key, row] of missing) {
        if (tried.has(key)) continue;
        tried.add(key);
        if (
          options?.include &&
          !(await options.include(this.rowToRecord(row, false, false, false)))
        ) continue;
        // the row's own size catches a local body a metadata-only pull left
        // shorter than the row
        if ((await this.ensureRowContent(row)) === "missing") continue;
        if (await this.rowHasContent(row)) hydrated = true;
      }
      if (!hydrated) {
        return collectLimit === options?.limit
          ? matched
          : await this.executeMatchAsync(
            predicate,
            options,
            undefined,
            latestRuns,
            models,
            snapshotWait,
          );
      }
      // This pass reached rows a previous download had not: the rows that
      // download synced stopped matching, so widen the window.
      if (downloadedBefore && collectLimit !== undefined) {
        collectLimit = Math.max(collectLimit, 1) * 2;
      }
      downloadedBefore = true;
    }
  }

  private executeMatch(
    predicate: string,
    options?: DataQueryOptions,
    missingContent?: Map<string, CatalogRow>,
    latestRuns: LatestRuns = NO_LATEST_RUNS,
    models: ResolvedModels = NO_MODELS,
    synchronous = false,
  ): MatchResult {
    const steps = this.matchSteps(
      predicate,
      options,
      missingContent,
      latestRuns,
      models,
      synchronous,
      this.catalogStore,
    );
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  // the walk yields only on a snapshot: a yielding read of the live catalog
  // could see a replaced row twice or two latest versions of one name
  private async executeMatchAsync(
    predicate: string,
    options: DataQueryOptions | undefined,
    missingContent: Map<string, CatalogRow> | undefined,
    latestRuns: LatestRuns,
    models: ResolvedModels,
    snapshotWait: SnapshotWait,
  ): Promise<MatchResult> {
    const waitStarted = performance.now();
    using snapshot = await this.catalogStore.acquireReadSnapshot();
    snapshotWait.ms += performance.now() - waitStarted;
    setActiveSpanAttributes({
      [QUERY_CATALOG_READ]: snapshot ? "snapshot" : "live",
    });
    const steps = this.matchSteps(
      predicate,
      options,
      missingContent,
      latestRuns,
      models,
      false,
      snapshot ?? this.catalogStore,
    );
    let sliceStart = performance.now();
    let step = steps.next();
    while (!step.done) {
      if (step.value === ROWS_READ) snapshot?.[Symbol.dispose]();
      if (snapshot && performance.now() - sliceStart >= this.matchSliceMs) {
        await yieldUntilDrained(this.matchYieldCapMs);
        sliceStart = performance.now();
      }
      step = steps.next();
    }
    return step.value;
  }

  /** yields between rows and hydrated matches, so a driver may pause there */
  private *matchSteps(
    predicate: string,
    options: DataQueryOptions | undefined,
    missingContent: Map<string, CatalogRow> | undefined,
    latestRuns: LatestRuns,
    models: ResolvedModels,
    synchronous: boolean,
    source: CatalogRowSource,
  ): Generator<MatchStep, MatchResult> {
    if (options?.after && !options.sort) {
      throw new UserError("A query cursor needs the sort it was made with");
    }
    // No default limit — an unspecified limit returns every matching row.
    // Callers that need a cap pass one explicitly.
    const limit = options?.limit ?? Infinity;
    const includePath = options?.includeContentPath ?? false;
    const ownNamespace = this.dataRepo.namespace;
    const reportMissing = (row: CatalogRow) =>
      missingContent && row.namespace === ownNamespace
        ? () => missingContent.set(catalogRowKey(row), row)
        : undefined;

    // an expression-facing query evaluates in its view's environment, where a
    // tagged field is a Secret with its refusals; every parse uses that base,
    // including the first, which decides whether history opens
    const view = options?.view;
    const base = view ? view.environment(this.queryEnv) : this.queryEnv;

    // Parse and validate the caller's predicate first. Parsing on the raw
    // input means parse errors point at what the caller actually wrote.
    let userParsed = base.parse(predicate);
    const userAst = userParsed.ast as ASTNode;
    const rootIds = collectRootIdentifiers(userAst);
    validateFieldReferences(rootIds);

    let env = base;
    const latestRunWorkflows = this.latestRunWorkflows(
      userAst,
      options?.select,
    );
    if (latestRunWorkflows.length > 0) {
      env = this.latestRunEnv(latestRunWorkflows, latestRuns, base);
      userParsed = env.parse(predicate);
    }

    // model() matches the row being evaluated against its resolved definition;
    // the row is local to this call, so concurrent queries never see each
    // other's
    let currentRow: CatalogRow | null = null;
    const modelReferences = collectModelReferences(userAst);
    if (options?.select) {
      assertSelectNamesNoModel(base.parse(options.select).ast as ASTNode);
    }
    if (modelReferences.length > 0) {
      // Every call must have been resolved: an unregistered call would fail
      // on each row, and per-row failures are skipped, not reported.
      if (modelReferences.some((reference) => !models.has(reference))) {
        throw modelUnavailable(userAst);
      }
      const matchesModel = (reference: string) => {
        const target = models.get(reference);
        return !!currentRow && !!target &&
          currentRow.type_normalized === target.modelType &&
          currentRow.model_id === target.modelId;
      };
      // model() and behavior() are one function under two names
      env = env === base ? env.clone() : env;
      for (const fn of MODEL_FUNCTIONS) {
        env = env.registerFunction(`${fn}(string): bool`, matchesModel);
      }
      userParsed = env.parse(predicate);
    }

    assertTypeChecks(env, predicate, "query predicate");
    if (options?.select) assertTypeChecks(env, options.select, "--select");

    // unless the predicate references version or isLatest at root, restrict to
    // latest rows; the AST walk means string literals do not opt out.
    // latestPerStep filters on is_step_latest and omits isLatest == true; so
    // does a pinned spec, whose latest is the newest version of that spec
    const opensHistory = rootIds.some((id) => HISTORY_OPT_IN_FIELDS.has(id));
    const latestPerStep = options?.latestPerStep ?? false;
    const specNameLiteral = extractStringEquality(userAst, "specName");
    const specLatest = !opensHistory && !!specNameLiteral;
    const effectivePredicate = opensHistory || latestPerStep || specLatest
      ? predicate
      : `(${predicate}) && isLatest == true`;
    const parsed = opensHistory || latestPerStep || specLatest
      ? userParsed
      : env.parse(effectivePredicate);
    const filterAst = parsed.ast as ASTNode;

    let selectParsed: ((ctx: Record<string, unknown>) => unknown) | undefined;
    if (options?.select) {
      selectParsed = env.parse(options.select) as unknown as (
        ctx: Record<string, unknown>,
      ) => unknown;
    }

    // content is aliased to attributes for JSON records, so referencing content
    // also loads attributes; only the filter needs content while matching, a
    // select reads it in project() after include
    const needsContent = referencesContent(filterAst);
    let needsAttributes = options?.loadAttributes ??
      (referencesAttributes(filterAst) || needsContent);
    let readsContentInSelect = false;
    let readsAttributesInSelect = false;
    if (options?.select) {
      const selectAst = (selectParsed as unknown as { ast: ASTNode }).ast;
      readsContentInSelect = selectReadsContent(selectAst);
      readsAttributesInSelect = referencesAttributes(selectAst);
      if (!needsAttributes) {
        needsAttributes = referencesAttributes(selectAst) ||
          readsContentInSelect;
      }
    }

    // SQL pushdown: pre-filter rows in SQLite before CEL evaluation.
    // Only trivially correct translations are pushed down; the full CEL
    // predicate still evaluates on every row returned by SQL.
    const whereClauses: string[] = [];
    const whereParams: (string | number)[] = [];

    if (specLatest) {
      whereClauses.push(
        latestPerStep ? SPEC_STEP_LATEST_ROWS : SPEC_LATEST_ROWS,
      );
    } else if (!opensHistory) {
      whereClauses.push(latestPerStep ? "is_step_latest = ?" : "is_latest = ?");
      whereParams.push(1);
    }

    // Excluded types are dropped in SQL, before the predicate, the limit or
    // a projection sees them, so no predicate can reach them and no
    // projected value can carry one out.
    const excludedTypes = options?.excludeModelTypes ?? [];
    if (excludedTypes.length > 0) {
      whereClauses.push(
        `type_normalized NOT IN (${excludedTypes.map(() => "?").join(", ")})`,
      );
      for (const type of excludedTypes) whereParams.push(type);
    }

    const modelNameLiteral = extractModelNameEquality(userAst);
    if (modelNameLiteral !== null) {
      whereClauses.push("model_name = ?");
      whereParams.push(modelNameLiteral);
    }

    // modelType and modelId map straight to these columns
    // (data_record_mapper.ts), so a literal equality pushes down exactly.
    const modelTypeLiteral = extractStringEquality(userAst, "modelType");
    if (modelTypeLiteral !== null) {
      whereClauses.push("type_normalized = ?");
      whereParams.push(modelTypeLiteral);
    }
    const modelIdLiteral = extractStringEquality(userAst, "modelId");
    if (modelIdLiteral !== null) {
      whereClauses.push("model_id = ?");
      whereParams.push(modelIdLiteral);
    }
    // Every write path stores Data.lifecycle and catalog pull stores only
    // "active", "deleted" or "", so the column equals the record's field.
    const lifecycleLiteral = extractStringEquality(userAst, "lifecycle");
    if (lifecycleLiteral !== null) {
      whereClauses.push("lifecycle = ?");
      whereParams.push(lifecycleLiteral);
    }

    // The predicate reads these fields from the row's own columns
    // (rowToRecord) and the rename overlay replaces only name, so a literal
    // equality pushes down exactly in either mode.
    for (
      const [field, column] of [
        ["workflowRunId", "workflow_run_id"],
        ["jobName", "job_name"],
        ["stepName", "step_name"],
      ] as const
    ) {
      const literal = extractStringEquality(userAst, field);
      if (literal !== null) {
        whereClauses.push(`${column} = ?`);
        whereParams.push(literal);
      }
    }
    // Only history mode: a latest-only read by name follows rename forwards,
    // matching rows whose data_name differs from the literal.
    if (opensHistory) {
      const historyName = extractStringEquality(userAst, "name");
      if (historyName !== null) {
        whereClauses.push("data_name = ?");
        whereParams.push(historyName);
      }
      const versionLiteral = extractIntegerEquality(userAst, "version");
      if (versionLiteral !== null) {
        whereClauses.push("version = ?");
        whereParams.push(versionLiteral);
      }
    }

    // data_type is the type tag or "" on every catalog writer, so an
    // equality with a non-empty literal pushes down exactly.
    const typeTagLiteral = extractTypeTagEquality(userAst);
    if (typeTagLiteral !== null) {
      whereClauses.push("data_type = ?");
      whereParams.push(typeTagLiteral);
    }

    const modelCall = extractModelCall(userAst);
    const modelTarget = modelCall === null ? undefined : models.get(modelCall);
    if (modelTarget) {
      whereClauses.push("type_normalized = ?", "model_id = ?");
      whereParams.push(modelTarget.modelType, modelTarget.modelId);
    }
    if (specNameLiteral !== null) {
      // beside a model name or id, +spec_name keeps the planner off the
      // low-cardinality spec index and on the narrower one
      const narrower = modelNameLiteral !== null || modelIdLiteral !== null ||
        modelTarget !== undefined;
      whereClauses.push(narrower ? "+spec_name = ?" : "spec_name = ?");
      whereParams.push(specNameLiteral);
    }

    // A latest-only read by exact name follows rename forwards, as an
    // unversioned `data get` does: rows the old name forwards to are
    // evaluated as if they still carried it.
    const nameLiteral = opensHistory
      ? null
      : extractStringEquality(userAst, "name");
    const renameTargets = nameLiteral === null
      ? new Map<string, string>()
      : this.resolveRenameForwards(nameLiteral, modelTarget);

    const latestRunWorkflow = extractWorkflowRunIdLatestRun(userAst);
    if (latestRunWorkflow !== null) {
      const runId = latestRuns.get(latestRunWorkflow) ?? null;
      if (runId === null) {
        return {
          records: [],
          selectParsed,
          selectReadsContent: readsContentInSelect,
          selectReadsAttributes: readsAttributesInSelect,
          violations: [],
          hitLimit: false,
          positions: [],
          constrainsName: predicateConstrainsName(userAst),
        };
      }
      whereClauses.push("workflow_run_id = ?");
      whereParams.push(runId);
    }

    const sort = options?.sort;
    const sortKeys = new WeakMap<CatalogRow, string>();
    const sortedRows = (order: CatalogSortOrder) => {
      const sorted = source.iterateSorted(
        whereClauses.join(" AND "),
        whereParams,
        order,
      );
      return (function* () {
        for (const { row, sortKey } of sorted) {
          sortKeys.set(row, sortKey);
          yield row;
        }
      })();
    };
    const rows = sort
      ? sortedRows({
        tagKey: querySortTagKey(sort),
        ...(sort.field === "size" ? { column: "size" as const } : {}),
        direction: sort.direction,
        after: options?.after,
      })
      : whereClauses.length > 0
      ? source.iterateFiltered(
        whereClauses.join(" AND "),
        whereParams,
      )
      : source.iterate();
    const positions: QueryCursorPosition[] = [];
    const positionOf = (row: CatalogRow): QueryCursorPosition => ({
      key: sortKeys.get(row) ?? "",
      id: [
        row.namespace,
        row.type_normalized,
        row.model_id,
        row.data_name,
        row.version,
      ],
    });

    // CEL reserves namespace as an identifier, so an ns alias is exposed
    // through a prototype-chain overlay; the record itself is not mutated
    const results: DataRecord[] = [];
    const violations: QueryViolation[] = [];
    let hitLimit = false;
    const needsHydration = !needsAttributes && !selectParsed;
    const matchedRows: CatalogRow[] = [];
    for (const row of rows) {
      yield ROW_MATCHED;
      // The old name's latest version is a confirmed rename marker, so a row
      // still under that name (left by a sync or a failed catalog write) is
      // not its latest version: data get reads the forwarded item instead.
      if (
        nameLiteral !== null && row.data_name === nameLiteral &&
        renameTargets.has(
          renameKey(row.namespace, row.type_normalized, row.model_id),
        )
      ) continue;
      const record = this.rowToRecord(row, false, false, includePath);
      // attributes and content are read from disk only when evaluation touches
      // them or the row matches; the load outcome is memoized per row, nothing
      // is cached across queries
      let full: DataRecord | undefined;
      let loadFailed = false;
      let loadError: unknown;
      const load = (): DataRecord => {
        if (loadFailed) throw loadError;
        if (!full) {
          try {
            full = this.rowToRecord(
              row,
              needsAttributes,
              needsContent,
              includePath,
              reportMissing(row),
            );
          } catch (error) {
            loadFailed = true;
            loadError = error;
            throw error;
          }
        }
        return full;
      };
      // content in a predicate is text; reading it on a binary item is an
      // error, checked by catalog content type so no bytes are read
      let readBinaryContent = false;
      const ctx = Object.create(
        record as unknown as Record<string, unknown>,
      ) as Record<string, unknown>;
      ctx["ns"] = record.namespace;
      // the behavior spelling of modelName; not a DataRecord field, so output
      // never carries it
      ctx["behaviorName"] = record.modelName;
      if (
        nameLiteral !== null &&
        renameTargets.get(
            renameKey(row.namespace, row.type_normalized, row.model_id),
          ) === row.data_name
      ) {
        ctx["name"] = nameLiteral;
      }
      currentRow = row;
      // Under a view the record is viewed once per row, on first read, so
      // the predicate's attributes and JSON content are one view.
      let viewed: DataRecord | undefined;
      const loadViewed = (): DataRecord => {
        if (!viewed) viewed = view!.record(load());
        return viewed;
      };
      Object.defineProperties(ctx, {
        attributes: {
          get: () => view ? loadViewed().attributes : load().attributes,
        },
        content: {
          get: () => {
            if (!isTextContentType(record.contentType)) {
              readBinaryContent = true;
              throw new Error("content of a non-text item");
            }
            const loaded = load();
            if (
              view &&
              (isJsonMediaType(loaded.contentType) ||
                loaded.content === loaded.attributes)
            ) {
              // a view-adapted record's JSON content reads the view; a record
              // the view answers as stored (another namespace's or untagged)
              // keeps the raw content
              const viewed = loadViewed();
              if (viewed !== loaded) return viewed.attributes;
            }
            return loaded.contentType === "application/json"
              ? loaded.attributes
              : loaded.content;
          },
        },
      });
      try {
        const match = view
          ? view.predicate(predicate, parsed as unknown as QueryProgram, ctx)
          : parsed(ctx);
        // Also when CEL absorbed the read, as in `content == "x" || true`.
        if (readBinaryContent) {
          violations.push({ record, matchesBefore: results.length });
          continue;
        }
        if (match === true) {
          // Materialize as a plain record; a read error absorbed by CEL
          // (e.g. `<read error> || true`) resurfaces here.
          results.push(needsHydration ? record : load());
          if (needsHydration) matchedRows.push(row);
          if (sort) positions.push(positionOf(row));
          if (results.length >= limit) {
            hitLimit = true;
            break;
          }
        }
      } catch (error) {
        // A refusal or a malformed reference the view raised fails the
        // query: never a skipped row, and never a violation in its place.
        if (error instanceof QueryViewRefusal) throw error;
        // a row too large to load is raised only if the caller may read it, so
        // the error never names an item outside their reach
        if (loadError instanceof ResourceTooLargeToLoadError) {
          violations.push({
            record,
            matchesBefore: results.length,
            error: loadError,
          });
          continue;
        }
        // Required body reads must fail the query, not skip the row.
        if (loadFailed) throw loadError;
        if (readBinaryContent) {
          violations.push({ record, matchesBefore: results.length });
          continue;
        }
        logger
          .debug`Query predicate skipped row ${row.model_name}/${row.data_name}: ${
          String(error)
        }`;
      }
    }

    yield ROWS_READ;

    // hydrate matched records when the predicate did not need attributes; with
    // filterStaleRows, rows whose backing file is absent are dropped, since a
    // stale isLatest row with empty content would win [0] selection
    if (needsHydration) {
      let writeIndex = 0;
      // keptBefore[i] counts the records kept before results[i], so a
      // violation's position survives the stale rows dropped here.
      const keptBefore: number[] = [];
      const hydrationViolations: QueryViolation[] = [];
      for (let i = 0; i < results.length; i++) {
        yield ROW_MATCHED;
        keptBefore.push(writeIndex);
        const row = matchedRows[i];
        if (this.filterStaleRows && row.namespace === ownNamespace) {
          const contentPath = this.dataRepo.getContentPath(
            ModelType.create(row.type_normalized),
            row.model_id,
            row.data_name,
            row.version,
          );
          let absent = false;
          try {
            Deno.statSync(contentPath);
          } catch {
            absent = true;
          }
          // a synchronous match cannot fill a file the datastore owes, so it
          // keeps the row, as a lazy v2 datastore's match does
          if (
            absent &&
            !(synchronous && this.dataRepo.contentMayBeOwed?.() === true)
          ) {
            // the async path ensures it, which fails loudly when the v3
            // datastore could not materialise it; absent content stays dropped
            reportMissing(row)?.();
            logger
              .debug`Skipping stale catalog row ${row.model_name}/${row.data_name}@v${row.version}: backing file absent`;
            continue;
          }
        }
        try {
          results[writeIndex] = this.rowToRecord(
            row,
            true,
            needsContent,
            includePath,
            reportMissing(row),
          );
        } catch (error) {
          if (!(error instanceof ResourceTooLargeToLoadError)) throw error;
          hydrationViolations.push({
            record: results[i],
            matchesBefore: writeIndex,
            error,
          });
          continue;
        }
        if (sort) positions[writeIndex] = positions[i];
        writeIndex++;
      }
      keptBefore.push(writeIndex);
      for (const violation of violations) {
        violation.matchesBefore = keptBefore[violation.matchesBefore];
      }
      for (const violation of hydrationViolations) violations.push(violation);
      // the caller walks violations in evaluation order
      violations.sort((a, b) => a.matchesBefore - b.matchesBefore);
      results.length = writeIndex;
      if (sort) positions.length = writeIndex;
    }

    return {
      records: results,
      selectParsed,
      selectReadsContent: readsContentInSelect,
      selectReadsAttributes: readsAttributesInSelect,
      violations,
      hitLimit,
      positions,
      constrainsName: predicateConstrainsName(userAst),
    };
  }

  private project(
    results: DataRecord[],
    selectParsed: ((ctx: Record<string, unknown>) => unknown) | undefined,
    contents: Map<DataRecord, ProjectedContent> | undefined,
    options?: DataQueryOptions,
  ): DataRecord[] | unknown[] {
    // per-record errors produce null instead of failing the whole query; the ns
    // alias must be available in select expressions too
    if (selectParsed) {
      const view = options?.view;
      const select = options?.select ?? "";
      return results.map((r) => {
        try {
          const selectCtx = Object.create(
            r as unknown as Record<string, unknown>,
          ) as Record<string, unknown>;
          selectCtx["ns"] = r.namespace;
          selectCtx["behaviorName"] = r.modelName;
          const projected = contents?.get(r);
          if (view) {
            // Every projection runs through the view, viewing the record on
            // first read after hydration; a record the view answers as stored
            // reads raw.
            let viewed: DataRecord | undefined;
            const loadViewed = (): DataRecord => {
              if (!viewed) viewed = view.record(r);
              return viewed;
            };
            const rawContent = (): unknown =>
              projected
                ? projected.content
                : r.contentType === "application/json"
                ? r.attributes
                : r.content;
            Object.defineProperties(selectCtx, {
              attributes: {
                get: () => loadViewed().attributes,
                enumerable: true,
                configurable: true,
              },
              content: {
                get: () => {
                  const aliased = projected
                    ? projected.content === r.attributes
                    : r.content === r.attributes;
                  if (isJsonMediaType(r.contentType) || aliased) {
                    const record = loadViewed();
                    if (record !== r) return record.attributes;
                  }
                  return rawContent();
                },
                enumerable: true,
                configurable: true,
              },
            });
            if (projected) {
              selectCtx["contentEncoding"] = projected.contentEncoding;
            }
            return view.projection(
              select,
              selectParsed as unknown as QueryProgram,
              selectCtx,
            );
          }
          if (projected) {
            selectCtx["content"] = projected.content;
            selectCtx["contentEncoding"] = projected.contentEncoding;
          } else if (r.contentType === "application/json") {
            selectCtx["content"] = r.attributes;
          }
          return coerceBigIntsShared(selectParsed(selectCtx));
        } catch (error) {
          // A refusal the view raised fails the query, never a null.
          if (error instanceof QueryViewRefusal) throw error;
          return null;
        }
      });
    }

    return results;
  }

  /**
   * JSON as parsed attributes, else UTF-8 text or base64 as data get returns;
   * content not on this host is null, never mistaken for empty. Undefined when
   * the answer needs the bytes
   */
  private projectedContentWithoutBytes(
    record: DataRecord,
  ): ProjectedContent | undefined {
    if (isForeignNamespace(record.namespace, this.dataRepo)) {
      return { content: null, contentEncoding: null };
    }
    if (record.contentType === "application/json") {
      return { content: record.attributes, contentEncoding: "utf-8" };
    }
    return undefined;
  }

  /**
   * a page of items each under the guard's floor is still refused before the
   * heap runs out
   */
  private encodeProjected(
    record: DataRecord,
    bytes: Uint8Array | null,
    heldBytes: number,
    remedy: string | undefined,
  ): ProjectedContent {
    if (!bytes) return { content: null, contentEncoding: null };
    return encodeLoadableContent(
      resourceLoadGuardOf(this.dataRepo),
      loadedItemOf(record),
      bytes,
      heldBytes,
      remedy,
    );
  }

  // string length stands in for bytes; it only moves where the floor is reached
  private heldBy(record: DataRecord, projected: ProjectedContent): number {
    if (projected.content === null) return 0;
    return typeof projected.content === "string"
      ? projected.content.length
      : record.size ?? 0;
  }

  private assertProjectable(
    record: DataRecord,
    heldBytes: number,
    remedy: string | undefined,
  ): void {
    const refusal = resourceLoadGuardOf(this.dataRepo).refusalFor(
      loadedItemOf(record),
      logicalSizeOf(record) ?? 0,
      heldBytes,
      remedy,
    );
    if (refusal) throw refusal;
  }

  private projectedContentsSync(
    records: DataRecord[],
    remedy: string | undefined,
  ): Map<DataRecord, ProjectedContent> {
    const contents = new Map<DataRecord, ProjectedContent>();
    let heldBytes = 0;
    for (const record of records) {
      const projected = this.projectedContent(record, heldBytes, remedy);
      contents.set(record, projected);
      heldBytes += this.heldBy(record, projected);
    }
    return contents;
  }

  /**
   * read synchronously from local disk; the querySync path cannot download
   * lazily-synced bodies
   */
  private projectedContent(
    record: DataRecord,
    heldBytes: number,
    remedy: string | undefined,
  ): ProjectedContent {
    const known = this.projectedContentWithoutBytes(record);
    if (known) return known;
    this.assertProjectable(record, heldBytes, remedy);
    let bytes: Uint8Array | null = null;
    const at = storedVersionOf(record);
    try {
      bytes = readableOrStoredSync(
        at,
        () =>
          this.dataRepo.getContentSync(
            at.type,
            at.modelId,
            at.dataName,
            at.version,
          ),
        () =>
          this.dataRepo.getStoredContentSync(
            at.type,
            at.modelId,
            at.dataName,
            at.version,
          ),
      );
    } catch (error) {
      logger
        .debug`Projection could not read content of ${record.modelName}/${record.name}@v${record.version}: ${
        String(error)
      }`;
    }
    return this.encodeProjected(record, bytes, heldBytes, remedy);
  }

  /**
   * bodies are read with async getContent, which downloads a lazily-synced body
   * as data get does; only records that passed include reach here, so nothing
   * is read for one the caller may not read
   */
  private async projectedContents(
    records: DataRecord[],
    readsContent: boolean,
    remedy: string | undefined,
  ): Promise<Map<DataRecord, ProjectedContent> | undefined> {
    if (!readsContent) return undefined;
    const contents = new Map<DataRecord, ProjectedContent>();
    let heldBytes = 0;
    const hold = (
      record: DataRecord,
      projected: ProjectedContent,
      held = this.heldBy(record, projected),
    ) => {
      contents.set(record, projected);
      heldBytes += held;
    };
    for (const record of records) {
      // Only a v3 checkout reads another namespace's body from local disk;
      // a v2 sync fetcher would download it, so its rows stay null below.
      if (
        this.dataRepo.fetchForeignContent?.readsSoloNamespace === true &&
        isForeignNamespace(record.namespace, this.dataRepo)
      ) {
        const { projected, held } = await this.projectedForeignContent(
          record,
          heldBytes,
          remedy,
        );
        hold(record, projected, held);
        continue;
      }
      const known = this.projectedContentWithoutBytes(record);
      if (known) {
        hold(record, known);
        continue;
      }
      this.assertProjectable(record, heldBytes, remedy);
      await this.ensureContentOf({
        namespace: record.namespace,
        modelType: record.modelType,
        modelId: record.modelId,
        name: record.name,
        version: record.version,
        size: record.size,
        tags: record.tags,
      });
      const at = storedVersionOf(record);
      hold(
        record,
        this.encodeProjected(
          record,
          await readableOrStored(
            at,
            () =>
              this.dataRepo.getContent(
                at.type,
                at.modelId,
                at.dataName,
                at.version,
              ),
            () =>
              this.dataRepo.getStoredContent(
                at.type,
                at.modelId,
                at.dataName,
                at.version,
              ),
          ),
          heldBytes,
          remedy,
        ),
      );
    }
    return contents;
  }

  /**
   * a fetched body counts its fetched bytes, not the recorded size another
   * namespace wrote
   */
  private async projectedForeignContent(
    record: DataRecord,
    heldBytes: number,
    remedy: string | undefined,
  ): Promise<{ projected: ProjectedContent; held: number }> {
    if (
      record.contentType === "application/json" &&
      Object.keys(record.attributes).length > 0
    ) {
      const projected: ProjectedContent = {
        content: record.attributes,
        contentEncoding: "utf-8",
      };
      return { projected, held: record.size ?? 0 };
    }
    const bytes = await this.guardedForeignContent(record, heldBytes, remedy);
    if (bytes && record.contentType === "application/json") {
      const text = decodeRecordContent(bytes, recordIdentity(record));
      let content: unknown;
      try {
        content = JSON.parse(text);
      } catch {
        content = {};
      }
      return {
        projected: { content, contentEncoding: "utf-8" },
        held: bytes.length,
      };
    }
    const projected = this.encodeProjected(record, bytes, heldBytes, remedy);
    return { projected, held: this.heldBy(record, projected) };
  }

  private rowToRecord(
    row: CatalogRow,
    loadAttributes: boolean,
    loadContent: boolean,
    includeContentPath: boolean,
    onMissingContent?: () => void,
  ): DataRecord {
    return fromRow(
      row,
      this.dataRepo,
      loadAttributes,
      loadContent,
      includeContentPath,
      onMissingContent,
    );
  }

  private async backfillAsync(
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.backfill) return;
    await withSpan(
      "swamp.data.catalog.backfill",
      { "swamp.data.catalog.generation": generation },
      async (span) => {
        const started = performance.now();
        let phase = "walk";
        try {
          // the walk is in name order at every level so rows get the same
          // rowids on every filesystem
          const renames: RenameForward[] = [];
          const allData = await this.dataRepo.findAllGlobal({
            renames,
            signal,
          });
          const walked = performance.now();
          signal.throwIfAborted();

          // grouped by type to yield between types, so V8 can reclaim parsing
          // allocations
          const byType = new Map<
            string,
            Array<{ data: Data; modelType: ModelType; modelId: string }>
          >();
          for (const item of allData) {
            const key = item.modelType.normalized;
            let group = byType.get(key);
            if (!group) {
              group = [];
              byType.set(key, group);
            }
            group.push(item);
          }

          // gather all rows before committing any; interleaving slow async
          // metadata reads with single writes leaves the database partly
          // populated and hits 'database is locked' under contention
          phase = "collect";
          const rows: CatalogRow[] = [];
          for (const [, items] of byType) {
            await this.collectRows(items, rows);
            await yieldToEventLoop();
            signal.throwIfAborted();
          }
          const collected = performance.now();

          phase = "commit";
          const vanished = this.vanishedCandidates(
            rows,
            this.#latestMarkers(allData),
          );
          for (
            const slice of nameAlignedChunks(vanished, BACKFILL_CHUNK_ROWS)
          ) {
            this.catalogStore.removeVanishedRows(slice, this.#metadataGone);
            await yieldToEventLoop();
            signal.throwIfAborted();
          }
          await this.commitRows(rows, signal);
          signal.throwIfAborted();
          this.recordRenameForwards(renames);
          this.catalogStore.markPopulated(generation);
          span.setAttributes({
            "swamp.data.catalog.backfill.records": allData.length,
            "swamp.data.catalog.backfill.rows": rows.length,
            "swamp.data.catalog.backfill.walk_ms": Math.round(
              walked - started,
            ),
            "swamp.data.catalog.backfill.collect_ms": Math.round(
              collected - walked,
            ),
            "swamp.data.catalog.backfill.commit_ms": Math.round(
              performance.now() - collected,
            ),
            "swamp.data.catalog.backfill.outcome":
              this.catalogStore.generation() === generation
                ? "populated"
                : "overtaken",
          });
        } catch (error) {
          span.setAttributes({
            "swamp.data.catalog.backfill.outcome": signal.aborted
              ? "aborted"
              : "failed",
            "swamp.data.catalog.backfill.phase": phase,
          });
          throw error;
        }
      },
    );
  }

  /**
   * published rows of this namespace the walk did not produce that may have
   * vanished: any of them when the cache is complete, else only those above a
   * walked name's latest marker, which only moves forward
   */
  private vanishedCandidates(
    walked: readonly CatalogRow[],
    markers: ReadonlyMap<string, number>,
    types?: readonly string[],
  ): PublishedRowRef[] {
    const produced = new Set(walked.map(catalogRowKey));
    return this.catalogStore.listPublishedRows(this.dataRepo.namespace, types)
      .filter((row) => {
        if (produced.has(catalogRowKey(row))) return false;
        if (!this.localCacheComplete) {
          const marker = markers.get(nameKeyOf(row));
          if (marker === undefined || row.version <= marker) return false;
        }
        // checked before the write lock too, so the lock is held only for rows
        // already gone; the removal checks each again inside its transaction
        return this.#metadataGone(row);
      })
      .sort((a, b) => {
        // code units: collation may ignore the separator and interleave names
        const x = nameKeyOf(a);
        const y = nameKeyOf(b);
        return x < y ? -1 : x > y ? 1 : 0;
      });
  }

  #latestMarkers(
    items: readonly { data: Data; modelType: ModelType; modelId: string }[],
  ): Map<string, number> {
    const namespace = this.dataRepo.namespace;
    return new Map(items.map(({ data, modelType, modelId }) => [
      nameKeyOf({
        namespace,
        type_normalized: modelType.normalized,
        model_id: modelId,
        data_name: data.name,
      }),
      data.version,
    ]));
  }

  // only NotFound is gone: an unreadable cache keeps its rows
  readonly #metadataGone = (row: PublishedRowRef): boolean => {
    try {
      Deno.statSync(
        join(
          this.dataRepo.getPath(
            ModelType.create(row.type_normalized),
            row.model_id,
            row.data_name,
            row.version,
          ),
          "metadata.yaml",
        ),
      );
      return false;
    } catch (error) {
      return error instanceof Deno.errors.NotFound;
    }
  };

  // rename forwards are not recorded: access records are never renamed
  async refreshTypes(types: readonly ModelType[]): Promise<void> {
    if (!this.backfill || !this.catalogStore.isPopulated()) return;
    const rows: CatalogRow[] = [];
    const found: { data: Data; modelType: ModelType; modelId: string }[] = [];
    for (const type of types) {
      const items = await this.dataRepo.findAllForType(type);
      for (const item of items) found.push(item);
      await this.collectRows(items, rows);
    }
    // one transaction: the catalog is populated, so a reader between an
    // upsert and its flag pass would see two latest rows for one name
    this.catalogStore.removeVanishedAndUpsert(
      this.vanishedCandidates(
        rows,
        this.#latestMarkers(found),
        types.map((type) => type.normalized),
      ),
      this.#metadataGone,
      rows,
    );
  }

  /**
   * re-reads these behaviors from disk, rows and rename forwards, without a
   * global walk; false when the catalog is not populated, and the caller must
   * invalidate, since a backfill in flight may have walked before the change
   */
  async refreshModels(
    models: ReadonlyArray<{ modelType: string; modelId: string }>,
  ): Promise<boolean> {
    if (!this.backfill || !this.catalogStore.isPopulated()) return false;
    const namespace = this.dataRepo.namespace;
    for (const { modelType, modelId } of models) {
      const type = ModelType.create(modelType);
      const renames: RenameForward[] = [];
      const items = (await this.dataRepo.findAllForModel(type, modelId, {
        renames,
      })).map((data) => ({ data, modelType: type, modelId }));
      const rows: CatalogRow[] = [];
      await this.collectRows(items, rows);
      const replaced = this.catalogStore.replaceModelRows(
        { namespace, typeNormalized: type.normalized, modelId },
        rows,
        renames.map((rename) => ({
          namespace,
          type_normalized: rename.modelType.normalized,
          model_id: rename.modelId,
          data_name: rename.dataName,
          renamed_to: rename.renamedTo,
        })),
      );
      if (!replaced) return false;
    }
    return true;
  }

  private async collectRows(
    items: readonly { data: Data; modelType: ModelType; modelId: string }[],
    rows: CatalogRow[],
  ): Promise<void> {
    for (const { data: latest, modelType, modelId } of items) {
      // rows mirror write-through: a deletion marker is a version like any
      // other, while a rename marker goes into catalog_renames, never a row
      if (latest.isRenamed) continue;
      const versions = await this.dataRepo.listVersions(
        modelType,
        modelId,
        latest.name,
      );
      if (versions.length === 0) continue;
      for (const version of versions) {
        // a version above the one the latest marker names was never published
        // (a save that died, or a write in flight that publishes its own
        // row), so a rebuilt catalog agrees with reads through the marker
        if (version > latest.version) continue;
        try {
          const data = version === latest.version
            ? latest
            : await this.dataRepo.findByName(
              modelType,
              modelId,
              latest.name,
              version,
            );
          if (!data) continue;
          if (data.isRenamed) continue;
          rows.push(
            this.toCatalogRow(
              data,
              modelType,
              modelId,
              false,
            ),
          );
        } catch (error) {
          logger
            .debug`Skipping ${modelType.normalized}/${modelId}/${latest.name}@${version} during backfill: ${
            String(error)
          }`;
        }
      }
    }
  }

  /**
   * one transaction per chunk cut between data names, with a yield between
   * chunks; each name's flags are recomputed against its stored rows as its
   * chunk commits, so a reader that does not wait never sees two latest rows
   */
  private async commitRows(
    rows: readonly CatalogRow[],
    signal?: AbortSignal,
  ): Promise<void> {
    for (const chunk of nameAlignedChunks(rows, BACKFILL_CHUNK_ROWS)) {
      this.catalogStore.upsertNamesRecomputingFlags(chunk);
      await yieldToEventLoop();
      signal?.throwIfAborted();
    }
    await this.catalogStore.enforceUniqueLatestInChunks(
      computeLatestFlags,
      undefined,
      signal,
    );
  }

  private backfillSync(): void {
    if (!this.backfill) return;
    // generation is read before walking the disk; the walk is in name order at
    // every level so rows get the same rowids on every filesystem
    const generation = this.catalogStore.generation();
    const renames: RenameForward[] = [];
    const allData = this.dataRepo.findAllGlobalSync({ renames });

    const byType = new Map<
      string,
      Array<{ data: Data; modelType: ModelType; modelId: string }>
    >();
    for (const item of allData) {
      const key = item.modelType.normalized;
      let group = byType.get(key);
      if (!group) {
        group = [];
        byType.set(key, group);
      }
      group.push(item);
    }

    const rows: CatalogRow[] = [];
    for (const [, items] of byType) {
      for (const { data: latest, modelType, modelId } of items) {
        if (latest.isRenamed) continue;
        const versions = this.dataRepo.listVersionsSync(
          modelType,
          modelId,
          latest.name,
        );
        if (versions.length === 0) continue;
        for (const version of versions) {
          if (version > latest.version) continue;
          try {
            const data = version === latest.version
              ? latest
              : this.dataRepo.findByNameSync(
                modelType,
                modelId,
                latest.name,
                version,
              );
            if (!data) continue;
            if (data.isRenamed) continue;
            rows.push(
              this.toCatalogRow(
                data,
                modelType,
                modelId,
                false,
              ),
            );
          } catch (error) {
            logger
              .debug`Skipping ${modelType.normalized}/${modelId}/${latest.name}@${version} during backfill: ${
              String(error)
            }`;
          }
        }
      }
    }
    this.catalogStore.removeVanishedRows(
      this.vanishedCandidates(rows, this.#latestMarkers(allData)),
      this.#metadataGone,
    );
    this.catalogStore.bulkUpsert(rows, computeLatestFlags);
    this.catalogStore.enforceUniqueLatest(computeLatestFlags);
    this.recordRenameForwards(renames);
    this.catalogStore.markPopulated(generation);
  }

  private recordRenameForwards(renames: readonly RenameForward[]): void {
    const namespace = this.dataRepo.namespace;
    this.catalogStore.mergeRenames(
      renames.map((rename) => ({
        namespace,
        type_normalized: rename.modelType.normalized,
        model_id: rename.modelId,
        data_name: rename.dataName,
        renamed_to: rename.renamedTo,
      })),
    );
  }

  private toCatalogRow(
    data: Data,
    modelType: ModelType,
    modelId: string,
    isLatest: boolean,
  ): CatalogRow {
    return {
      namespace: this.dataRepo.namespace,
      type_normalized: modelType.normalized,
      model_id: modelId,
      data_name: data.name,
      id: data.id,
      version: data.version,
      is_latest: isLatest ? 1 : 0,
      is_step_latest: isLatest ? 1 : 0,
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
    };
  }
}

function parseRowTags(raw: string): Record<string, string> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object"
      ? parsed as Record<string, string>
      : undefined;
  } catch {
    return undefined;
  }
}
