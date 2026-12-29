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
 * workflow execution hands placed steps to this port; serve's DispatchService
 * registers itself at startup; outside a serving orchestrator a placed step
 * fails with a clear error instead of running locally
 */

import type { UnifiedDataRepository } from "../data/repositories.ts";
import type {
  LockHandOff,
  RemoteLockHolder,
} from "../datastore/lock_holder_marker.ts";
import type { DataOutputOverride } from "../models/data_output_override.ts";
import type {
  ModelDefinition,
  RunModelOptions,
  RunModelResult,
} from "../models/model.ts";
import type { SecretRedactor } from "../secrets/secret_redactor.ts";
import type { ModelType } from "../models/model_type.ts";
import type { StepPlacement } from "./scheduler.ts";
import type { DispatchOutput, RpcStreamEvent } from "./protocol.ts";
import type {
  SecretReference,
  ShippedReferenceEntry,
} from "../vaults/secret_bag_registry.ts";

export type RemoteRunModel = (
  options: RunModelOptions,
  signal: AbortSignal,
) => Promise<RunModelResult>;

export interface RemoteStepRequest {
  placement: StepPlacement;
  modelDef: ModelDefinition;
  modelType: ModelType;
  modelId: string;
  methodName: string;
  definitionName: string;
  definitionTags: Record<string, string>;
  definitionMeta: {
    id: string;
    name: string;
    version: number;
    tags: Record<string, string>;
  };
  /** set only for a lifecycle type; a worker gives it to context.lifecycle */
  lifecycleState?: string;
  globalArgs: Record<string, unknown>;
  methodArgs: Record<string, unknown>;
  resourceSpecs?: Record<string, unknown>;
  fileSpecs?: Record<string, unknown>;
  traceHeaders?: Record<string, string>;
  runtimeTags?: Record<string, string>;
  initiatedBy?: string;
  tagOverrides?: Record<string, string>;
  dataOutputOverrides?: DataOutputOverride[];
  workflowName?: string;
  workflowRunId?: string;
  jobName?: string;
  stepName?: string;
  signal?: AbortSignal;
  onEvent?: (event: RpcStreamEvent) => void;
  dataRepo?: UnifiedDataRepository;
  probeMarker?: string;
  referenceBag?: ShippedReferenceEntry[];
  /**
   * the references behind referenceBag, which serve admits to the dispatch's
   * own secret reads and loads
   */
  secretReferences?: readonly SecretReference[];
  /**
   * the ones stored data must not hold, by secretReadKey; computed from this
   * side's schemas and never taken from the worker, which could turn masking off
   */
  markedReferences?: ReadonlySet<string>;
  /**
   * sensitive literal values the arguments hold as authored, for serve's
   * dispatch redactor; not secrets the typed-secrets contract covers
   */
  redactorSeeds?: string[];
  /** the run's own redactor, which masks what a nested run logs and stores */
  runRedactor?: SecretRedactor;
  /**
   * runs another behavior for the dispatched method, as the caller in-process
   * would; absent for a dispatch no behavior run started
   */
  runModel?: RemoteRunModel;
  /**
   * places data text in arguments for the chosen worker's shell, per attempt
   * since a re-dispatch may change platform; throws to refuse; required so data
   * never runs as authored text; an unchanged argument comes back by reference
   */
  placeArguments: (
    args: {
      globalArgs: Record<string, unknown>;
      methodArgs: Record<string, unknown>;
    },
    platform: string,
  ) => {
    globalArgs: Record<string, unknown>;
    methodArgs: Record<string, unknown>;
  };
  /**
   * called when a worker reports the arguments passed their schema,
   * at most once however many workers report it
   */
  onArgumentsValidated?: () => Promise<void>;
  /**
   * call once per attempt and await its end when the attempt returns, is
   * cancelled or loses its worker: the locks are re-keyed, so a retry carries
   * new nonces and leftovers stop skipping them
   */
  beginLockHandOff?: () => Promise<LockHandOff<RemoteLockHolder | undefined>>;
  /**
   * bypasses the scheduler; only for the fleet probe, which must reach
   * unverified workers the scheduler excludes; requires placement.target
   */
  skipScheduler?: boolean;
  /**
   * When true, the dispatch is pre-marked as write-bearing before the
   * method body runs. A worker disconnect fails the run immediately
   * instead of re-dispatching — even if no data-plane write has occurred.
   */
  declaredWrites?: boolean;
}

export interface RemoteStepResult {
  outputs: DispatchOutput[];
  logs: string[];
  durationMs: number;
  workerName?: string;
}

/**
 * carries the outputs a failed dispatch wrote, so the step records them as it
 * does a local failure's; an error that cannot take the property is returned
 * unchanged
 */
export function withRemoteOutputs(
  error: unknown,
  outputs: readonly DispatchOutput[],
): unknown {
  if (outputs.length === 0) return error;
  if (typeof error !== "object" || error === null) return error;
  try {
    Object.defineProperty(error, "remoteOutputs", {
      value: [...outputs],
      configurable: true,
      writable: true,
    });
  } catch {
    // A frozen error keeps what it has.
  }
  return error;
}

export function remoteOutputsOf(error: unknown): DispatchOutput[] {
  if (typeof error !== "object" || error === null) return [];
  const outputs = (error as { remoteOutputs?: unknown }).remoteOutputs;
  if (!Array.isArray(outputs)) return [];
  return outputs.filter((o): o is DispatchOutput =>
    typeof o === "object" && o !== null &&
    typeof o.dataId === "string" && typeof o.name === "string" &&
    typeof o.specName === "string" && typeof o.version === "number" &&
    (o.type === "resource" || o.type === "file")
  );
}

export interface RemoteStepDispatcher {
  executeRemote(request: RemoteStepRequest): Promise<RemoteStepResult>;
  releaseAffinity(key: string): void;
}

let activeDispatcher: RemoteStepDispatcher | null = null;

export function setRemoteStepDispatcher(
  dispatcher: RemoteStepDispatcher | null,
): void {
  activeDispatcher = dispatcher;
}

export function getRemoteStepDispatcher(): RemoteStepDispatcher | null {
  return activeDispatcher;
}

let remoteOnlyMode = false;

export function setRemoteOnlyMode(enabled: boolean): void {
  remoteOnlyMode = enabled;
}

export function isRemoteOnlyMode(): boolean {
  return remoteOnlyMode;
}

/**
 * a workflow step a planned restart took back before any worker took it: it
 * never started, so it goes back to pending for the run's continuation
 */
export class StepWithdrawnError extends Error {
  constructor() {
    super("Withdrawn by a planned restart before a worker took the step");
    this.name = "StepWithdrawnError";
  }
}
