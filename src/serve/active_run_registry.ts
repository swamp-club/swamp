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

import type { RunEventBuffer } from "./run_event_buffer.ts";
import type { CompletedRunSlot } from "./handlers/run_data_attributes.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  abortCancelled,
  type CancelIntentRecorder,
} from "../domain/workflows/continuation_claim.ts";

const logger = getSwampLogger(["serve", "active-run-registry"]);

const ANONYMOUS_PRINCIPAL = "@anonymous";

export type RunKind = "workflow-run" | "workflow-resume" | "method-run";

export type RegistryErrorCode =
  | "already_registered"
  | "reserved"
  | "global_cap"
  | "principal_cap"
  | "draining";

export class RegistryCapacityError extends Error {
  readonly code: RegistryErrorCode;
  constructor(code: RegistryErrorCode, message: string) {
    super(message);
    this.name = "RegistryCapacityError";
    this.code = code;
  }
}

export interface ActiveRun {
  readonly runId: string;
  readonly kind: RunKind;
  readonly resourceName: string;
  /**
   * cancel and attach authorize against this id, so a rename during the run
   * cannot point them at another resource that took the old name
   */
  readonly resourceId?: string;
  /**
   * The method a method run executes. Cancel and attach authorize with it,
   * so a methods-scoped grant judges them as it judged the run.
   */
  readonly methodName?: string;
  /**
   * used by cancel and attach when the model is gone, so a control-plane run
   * stays admin-only
   */
  readonly resourceType?: string;
  readonly buffer: RunEventBuffer;
  readonly controller: AbortController;
  readonly startedAt: Date;
  readonly completion: Promise<void>;
  readonly principalId: string | null;
  /**
   * who started the run, when that is not who drives it now: a resume is
   * registered under its resumer, or under nobody when serve continues it
   */
  readonly startedBy?: string;
  /**
   * subscribers take it when they attach, so it outlives deregister for the
   * ones still draining the buffer
   */
  readonly completedRun?: CompletedRunSlot;
}

export interface ActiveRunRegistryOptions {
  maxConcurrent?: number;
  maxPerPrincipal?: number;
  maxRunDurationMs?: number;
  /** a workflow run's cancel is recorded beside its abort, best effort */
  cancelIntents?: CancelIntentRecorder;
}

/**
 * how long a run stays attachable once it ends: a client reattaching to it
 * retries for this long, and may arrive after it ended
 */
export const ENDED_RUN_RETENTION_MS = 120_000;

/** what two running runs may buffer; past it the oldest ended run goes first */
export const MAX_ENDED_RUN_EVENTS = 20_000;

interface EndedRun {
  readonly run: ActiveRun;
  readonly expiry: ReturnType<typeof setTimeout>;
}

export class ActiveRunRegistry {
  readonly #runs = new Map<string, ActiveRun>();
  // attachable only, oldest first; never drained, cancelled or counted
  readonly #ended = new Map<string, EndedRun>();
  #maxConcurrent: number;
  #maxPerPrincipal: number | undefined;
  #maxRunDurationMs: number | undefined;
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #reserved = new Set<string>();
  readonly #nested = new Map<string, string>();
  readonly #cancelIntents: CancelIntentRecorder | undefined;
  #draining = false;

  constructor(options?: ActiveRunRegistryOptions) {
    this.#maxConcurrent = Math.max(1, options?.maxConcurrent ?? 100);
    this.#maxPerPrincipal = options?.maxPerPrincipal !== undefined
      ? Math.max(1, options.maxPerPrincipal)
      : undefined;
    this.#maxRunDurationMs = options?.maxRunDurationMs;
    this.#cancelIntents = options?.cancelIntents;
  }

  #abort(run: ActiveRun, reason: string): void {
    if (run.kind === "method-run") {
      run.controller.abort(new Error(reason));
      return;
    }
    abortCancelled(this.#cancelIntents, run.runId, run.controller, reason);
  }

  get maxConcurrent(): number {
    return this.#maxConcurrent;
  }

