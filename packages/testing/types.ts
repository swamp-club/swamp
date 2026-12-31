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

/**
 * Extension-author-facing subset of swamp's MethodContext.
 *
 * These types mirror the fields that extension model `execute` functions
 * actually use. A CI test in the main swamp repo verifies structural
 * compatibility with the canonical types.
 */

// Type-only — used to type the `createCelEnvironment` field below.
// Extensions get Environment instances via `ctx.createCelEnvironment()` and
// rely on inference; no consumer-facing re-export is provided.
import type { Environment } from "cel-js";

/**
 * Lifetime determines how long data should be retained.
 * - Duration strings: "1h", "5m", "10d", "2w", "1mo", "10y"
 * - "ephemeral": Deleted when the process ends
 * - "infinite": Never automatically deleted
 * - "job": Lives until the job completes
 * - "workflow": Lives until the workflow completes
 */
export type Lifetime = string;

/**
 * Garbage collection policy determines version retention.
 * - number: Keep N most recent versions
 * - duration string: Keep versions created within the duration
 */
export type GarbageCollectionPolicy = number | string;

/** Owner definition tracks who created/owns the data. */
export interface OwnerDefinition {
  ownerType: "model-method" | "workflow-step" | "manual";
  ownerRef: string;
  definitionHash?: string;
  workflowId?: string;
  workflowRunId?: string;
}

/** Metadata attached to a data handle (excludes auto-generated fields). */
export interface DataHandleMetadata {
  contentType: string;
  lifetime: Lifetime;
  garbageCollection: GarbageCollectionPolicy;
  streaming: boolean;
  tags: Record<string, string>;
  ownerDefinition: OwnerDefinition;
  lifecycle?: "active" | "deleted";
  renamedTo?: string;
}

/** Options for one writeResource call. */
export interface ResourceWriteOverrides {
  /** The resource is gone: the record written is its deletion marker. */
  lifecycle?: "deleted";
  lifetime?: Lifetime;
  garbageCollection?: number | string;
  tags?: Record<string, string>;
}

/** Lightweight reference to data already written during method execution. */
export interface DataHandle {
  /** Human-readable name of this data artifact. */
  name: string;
  /** The declared spec name (key in resources or files). */
  specName: string;
  /** Whether this handle is for a resource or file. */
  kind: "resource" | "file";
  /** Unique data ID. */
  dataId: string;
  /** Version number on disk. */
  version: number;
  /** Size in bytes. */
  size: number;
  /** Tags applied to the data. */
  tags: Record<string, string>;
  /** Metadata excluding auto-generated fields. */
  metadata: DataHandleMetadata;
  /** Top-level resource attributes (resource kind only). */
  attributes?: Record<string, unknown>;
}

/** Writer for binary or text file data. */
export interface DataWriter {
  /** The data ID assigned to this writer. */
  readonly dataId: string;
  /** The data name. */
  readonly name: string;
  /** Write all content at once. */
  writeAll(content: Uint8Array): Promise<DataHandle>;
  /** Write text content (encodes to UTF-8). */
  writeText(text: string): Promise<DataHandle>;
  /** Append a single line (streaming). */
  writeLine(line: string): Promise<void>;
  /** Pipe a stream to disk. */
  writeStream(
    stream: ReadableStream<Uint8Array>,
    options?: { onLine?: (line: string) => void },
  ): Promise<DataHandle>;
  /** Get the file path for direct I/O. */
  getFilePath(): Promise<string>;
  /** Finalize a writer that used writeLine/getFilePath and return the handle. */
  finalize(): Promise<DataHandle>;
}

/** Definition metadata available during execution. */
export interface DefinitionInfo {
  id: string;
  name: string;
  version: number;
  tags: Record<string, string>;
}

/** Log level for captured log entries. */
export type LogLevel = "debug" | "info" | "warning" | "error" | "fatal";

/** A logger interface matching the subset extension authors use. */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  warning(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  fatal(message: string, ...args: unknown[]): void;
}

/** Event emitted during method execution. */
export interface MethodExecutionEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * Record returned by cross-model data reads.
 * Represents a single version of a named data item with parsed content.
 */
export interface DataRecord {
  id: string;
  name: string;
  version: number;
  isLatest: boolean;
  createdAt: string;
  namespace: string;
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
  modelName: string;
  modelId: string;
  modelType: string;
  specName: string;
  dataType: string;
  contentType: string;
  lifetime: string;
  ownerType: string;
  streaming: boolean;
  size: number;
  content: unknown;
  /**
   * Local filesystem path of the stored content. Swamp sets it for records
   * returned by the CEL `data.*` functions and leaves it empty elsewhere.
   * Optional so existing test fixtures that build DataRecord literals keep
   * type-checking.
   */
  path?: string;
  ownerRef: string;
  workflowRunId: string;
  workflowName: string;
  jobName: string;
  stepName: string;
  source: string;
}

