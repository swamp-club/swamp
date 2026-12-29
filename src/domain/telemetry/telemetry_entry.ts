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

import {
  createTelemetryId,
  generateTelemetryId,
  type TelemetryId,
} from "./telemetry_id.ts";
import {
  type CommandInvocation,
  type CommandInvocationData,
  commandInvocationToData,
  createCommandInvocation,
} from "./command_invocation.ts";
import {
  type InvocationResult,
  type InvocationResultData,
  invocationResultFromData,
  invocationResultToData,
} from "./invocation_result.ts";
import {
  type InvocationContext,
  type InvocationContextData,
  invocationContextFromData,
  invocationContextToData,
} from "./invocation_context.ts";
import {
  type WorkflowContext,
  type WorkflowContextData,
  workflowContextFromData,
  workflowContextToData,
} from "./workflow_context.ts";
import {
  isWorkflowTriggerSource,
  type WorkflowTriggerSource,
} from "./trigger_source.ts";

/** what serve knows about a request; each field is absent when unknown */
export interface ServeEventFields {
  /** a client kind, never an integration's id */
  readonly client?: string;
  readonly integrationId?: string;
  readonly serveCollectives?: readonly string[];
  readonly cancelledCount?: number;
}

function serveEventFieldsFromData(
  data: Partial<Record<keyof ServeEventFields, unknown>>,
): ServeEventFields | undefined {
  const fields: {
    client?: string;
    integrationId?: string;
    serveCollectives?: string[];
    cancelledCount?: number;
  } = {};
  if (typeof data.client === "string" && data.client) {
    fields.client = data.client;
  }
  if (typeof data.integrationId === "string" && data.integrationId) {
    fields.integrationId = data.integrationId;
  }
  if (
    Array.isArray(data.serveCollectives) &&
    data.serveCollectives.length > 0 &&
    data.serveCollectives.every((slug) => typeof slug === "string")
  ) {
    fields.serveCollectives = [...data.serveCollectives];
  }
  if (
    typeof data.cancelledCount === "number" &&
    Number.isInteger(data.cancelledCount) && data.cancelledCount >= 0
  ) {
    fields.cancelledCount = data.cancelledCount;
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

export interface CreateTelemetryEntryProps extends ServeEventFields {
  id?: string;
  invocation: CommandInvocationData;
  result: InvocationResultData;
  startedAt: Date;
  completedAt: Date;
  swampVersion: string;
  denoVersion: string;
  platform: string;
  invocationContext?: InvocationContextData;
  parentInvocationId?: string;
  workflowContext?: WorkflowContextData;
  triggerSource?: WorkflowTriggerSource;
  initiatedBy?: string;
  /** the entry is only ever flushed to this endpoint */
  endpoint?: string;
  repoId?: string;
  distinctId?: string;
  /** normalized */
  modelType?: string;
}

/**
 * context, parent, workflow and trigger fields are optional so older spooled
 * entries still decode
 */
export interface TelemetryEntryData {
  id: string;
  invocation: CommandInvocationData;
  result: InvocationResultData;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  swampVersion: string;
  denoVersion: string;
  platform: string;
  invocationContext?: InvocationContextData;
  parentInvocationId?: string;
  workflowContext?: WorkflowContextData;
  triggerSource?: WorkflowTriggerSource;
  initiatedBy?: string;
  /** the entry is only ever flushed to this endpoint */
  endpoint?: string;
  /** who ran it, recorded with the entry; absent on older spooled entries */
  repoId?: string;
  distinctId?: string;
  client?: string;
  integrationId?: string;
  serveCollectives?: string[];
  cancelledCount?: number;
  modelType?: string;
}

export class TelemetryEntry {
  private constructor(
    readonly id: TelemetryId,
    readonly invocation: CommandInvocation,
    readonly result: InvocationResult,
    readonly startedAt: Date,
    readonly completedAt: Date,
    readonly durationMs: number,
    readonly swampVersion: string,
    readonly denoVersion: string,
    readonly platform: string,
    readonly invocationContext?: InvocationContext,
    readonly parentInvocationId?: TelemetryId,
    readonly workflowContext?: WorkflowContext,
    readonly triggerSource?: WorkflowTriggerSource,
    readonly initiatedBy?: string,
    readonly endpoint?: string,
    readonly repoId?: string,
    readonly distinctId?: string,
    readonly serveFields?: ServeEventFields,
    readonly modelType?: string,
  ) {}

  static create(props: CreateTelemetryEntryProps): TelemetryEntry {
    const id = props.id ? createTelemetryId(props.id) : generateTelemetryId();
    const durationMs = props.completedAt.getTime() - props.startedAt.getTime();

    return new TelemetryEntry(
      id,
      createCommandInvocation(props.invocation),
      invocationResultFromData(props.result),
      props.startedAt,
      props.completedAt,
      durationMs,
      props.swampVersion,
      props.denoVersion,
      props.platform,
      props.invocationContext
        ? invocationContextFromData(props.invocationContext)
        : undefined,
      props.parentInvocationId
        ? createTelemetryId(props.parentInvocationId)
        : undefined,
      props.workflowContext
        ? workflowContextFromData(props.workflowContext)
        : undefined,
      props.triggerSource,
      props.initiatedBy,
      props.endpoint,
      props.repoId,
      props.distinctId,
      serveEventFieldsFromData(props),
      props.modelType,
    );
  }

  static fromData(data: TelemetryEntryData): TelemetryEntry {
    return new TelemetryEntry(
      createTelemetryId(data.id),
      createCommandInvocation(data.invocation),
      invocationResultFromData(data.result),
      new Date(data.startedAt),
      new Date(data.completedAt),
      data.durationMs,
      data.swampVersion,
      data.denoVersion,
      data.platform,
      data.invocationContext
        ? invocationContextFromData(data.invocationContext)
        : undefined,
      data.parentInvocationId
        ? createTelemetryId(data.parentInvocationId)
        : undefined,
      data.workflowContext
        ? workflowContextFromData(data.workflowContext)
        : undefined,
      isWorkflowTriggerSource(data.triggerSource)
        ? data.triggerSource
        : undefined,
      data.initiatedBy,
      typeof data.endpoint === "string" ? data.endpoint : undefined,
      typeof data.repoId === "string" ? data.repoId : undefined,
      typeof data.distinctId === "string" ? data.distinctId : undefined,
      serveEventFieldsFromData(data),
      typeof data.modelType === "string" ? data.modelType : undefined,
    );
  }

  /** an entry with no endpoint stamp may be sent anywhere */
  isFlushableTo(endpoint: string): boolean {
    return this.endpoint === undefined || this.endpoint === endpoint;
  }

  toData(): TelemetryEntryData {
    const data: TelemetryEntryData = {
      id: this.id,
      invocation: commandInvocationToData(this.invocation),
      result: invocationResultToData(this.result),
      startedAt: this.startedAt.toISOString(),
      completedAt: this.completedAt.toISOString(),
      durationMs: this.durationMs,
      swampVersion: this.swampVersion,
      denoVersion: this.denoVersion,
      platform: this.platform,
    };
    if (this.invocationContext) {
      data.invocationContext = invocationContextToData(this.invocationContext);
    }
    if (this.parentInvocationId) {
      data.parentInvocationId = this.parentInvocationId;
    }
    if (this.workflowContext) {
      data.workflowContext = workflowContextToData(this.workflowContext);
    }
    if (this.triggerSource) {
      data.triggerSource = this.triggerSource;
    }
    if (this.initiatedBy) {
      data.initiatedBy = this.initiatedBy;
    }
    if (this.endpoint) {
      data.endpoint = this.endpoint;
    }
    if (this.repoId) {
      data.repoId = this.repoId;
    }
    if (this.distinctId) {
      data.distinctId = this.distinctId;
    }
    if (this.modelType) {
      data.modelType = this.modelType;
    }
    const serve = this.serveFields;
    if (serve?.client) data.client = serve.client;
    if (serve?.integrationId) data.integrationId = serve.integrationId;
    if (serve?.serveCollectives) {
      data.serveCollectives = [...serve.serveCollectives];
    }
    if (serve?.cancelledCount !== undefined) {
      data.cancelledCount = serve.cancelledCount;
    }
    return data;
  }
}