  /**
   * new limits govern runs registered from now on; a run already over a
   * lowered cap keeps running, and its duration timer keeps the old limit
   */
  setLimits(options: ActiveRunRegistryOptions): void {
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? 100);
    this.#maxPerPrincipal = options.maxPerPrincipal !== undefined
      ? Math.max(1, options.maxPerPrincipal)
      : undefined;
    this.#maxRunDurationMs = options.maxRunDurationMs;
  }

  register(run: ActiveRun): void {
    if (this.#draining) {
      throw new RegistryCapacityError(
        "draining",
        `Serve is shutting down; run ${run.runId} was not started`,
      );
    }
    if (this.#runs.has(run.runId)) {
      throw new RegistryCapacityError(
        "already_registered",
        `Run ${run.runId} is already registered`,
      );
    }
    if (this.#reserved.has(run.runId)) {
      throw new RegistryCapacityError(
        "reserved",
        `Run ${run.runId} is reserved by another operation`,
      );
    }
    if (this.#runs.size >= this.#maxConcurrent) {
      throw new RegistryCapacityError(
        "global_cap",
        `Too many concurrent runs (limit: ${this.#maxConcurrent}); wait for active runs to complete`,
      );
    }
    if (this.#maxPerPrincipal !== undefined) {
      const effectivePrincipal = run.principalId ?? ANONYMOUS_PRINCIPAL;
      const count = this.#countForPrincipal(effectivePrincipal);
      if (count >= this.#maxPerPrincipal) {
        throw new RegistryCapacityError(
          "principal_cap",
          `Too many concurrent runs for principal ${effectivePrincipal} (limit: ${this.#maxPerPrincipal}); wait for active runs to complete`,
        );
      }
    }
    this.#runs.set(run.runId, run);
    this.#forgetEnded(run.runId);

    const durationMs = this.#maxRunDurationMs;
    if (durationMs !== undefined) {
      const timer = setTimeout(() => {
        this.#timers.delete(run.runId);
        logger.warn(
          "Run {runId} exceeded max duration ({durationMs}ms), aborting",
          { runId: run.runId, durationMs },
        );
        this.#abort(run, "max run duration exceeded");
      }, durationMs);
      Deno.unrefTimer(timer);
      this.#timers.set(run.runId, timer);
    }
  }

  /**
   * claims a run id so changes to a persisted run serve is not driving never
   * interleave with a resume; a reservation is not a run: unlisted, uncapped,
   * undrained. Release is idempotent
   */
  reserve(runId: string): (() => void) | null {
    if (this.#runs.has(runId) || this.#reserved.has(runId)) return null;
    this.#reserved.add(runId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#reserved.delete(runId);
    };
  }

  deregisterRetained(
    runId: string,
    retainMs = ENDED_RUN_RETENTION_MS,
  ): void {
    const run = this.#runs.get(runId);
    this.deregister(runId);
    // a parked run goes on in the next process, so nothing here ends it
    if (run === undefined || run.buffer.parked || retainMs <= 0) return;
    const expiry = setTimeout(() => this.#ended.delete(runId), retainMs);
    Deno.unrefTimer(expiry);
    this.#ended.set(runId, { run, expiry });
    this.#trimEnded();
  }

  #trimEnded(): void {
    let events = 0;
    for (const { run } of this.#ended.values()) events += run.buffer.length;
    for (const [runId, { run }] of this.#ended) {
      if (events <= MAX_ENDED_RUN_EVENTS || this.#ended.size === 1) return;
      this.#forgetEnded(runId);
      events -= run.buffer.length;
    }
  }

  // an expiry left running would delete a later ended run of the same id
  #forgetEnded(runId: string): void {
    const ended = this.#ended.get(runId);
    if (ended === undefined) return;
    clearTimeout(ended.expiry);
    this.#ended.delete(runId);
  }

  deregister(runId: string): void {
    this.#runs.delete(runId);
    for (const [childId, parentId] of this.#nested) {
      if (parentId === runId) this.#nested.delete(childId);
    }
    const timer = this.#timers.get(runId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(runId);
    }
  }

  rekey(oldId: string, newId: string): boolean {
    const run = this.#runs.get(oldId);
    if (!run) return false;
    if (this.#runs.has(newId)) return false;
    this.#runs.delete(oldId);
    this.#runs.set(newId, { ...run, runId: newId });
    this.#forgetEnded(newId);
    for (const [childId, parentId] of this.#nested) {
      if (parentId === oldId) this.#nested.set(childId, newId);
    }
    const timer = this.#timers.get(oldId);
    if (timer !== undefined) {
      this.#timers.delete(oldId);
      this.#timers.set(newId, timer);
    }
    return true;
  }

  get(runId: string): ActiveRun | undefined {
    return this.#runs.get(runId);
  }

  addNestedRun(parentId: string, childId: string): void {
    if (!this.#runs.has(parentId) || this.#runs.has(childId)) return;
    this.#nested.set(childId, parentId);
  }

  findForAttach(runId: string): ActiveRun | undefined {
    const run = this.#runs.get(runId);
    if (run) return run;
    const parentId = this.#nested.get(runId);
    if (parentId !== undefined) return this.#runs.get(parentId);
    return this.#ended.get(runId)?.run;
  }

  cancel(runId: string, reason = "cancelled by user"): boolean {
    const run = this.#runs.get(runId);
    if (!run) return false;
    this.#abort(run, reason);
    return true;
  }

  cancelAll(typeFilter?: string, reason = "cancelled by user"): number {
    let count = 0;
    for (const run of this.#runs.values()) {
      if (typeFilter && !matchesTypeFilter(run.kind, typeFilter)) continue;
      this.#abort(run, reason);
      count++;
    }
    return count;
  }

  list(): ReadonlyArray<ActiveRun> {
    return [...this.#runs.values()];
  }

  get size(): number {
    return this.#runs.size;
  }

  /**
   * stops new registrations so a run started after shutdown began is refused
   * rather than left running on a dead instance
   */
  beginDraining(): void {
    this.#draining = true;
  }

  get draining(): boolean {
    return this.#draining;
  }

  async drainAll(timeoutMs = 30_000): Promise<void> {
    this.beginDraining();
    const runs = [...this.#runs.values()];
    // cancel records are bounded by their own deadline and ride the same race
    const completions: Promise<void>[] = runs.map((r) => r.completion);
    if (this.#cancelIntents !== undefined) {
      completions.push(this.#cancelIntents.settled());
    }
    if (completions.length === 0) return;

    if (timeoutMs <= 0) {
      await Promise.allSettled(completions);
      return;
    }

    await Promise.race([
      Promise.allSettled(completions),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  #countForPrincipal(effectivePrincipalId: string): number {
    let count = 0;
    for (const run of this.#runs.values()) {
      const p = run.principalId ?? ANONYMOUS_PRINCIPAL;
      if (p === effectivePrincipalId) count++;
    }
    return count;
  }
}

function matchesTypeFilter(kind: RunKind, filter: string): boolean {
  if (kind === filter) return true;
  if (filter === "workflow-run" && kind === "workflow-resume") return true;
  return false;
}
