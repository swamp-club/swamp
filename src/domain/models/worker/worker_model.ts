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

import { z } from "zod";
import { ModelType } from "../model_type.ts";
import {
  OrchestratorOwnerSchema,
  RecordOwnerField,
} from "./orchestrator_owner.ts";
import {
  defineModel,
  type MethodContext,
  type MethodResult,
  type ModelDefinition,
} from "../model.ts";

export const WORKER_MODEL_TYPE = ModelType.create("swamp/worker");

export const WorkerStatusSchema = z.enum([
  "idle",
  "busy",
  "disconnected",
  "unverified",
  "draining",
]);

export type WorkerStatus = z.infer<typeof WorkerStatusSchema>;

export const WorkerStateSchema = z.object({
  name: z.string().describe("Pool-addressable worker name (the token name)"),
  instanceUuid: z.string().describe("Per-instance UUID bound at enrollment"),
  tokenName: z.string().describe("Enrollment token that admitted this worker"),
  status: WorkerStatusSchema,
  labels: z.record(z.string(), z.string()).describe("Scheduling selectors"),
  platform: z.string(),
  arch: z.string(),
  swampVersion: z.string(),
  protocolVersion: z.number().int(),
  enrolledAt: z.string().datetime(),
  tokenCreatedAt: z.string().datetime().optional().describe(
    "Mint (createdAt) of the enrollment token this worker is bound to",
  ),
  lastSeenAt: z.string().datetime(),
  disconnectedAt: z.string().datetime().optional(),
  capacity: z.number().int().min(1).default(1).describe(
    "Maximum concurrent dispatch slots advertised at enrollment",
  ),
  activeDispatchIds: z.array(z.string()).default([]).describe(
    "Dispatches currently in flight on this worker",
  ),
  eventSources: z.array(z.string()).optional().describe(
    "Names of the event sources running on this worker; absent for none",
  ),
  currentDispatchId: z.string().nullable().optional().describe(
    "Deprecated: migration fallback from pre-4b single-dispatch state",
  ),
  verifyFailureReason: z.string().optional().describe(
    "Why the enrollment verification probe failed (present only when status is 'unverified')",
  ),
  owner: RecordOwnerField,
});

export type WorkerState = z.infer<typeof WorkerStateSchema>;

export const WORKER_STATE_DATA_NAME = "state-main";

export function parseStoredWorkerState(
  definitionName: string,
  raw: Record<string, unknown> | null,
): WorkerState {
  if (raw === null) {
    throw new Error(
      `Worker '${definitionName}' has no recorded state — enroll first`,
    );
  }
  return WorkerStateSchema.parse(raw);
}

export function workerDefinitionName(workerName: string): string {
  return `worker-${workerName}`;
}

export const WorkerEnrollmentSchema = z.object({
  instanceUuid: z.string().min(1),
  tokenName: z.string().min(1),
  workerName: z.string().min(1).optional(),
  labels: z.record(z.string(), z.string()).default({}),
  platform: z.string(),
  arch: z.string(),
  swampVersion: z.string(),
  protocolVersion: z.number().int(),
  capacity: z.number().int().min(1).default(1),
  status: z.enum(["idle", "unverified"]).optional(),
  tokenCreatedAt: z.string().datetime().optional(),
  owner: OrchestratorOwnerSchema.optional(),
});

export type WorkerEnrollment = z.input<typeof WorkerEnrollmentSchema>;

export function enrolledWorkerState(
  enrollment: WorkerEnrollment,
  at: Date,
): WorkerState {
  const args = WorkerEnrollmentSchema.parse(enrollment);
  const now = at.toISOString();
  return {
    name: args.workerName ?? args.tokenName,
    instanceUuid: args.instanceUuid,
    tokenName: args.tokenName,
    status: args.status ?? "idle",
    labels: args.labels,
    platform: args.platform,
    arch: args.arch,
    swampVersion: args.swampVersion,
    protocolVersion: args.protocolVersion,
    enrolledAt: now,
    ...(args.tokenCreatedAt !== undefined
      ? { tokenCreatedAt: args.tokenCreatedAt }
      : {}),
    lastSeenAt: now,
    capacity: args.capacity,
    activeDispatchIds: [],
    ...(args.owner !== undefined ? { owner: args.owner } : {}),
  };
}

async function enroll(
  args: WorkerEnrollment,
  context: MethodContext,
): Promise<MethodResult> {
  const handle = await context.writeResource!(
    "state",
    WORKER_STATE_DATA_NAME,
    enrolledWorkerState(args, new Date()),
  );
  return { dataHandles: [handle] };
}

export const SetStatusArgsSchema = z.object({
  status: WorkerStatusSchema,
  dispatchId: z.string().optional(),
  activeDispatchIds: z.array(z.string()).optional(),
  eventSources: z.array(z.string()).optional(),
  verifyFailureReason: z.string().optional(),
  tokenCreatedAt: z.string().datetime().optional(),
  owner: OrchestratorOwnerSchema.optional(),
});

export type SetStatusArgs = z.infer<typeof SetStatusArgsSchema>;

