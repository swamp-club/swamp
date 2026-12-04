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

import type { ComponentHealth } from "./component_health_checker.ts";
import type { WorkerSnapshot } from "./worker_gateway.ts";

export interface WorkerRequirement {
  readonly remoteOnly: boolean;
  readonly minWorkers: number | undefined;
}

export interface WorkerReadiness {
  readonly placeable: number;
  readonly required: number;
  readonly met: boolean;
}

export type WorkerState = Pick<WorkerSnapshot, "connected" | "status">;

export const WORKERS_COMPONENT = "workers";
export const TOO_FEW_WORKERS = "too_few_workers";
export const WORKER_PROBE_PATH = "/ready/workers";
/** an unauthenticated probe must not hold a follower open on a stalled leader */
export const LEADER_PROBE_TIMEOUT_MS = 5_000;

// unverified and draining workers take no new step
function placeable(worker: WorkerState): boolean {
  return worker.connected &&
    (worker.status === "idle" || worker.status === "busy");
}

/** undefined when the serve can run steps without any worker */
export function assessWorkerReadiness(
  workers: readonly WorkerState[],
  requirement: WorkerRequirement,
): WorkerReadiness | undefined {
  const required = requirement.minWorkers ??
    (requirement.remoteOnly ? 1 : undefined);
  if (required === undefined) return undefined;
  const count = workers.filter(placeable).length;
  return { placeable: count, required, met: count >= required };
}

export function workersComponent(readiness: WorkerReadiness): ComponentHealth {
  return {
    name: WORKERS_COMPONENT,
    healthy: readiness.met,
    message:
      `${readiness.placeable} can take a step, ${readiness.required} required`,
    latencyMs: 0,
  };
}

export interface WorkerProbeDeps {
  readonly instanceId: string;
  minWorkers(): number | undefined;
  workers(): readonly WorkerState[];
  /** /ready's refusal, or undefined when /ready would answer 200 */
  unready(): Promise<Response | undefined>;
  /** set on a team follower, whose workers are relayed to the leader's pool */
  readonly forwardToLeader?: (req: Request) => Promise<Response>;
  readonly leaderTimeoutMs?: number;
}

/**
 * GET /ready/workers, served only while min-workers is set. The body names no
 * count: the probe answers anyone.
 */
export async function workerReadinessProbe(
  req: Request,
  deps: WorkerProbeDeps,
): Promise<Response> {
  const minWorkers = deps.minWorkers();
  if (minWorkers === undefined) {
    return new Response("Not found", { status: 404 });
  }
  const unready = await deps.unready();
  if (unready !== undefined) return unready;
  if (deps.forwardToLeader !== undefined) {
    return await leaderVerdict(req, deps.forwardToLeader, deps);
  }
  const readiness = assessWorkerReadiness(deps.workers(), {
    remoteOnly: false,
    minWorkers,
  });
  return readiness?.met === true
    ? Response.json({ status: "ready", instanceId: deps.instanceId })
    : tooFewWorkers(deps.instanceId);
}

function tooFewWorkers(instanceId: string): Response {
  return Response.json(
    { status: TOO_FEW_WORKERS, instanceId },
    { status: 503 },
  );
}

// only a 200 the leader gave passes; this node cannot vouch for anything else
async function leaderVerdict(
  req: Request,
  forward: (req: Request) => Promise<Response>,
  deps: WorkerProbeDeps,
): Promise<Response> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(),
    deps.leaderTimeoutMs ?? LEADER_PROBE_TIMEOUT_MS,
  );
  try {
    const reply = await forward(
      new Request(req, {
        signal: AbortSignal.any([req.signal, deadline.signal]),
      }),
    );
    const body = await reply.text();
    if (reply.status !== 200) return tooFewWorkers(deps.instanceId);
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch {
    return tooFewWorkers(deps.instanceId);
  } finally {
    clearTimeout(timer);
  }
}
