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

import type { TriggerType } from "./model_output.ts";

export const STALE_TTL_MS = 90_000;

export const RunKinds = ["model_method", "workflow"] as const;
export type RunKind = typeof RunKinds[number];

export const ActiveRunStatuses = [
  "running",
  "completed",
  "failed",
  "cancelled",
  "suspended",
  "interrupted",
] as const;
export type ActiveRunStatus = typeof ActiveRunStatuses[number];

/**
 * where a row's owner ran, as seen from the asking process: only a pid from
 * "here" can be looked up in the local process table
 */
export type OwnerPlacement = "here" | "other_namespace" | "other_host";

export interface ProcessHost {
  readonly hostname: string;
  /** processHostIdentity(): the hostname and, on Linux, the pid namespace */
  readonly hostIdentity: string;
  /** whether the process with this pid and start time is, or was, seen here */
  ranHere?(pid: number, startTime: string): boolean;
}

/** the hostname part is left out: a machine can be renamed under a process */
function pidNamespaceOf(hostIdentity: string | null): string | undefined {
  const at = hostIdentity?.lastIndexOf("#") ?? -1;
  return at === -1 ? undefined : hostIdentity!.slice(at + 1);
}

export interface ActiveRunData {
  readonly id: string;
  readonly runKind: RunKind;
  readonly modelType: string | null;
  /**
   * absent on workflow rows and on method rows registered before the tracker
   * recorded it
   */
  readonly definitionId?: string | null;
  readonly methodName: string | null;
  readonly workflowName: string | null;
  readonly pid: number;
  readonly hostname: string;
  readonly startedAt: string;
  readonly heartbeatAt: string;
  readonly status: ActiveRunStatus;
  readonly initiatedBy?: string | null;
  readonly instanceId?: string;
  /** read from the tracker only; never written by toData */
  readonly settled?: boolean;
  /** read from the tracker only; never written by toData */
  readonly cancelReason?: string | null;
  /** read from the tracker only; stamped from the process that registers the row */
  readonly hostIdentity?: string | null;
  /** read from the tracker only; the registering process's start time, as processStateOf reports it */
  readonly ownerStartTime?: string | null;
  /** read from the tracker only: the interruption serve continued it from */
  readonly autoContinuedFrom?: string | null;
  /** absent on workflow rows and on rows an older swamp registered */
  readonly triggeredBy?: string | null;
}

export class ActiveRun {
  private _status: ActiveRunStatus;
  private _heartbeatAt: Date;

  readonly id: string;
  readonly runKind: RunKind;
  readonly modelType: string | null;
  readonly definitionId: string | null;
  readonly methodName: string | null;
  readonly workflowName: string | null;
  readonly pid: number;
  readonly hostname: string;
  readonly startedAt: Date;
  readonly initiatedBy: string | null;
  readonly instanceId: string | undefined;
  readonly settled: boolean;
  readonly cancelReason: string | null;
  readonly hostIdentity: string | null;
  readonly ownerStartTime: string | null;
  readonly autoContinuedFrom: string | null;
  readonly triggeredBy: string | null;

  private constructor(data: ActiveRunData) {
    this.id = data.id;
    this.runKind = data.runKind;
    this.modelType = data.modelType;
    this.definitionId = data.definitionId ?? null;
    this.methodName = data.methodName;
    this.workflowName = data.workflowName;
    this.pid = data.pid;
    this.hostname = data.hostname;
    this.startedAt = new Date(data.startedAt);
    this._heartbeatAt = new Date(data.heartbeatAt);
    this._status = data.status;
    this.initiatedBy = data.initiatedBy ?? null;
    this.instanceId = data.instanceId;
    this.settled = data.settled ?? false;
    this.cancelReason = data.cancelReason ?? null;
    this.hostIdentity = data.hostIdentity ?? null;
    this.ownerStartTime = data.ownerStartTime ?? null;
    this.autoContinuedFrom = data.autoContinuedFrom ?? null;
    this.triggeredBy = data.triggeredBy ?? null;
  }

  get status(): ActiveRunStatus {
    return this._status;
  }

  /** the reason recorded only for a run that ended interrupted */
  get interruptReason(): string | null {
    return this._status === "interrupted" ? this.cancelReason : null;
  }

  get heartbeatAt(): Date {
    return this._heartbeatAt;
  }

  /**
   * Whether a `swamp serve` instance owns this run. Its pid is then the serve
   * process itself, which a CLI cancel must never signal.
   */
  get isServeOwned(): boolean {
    return this.instanceId !== undefined;
  }