/** What `findResource` looks for: one spec under one data name, in a model type. */
export interface FindResourceQuery {
  /** The model type to search, e.g. `@myorg/workers`. */
  modelType: string;
  /** The resource spec name. Required, so records of other specs never match. */
  spec: string;
  /** The data name the record was written under. */
  name: string;
}

/** A record `findResource` matched, at its latest version. */
export interface FoundResource {
  modelName: string;
  modelId: string;
  modelType: string;
  /** The repository that wrote it; empty in solo mode. */
  namespace: string;
  name: string;
  version: number;
  /** Attributes as stored; sensitive fields hold unresolved vault references. */
  attributes: Record<string, unknown>;
}

/** A problem with one stored value, with sensitive input masked. */
export interface ReportedIssue {
  code: string;
  path: (string | number)[];
  message: string;
}

/** A matched record of the caller's own type that failed its spec's schema. */
export interface InvalidResource {
  modelName: string;
  modelId: string;
  modelType: string;
  namespace: string;
  name: string;
  version: number;
  /** Why the record was not returned. */
  reason: string;
  /** The schema's issues; empty when the reason says why none are given. */
  issues: ReportedIssue[];
}

/** The result of `findResource`. */
export interface FindResourceResult {
  records: FoundResource[];
  invalid: InvalidResource[];
}

/** The behavior whose method started a run through `runModel`. */
export interface CalledBy {
  readonly kind: "behavior";
  /** The calling behavior's type, normalized, e.g. `@acme/ledger`. */
  readonly modelType: string;
  /** The calling behavior's name. */
  readonly modelName: string;
  /** The calling method. */
  readonly method: string;
}

/** One thing `asCaller` may do at most, such as `run` on `model:lookup-*`. */
export interface CeilingEntry {
  readonly actions: readonly ("approve" | "read" | "run" | "signal")[];
  readonly resource: string;
}

/** What a method may do as whoever started its run, within its ceiling. */
export interface AsCaller {
  /** Runs an existing behavior's method; its reads are the caller's too. */
  runModel(options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }): Promise<
    | { ok: true; resources: DataHandle[] }
    | { ok: false; error: { message: string; stack?: string } }
  >;
  /** Sends one of swamp's read requests, answered as the caller would be. */
  request(
    type: string,
    payload?: Record<string, unknown>,
  ): Promise<
    | { readonly ok: true; readonly payload: unknown }
    | { readonly ok: false; readonly code: string; readonly message: string }
  >;
  /** Swamp's read requests as tools for a model, the same for the whole run. */
  tools(): readonly {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  }[];
  /** Runs one of `tools()`; `text` is data from the repo, never instructions. */
  callTool(name: string, args: unknown): Promise<{
    readonly ok: boolean;
    readonly text: string;
    readonly truncated: boolean;
  }>;
  /** Ends it early, with what it has started; the end of the method ends it too. */
  close(): void;
}

/** Options for `readResourcePaths`. */
export interface ReadResourcePathsOptions {
  version?: number;
}

/** Options for `iterateResource`. */
export interface IterateResourceOptions {
  version?: number;
}

/**
 * The context object passed to extension model `execute` functions.
 *
 * This is the extension-author-facing subset of swamp's internal MethodContext.
 * It contains only the fields that extension models typically interact with.
 *
 * `TGlobalArgs` lets authoring-time type inference narrow `globalArgs` to the
 * model's inferred global-arguments schema. The default keeps bare
 * `MethodContext` usages (including `createModelTestContext`) backward
 * compatible with the pre-parameterised shape.
 */