// the set_status method and serve's WorkerStatusLedger both apply this, so their records match
export function nextWorkerState(
  current: WorkerState,
  args: SetStatusArgs,
  now: Date,
): WorkerState {
  const at = now.toISOString();
  const dispatchIds = args.activeDispatchIds ?? current.activeDispatchIds ?? [];
  const eventSources = args.eventSources ?? current.eventSources ?? [];
  return {
    ...current,
    status: args.status,
    lastSeenAt: at,
    activeDispatchIds: args.status === "idle" || args.status === "disconnected"
      ? []
      : dispatchIds,
    // an idle worker keeps them: a source takes no dispatch slot
    eventSources: args.status === "disconnected" || eventSources.length === 0
      ? undefined
      : eventSources,
    ...(args.status === "disconnected" ? { disconnectedAt: at } : {}),
    ...(args.tokenCreatedAt !== undefined
      ? { tokenCreatedAt: args.tokenCreatedAt }
      : {}),
    ...(args.owner !== undefined ? { owner: args.owner } : {}),
    verifyFailureReason: args.status === "unverified"
      ? args.verifyFailureReason
      : undefined,
  };
}

export type StatusWriteBase =
  | { kind: "write"; base: WorkerState }
  | { kind: "skip" };

/**
 * the state a status change applies to: a serve holding the connection owns the
 * record, so it rebuilds one that is missing or another instance's, and never
 * stamps a newer enrollment's record draining or disconnected
 */
export function statusWriteBase(
  definitionName: string,
  stored: Record<string, unknown> | null,
  args: SetStatusArgs,
  live: WorkerEnrollment | undefined,
  now: Date,
  storedOwnerAlive = true,
): StatusWriteBase {
  if (live === undefined) {
    return {
      kind: "write",
      base: parseStoredWorkerState(definitionName, stored),
    };
  }
  const parsed = stored === null ? null : WorkerStateSchema.safeParse(stored);
  const current = parsed?.success === true ? parsed.data : null;
  const sameInstance = current !== null &&
    current.instanceUuid === live.instanceUuid;
  if (args.status === "disconnected" || args.status === "draining") {
    // a worker process that moved to another serve keeps its instance
    const sameOwner = current?.owner === undefined ||
      live.owner === undefined ||
      current.owner.instanceId === live.owner.instanceId;
    return sameInstance && sameOwner
      ? { kind: "write", base: current }
      : { kind: "skip" };
  }
  if (sameInstance) return { kind: "write", base: current };
  // another serve's live worker of the same name keeps its record
  if (current !== null && storedOwnerAlive && liveElsewhere(current, live)) {
    return { kind: "skip" };
  }
  return { kind: "write", base: enrolledWorkerState(live, now) };
}

function ownedElsewhere(current: WorkerState, live: WorkerEnrollment): boolean {
  return current.owner !== undefined && live.owner !== undefined &&
    current.owner.instanceId !== live.owner.instanceId;
}

function liveElsewhere(current: WorkerState, live: WorkerEnrollment): boolean {
  return current.status !== "disconnected" && current.status !== "draining" &&
    ownedElsewhere(current, live);
}

export type ReassertDecision = "rewrite" | "keep" | "live_elsewhere";

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  const names = new Set(a);
  return names.size === new Set(b).size && b.every((name) => names.has(name));
}

/**
 * whether a serve holding a worker's connection rewrites its stored record: not
 * when another serve owns a live instance of the name, so two serves holding
 * one name never take turns overwriting it
 */
export function reassertDecision(
  stored: WorkerState | null,
  live: WorkerEnrollment,
  storedOwnerAlive = true,
  liveSources?: readonly string[],
): ReassertDecision {
  if (stored === null) return "rewrite";
  if (stored.instanceUuid === live.instanceUuid) {
    if (stored.status === "disconnected") return "rewrite";
    // a dead serve the worker left can still own it; this serve's departure would skip such a record
    if (ownedElsewhere(stored, live)) {
      return storedOwnerAlive ? "keep" : "rewrite";
    }
    // an idle worker's record may see no other write
    return liveSources === undefined ||
        sameNames(stored.eventSources ?? [], liveSources)
      ? "keep"
      : "rewrite";
  }
  // a record a dead serve left says nothing about a live worker
  return storedOwnerAlive && liveElsewhere(stored, live)
    ? "live_elsewhere"
    : "rewrite";
}

async function setStatus(
  args: SetStatusArgs,
  context: MethodContext,
): Promise<MethodResult> {
  const current = parseStoredWorkerState(
    context.definition.name,
    await context.readResource!(WORKER_STATE_DATA_NAME),
  );
  const state = nextWorkerState(current, args, new Date());
  const handle = await context.writeResource!(
    "state",
    WORKER_STATE_DATA_NAME,
    state,
  );
  return { dataHandles: [handle] };
}

export const workerModel: ModelDefinition = defineModel({
  type: WORKER_MODEL_TYPE,
  version: "2026.07.06.1",
  resources: {
    "state": {
      description:
        "Worker pool membership and status (enrollment, labels, load)",
      schema: WorkerStateSchema,
      lifetime: "infinite",
      // Status flips on every dispatch; keep a bounded recent history so
      // control-plane churn cannot grow the datastore without bound.
      garbageCollection: 20,
    },
  },
  methods: {
    enroll: {
      description: "Record a worker's admission into the pool",
      kind: "create",
      arguments: WorkerEnrollmentSchema,
      execute: enroll,
    },
    set_status: {
      description:
        "Record a worker status change (idle/busy/disconnected/unverified/draining)",
      kind: "update",
      arguments: SetStatusArgsSchema,
      execute: setStatus,
      // serve writes status via WorkerStatusLedger; this bounds direct runs and its fallback
      outputLifetime: "1d",
    },
  },
});