  /**
   * containers can share a hostname but not pids; a row that names no pid
   * namespace (an older swamp, or not Linux) is placed by hostname alone, unless
   * its process is seen here: a machine can be renamed while it runs
   */
  placementFrom(from: ProcessHost): OwnerPlacement {
    if (this.hostname !== from.hostname) {
      return this.ownerStartTime !== null &&
          from.ranHere?.(this.pid, this.ownerStartTime) === true
        ? "here"
        : "other_host";
    }
    const namespace = pidNamespaceOf(this.hostIdentity);
    return namespace === undefined ||
        namespace === pidNamespaceOf(from.hostIdentity)
      ? "here"
      : "other_namespace";
  }

  /** a side that is no serve instance is never another instance */
  isOtherInstanceThan(instanceId: string | undefined): boolean {
    return instanceId !== undefined && this.instanceId !== undefined &&
      this.instanceId !== instanceId;
  }

  /** one process owns both rows: a pid alone repeats across pid namespaces */
  sharesOwnerWith(other: ActiveRun): boolean {
    return this.pid === other.pid && this.hostname === other.hostname &&
      pidNamespaceOf(this.hostIdentity) === pidNamespaceOf(other.hostIdentity);
  }

  static createModelMethodRun(opts: {
    id: string;
    modelType: string;
    definitionId: string;
    methodName: string;
    pid: number;
    hostname: string;
    initiatedBy?: string;
    instanceId?: string;
    triggeredBy?: TriggerType;
  }): ActiveRun {
    const now = new Date().toISOString();
    return new ActiveRun({
      id: opts.id,
      runKind: "model_method",
      triggeredBy: opts.triggeredBy ?? null,
      modelType: opts.modelType,
      definitionId: opts.definitionId,
      methodName: opts.methodName,
      workflowName: null,
      pid: opts.pid,
      hostname: opts.hostname,
      startedAt: now,
      heartbeatAt: now,
      status: "running",
      initiatedBy: opts.initiatedBy ?? null,
      instanceId: opts.instanceId,
    });
  }

  static createWorkflowRun(opts: {
    id: string;
    workflowName: string;
    pid: number;
    hostname: string;
    initiatedBy?: string;
    instanceId?: string;
  }): ActiveRun {
    const now = new Date().toISOString();
    return new ActiveRun({
      id: opts.id,
      runKind: "workflow",
      modelType: null,
      methodName: null,
      workflowName: opts.workflowName,
      pid: opts.pid,
      hostname: opts.hostname,
      startedAt: now,
      heartbeatAt: now,
      status: "running",
      initiatedBy: opts.initiatedBy ?? null,
      instanceId: opts.instanceId,
    });
  }

  static fromData(data: ActiveRunData): ActiveRun {
    return new ActiveRun(data);
  }

  toData(): ActiveRunData {
    return {
      id: this.id,
      runKind: this.runKind,
      modelType: this.modelType,
      definitionId: this.definitionId,
      methodName: this.methodName,
      workflowName: this.workflowName,
      pid: this.pid,
      hostname: this.hostname,
      startedAt: this.startedAt.toISOString(),
      heartbeatAt: this._heartbeatAt.toISOString(),
      status: this._status,
      initiatedBy: this.initiatedBy,
      instanceId: this.instanceId,
      triggeredBy: this.triggeredBy,
    };
  }

  recordHeartbeat(): void {
    if (this._status !== "running") {
      throw new Error(
        `Cannot heartbeat a run in status '${this._status}'`,
      );
    }
    this._heartbeatAt = new Date();
  }

  markCompleted(): void {
    if (this._status !== "running") {
      throw new Error(
        `Cannot mark run as completed from status '${this._status}'`,
      );
    }
    this._status = "completed";
  }

  markFailed(): void {
    if (this._status !== "running") {
      throw new Error(
        `Cannot mark run as failed from status '${this._status}'`,
      );
    }
    this._status = "failed";
  }

  markCancelled(): void {
    if (this._status !== "running") {
      throw new Error(
        `Cannot mark run as cancelled from status '${this._status}'`,
      );
    }
    this._status = "cancelled";
  }

  isStale(ttlMs: number): boolean {
    return this._status === "running" && this.heartbeatExpired(ttlMs);
  }

  /** whatever the status: the last heartbeat stays on a row that ended */
  heartbeatExpired(ttlMs: number, now: number = Date.now()): boolean {
    const heartbeatTime = this._heartbeatAt.getTime();
    if (isNaN(heartbeatTime)) return true;
    return now - heartbeatTime > ttlMs;
  }
}
