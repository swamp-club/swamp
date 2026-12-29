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

import type { UnifiedDataRepository } from "../domain/data/repositories.ts";
import type { DataOutputOverride } from "../domain/models/data_output_override.ts";
import type { ModelDefinition } from "../domain/models/model.ts";
import type { ModelType } from "../domain/models/model_type.ts";
import type {
  VaultExtractionResult,
} from "../domain/expressions/vault_reference_extractor.ts";
import { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import type { RunVaultAccess } from "../domain/vaults/run_vault_access.ts";
import type { SecretReference } from "../domain/vaults/secret_bag_registry.ts";
import type { RunProgress } from "../domain/remote/run_progress.ts";
import type { RemoteRunModel } from "../domain/remote/remote_dispatch.ts";

export interface ActiveDispatch {
  /** Captured by serve; never supplied by the worker. */
  progress?: RunProgress;
  workerName: string;
  dispatchId: string;
  leaseId: string;
  modelDef: ModelDefinition;
  modelType: ModelType;
  modelId: string;
  methodName: string;
  definitionName: string;
  definitionTags: Record<string, string>;
  runtimeTags?: Record<string, string>;
  initiatedBy?: string;
  tagOverrides?: Record<string, string>;
  dataOutputOverrides?: DataOutputOverride[];
  dataRepo?: UnifiedDataRepository;
  allowedSecrets?: VaultExtractionResult;
  /**
   * the dispatch's own bag, which the protected load route admits and nothing
   * else; unlike allowedSecrets no dynamic reference widens it, and an absent
   * set admits nothing
   */
  bagReferences?: ReadonlySet<string>;
  /** the bag references stored data must not hold; absent marks all of them */
  markedReferences?: ReadonlySet<string>;
  // Authored sensitive literals seed the redactor before the first secret load.
  redactor?: SecretRedactor;
  /** the run's redactor, which must also learn each value the worker loads */
  runRedactor?: SecretRedactor;
  /** the specs already warned about, as each write builds its own writer */
  readValueWarned?: Set<string>;
  /** absent when the dispatch cannot start nested runs */
  runModel?: RemoteRunModel;
  /**
   * recorded by serve so a worker's request can never choose the trace its work
   * joins
   */
  traceHeaders?: Readonly<Record<string, string>>;
  /**
   * captured at dispatch; the capability service and data plane hold the
   * worker's vault operations to it
   */
  vaultAccess?: RunVaultAccess;
}

export function bagReferenceId(vaultName: string, key: string): string {
  return `${vaultName}\u0000${key}`;
}

export function bagReferenceSet(
  references: readonly SecretReference[] | undefined,
): ReadonlySet<string> {
  return new Set(
    (references ?? []).map((ref) => bagReferenceId(ref.vaultName, ref.key)),
  );
}

/**
 * both redactors must know a value before the reply that carries it leaves; one
 * not marked is masked in all the run shows, but kept in stored data
 */
export function registerDeliveredSecret(
  dispatch: ActiveDispatch,
  value: string,
  marked: boolean,
): void {
  const redactor = dispatch.redactor ??= new SecretRedactor();
  if (marked) {
    redactor.addSecret(value);
    dispatch.runRedactor?.addSecret(value);
  } else {
    redactor.addShownSecret(value);
    dispatch.runRedactor?.addShownSecret(value);
  }
}

export class DispatchRegistry {
  readonly #byWorker = new Map<string, Map<string, ActiveDispatch>>();

  register(dispatch: ActiveDispatch): void {
    let dispatches = this.#byWorker.get(dispatch.workerName);
    if (!dispatches) {
      dispatches = new Map();
      this.#byWorker.set(dispatch.workerName, dispatches);
    }
    dispatches.set(dispatch.dispatchId, dispatch);
  }

  unregister(workerName: string, dispatchId: string): void {
    const dispatches = this.#byWorker.get(workerName);
    if (dispatches) {
      dispatches.delete(dispatchId);
      if (dispatches.size === 0) {
        this.#byWorker.delete(workerName);
      }
    }
  }

  forDispatch(workerName: string, dispatchId: string): ActiveDispatch | null {
    return this.#byWorker.get(workerName)?.get(dispatchId) ?? null;
  }

  forWorker(workerName: string): ActiveDispatch[] {
    const dispatches = this.#byWorker.get(workerName);
    return dispatches ? [...dispatches.values()] : [];
  }

  activeCount(workerName: string): number {
    return this.#byWorker.get(workerName)?.size ?? 0;
  }
}