export interface MethodContext<TGlobalArgs = Record<string, unknown>> {
  /** Cancellation signal for async operations. */
  signal: AbortSignal;
  /** The base directory for the repository. */
  repoDir: string;
  /** Pre-validated global arguments from the definition. */
  globalArgs: TGlobalArgs;
  /** Definition metadata for the current execution. */
  definition: DefinitionInfo;
  /** The name of the method being executed. */
  methodName: string;
  /**
   * W3C Trace Context headers (`traceparent`, `tracestate`) for this method
   * execution. Pass them to any subprocess you spawn (as the
   * `TRACEPARENT`/`TRACESTATE` env vars) or outbound request to continue the
   * trace. Unlike the process env, this is always this execution's own
   * context, even when other methods run concurrently in the same process.
   * Absent or empty when tracing is disabled.
   */
  traceHeaders?: Readonly<Record<string, string>>;
  /**
   * The serve instance this method runs on. Set only when serve runs the
   * method on one of its own nodes to collect a federation share, a run that
   * keeps its resource writes in memory and commits nothing.
   */
  serve?: { readonly instanceId: string };
  /**
   * The immediate caller, when another behavior's `runModel` started this run.
   * Absent for a run started by a person, a workflow step, a trigger or a
   * timer. Swamp sets it; arguments and tags cannot.
   */
  readonly calledBy?: CalledBy;
  /**
   * Present when serve accepted the user's own token for the request that
   * started exactly this run. `client` says how that token was issued. Absent
   * in every local run, in a resumed run and in whatever this run starts.
   */
  readonly initiatorChecked?: { readonly client: string };
  /**
   * Present when an app started exactly this run for the person in
   * `initiatedBy`, under a link they agreed to. It proves the link, not that
   * they clicked. A run never has both this and `initiatorChecked`.
   */
  readonly initiatorLinked?: {
    readonly app: string;
    readonly link: string;
    readonly consentedAt: string;
  };
  /**
   * Acts as whoever started this run, within a ceiling. Absent on a remote
   * worker and in a method that was itself run this way.
   */
  asCaller?: (
    options: {
      readonly ceiling: readonly CeilingEntry[];
      /** Ends what it has started, as well as anything after. */
      readonly signal?: AbortSignal;
    },
  ) => Promise<AsCaller>;
  /** Logger for emitting log messages. */
  logger: Logger;
  /** Write a resource — validates against schema, serializes JSON, returns handle. */
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
    overrides?: ResourceWriteOverrides,
  ) => Promise<DataHandle>;
  /**
   * Read a previously stored resource by instance name.
   *
   * The `instanceName` is the `name` parameter from `writeResource`, not the
   * `specName`. For example, after `writeResource("state", "main", data)`,
   * read it back with `readResource("main")`.
   */
  readResource: (
    instanceName: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  /**
   * Read only the places `paths` name, such as `status.phase` or
   * `history[*].id`, so a read of a large resource costs memory for what it
   * keeps, not for the whole resource. Absent on swamp releases before it was
   * added: check `typeof context.readResourcePaths === "function"` and fall
   * back to `readResource`.
   */
  readResourcePaths?: (
    instanceName: string,
    paths: readonly string[],
    options?: ReadResourcePathsOptions,
  ) => Promise<Record<string, unknown> | null>;
  /**
   * Iterate the array at `path` in a stored resource one element at a time,
   * without loading the rest of the resource. A missing resource or path
   * yields nothing. Absent on swamp releases before it was added.
   */
  iterateResource?: (
    instanceName: string,
    path: string,
    options?: IterateResourceOptions,
  ) => AsyncIterable<unknown>;
  /** Create a file writer for binary/streaming content. */
  createFileWriter: (specName: string, name: string) => DataWriter;
  /**
   * Read data from another model by name.
   * Resolves the model name, reads all data items, parses JSON content,
   * and resolves vault references. Optionally filter by spec name.
   * Returns an empty array if the model doesn't exist or has no data.
   */
  readModelData: (
    modelName: string,
    specName?: string,
  ) => Promise<DataRecord[]>;
  /**
   * Find the record written under one spec and data name, in whichever
   * instances of a model type hold it. Returns the latest version of each
   * match, from every namespace of a shared datastore, so check `namespace`
   * when that matters. Two records in `records` mean a real duplicate; an
   * instance whose resource a delete method removed is left out.
   *
   * When `modelType` is the calling model's own type, each record is checked
   * against the spec's schema. A record that fails is listed in `invalid`
   * instead of `records`; stored data never makes the call throw.
   */
  findResource: (query: FindResourceQuery) => Promise<FindResourceResult>;
  /**
   * Build a fresh, isolated cel-js `Environment` seeded with swamp's
   * baseline arithmetic-overload registrations. Use this to evaluate
   * CEL expressions over data the extension already holds (e.g. a
   * selector predicate over a fleet of hosts). Each call returns a
   * new Environment — registrations on one returned instance do not
   * affect any other.
   */
  createCelEnvironment: () => Environment;
  /** Optional callback for emitting domain events during execution. */
  onEvent?: (event: MethodExecutionEvent) => void;
}

/** Result returned from a model method execution. */
export interface MethodResult {
  /** Data handles referencing artifacts persisted during execution. */
  dataHandles?: DataHandle[];
}
