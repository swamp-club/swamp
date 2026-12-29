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
 * every function here does nothing unless the datastore replicates (a bucket
 * always does, a filesystem one only when the internal replica setting names
 * one)
 */

import { checkV3WriterLease } from "../v3_writer_lock.ts";
import { defaultLitestreamBinaryProvider } from "./litestream_binary_provider.ts";
import { unixLitestreamControl } from "./litestream_control_client.ts";
import { hostLitestreamProcesses } from "./litestream_processes.ts";
import {
  DEFAULT_REPLICATOR_TIMINGS,
  hostSupervisorCommand,
  LitestreamReplicator,
  type ReplicationHandle,
  type ReplicatorDeps,
} from "./litestream_replicator.ts";
import {
  defaultPrivateRoot,
  type SupervisorOwner,
} from "./replication_files.ts";

import { localProcess } from "../process_identity.ts";
import {
  v3BucketBindingAt,
  v3ReplicaFor,
  v3SnapshotIntervalFor,
} from "../v3_datastore_binding.ts";
import { stopAutoCheckpointAt } from "../sqlite_commit_store.ts";
import { withSpan } from "../../tracing/tracer.ts";
import { SERVE_REQUEST_SYNC_DEADLINE_MS } from "../serve_request_deadlines.ts";
import { processRuntimeSlot } from "../../runtime/process_runtime.ts";

export type { ReplicationHandle } from "./litestream_replicator.ts";

export const DEFAULT_SYNC_DEADLINE_MS = 60_000;

export const MAX_SYNC_DEADLINE_MS = 24 * 60 * 60 * 1000;

export { SERVE_REQUEST_SYNC_DEADLINE_MS } from "../serve_request_deadlines.ts";

export interface V3ClosingDeadline {
  remaining(capMs?: number): number;
}

interface ReplicationState {
  replicator?: LitestreamReplicator;
  testDeps?: Partial<ReplicatorDeps>;
  syncDeadlineMs?: number;
  requestSyncDeadlineMs?: number;
  closingDeadline?: V3ClosingDeadline;
  sidecarOwner?: SupervisorOwner;
}

const replication = processRuntimeSlot<ReplicationState>(() => ({}));

export function v3SyncDeadlineMs(): number {
  const state = replication();
  if (state.closingDeadline !== undefined) {
    // capped below what setTimeout can hold, past which it fires at once
    return Math.min(state.closingDeadline.remaining(), MAX_SYNC_DEADLINE_MS);
  }
  return state.syncDeadlineMs ?? DEFAULT_SYNC_DEADLINE_MS;
}

export function v3ClosingDeadline(): V3ClosingDeadline | undefined {
  return replication().closingDeadline;
}

export function v3RequestSyncDeadlineMs(): number {
  return replication().requestSyncDeadlineMs ?? SERVE_REQUEST_SYNC_DEADLINE_MS;
}

/**
 * serve calls it at shutdown with its one deadline, so the closing sync and the
 * writer lease release take what is left of it when each starts, not more
 */
export function setV3ClosingDeadline(
  deadline: V3ClosingDeadline | undefined,
): void {
  replication().closingDeadline = deadline;
}

/**
 * serve sets itself: a sidecar it starts stops once serve is gone, while one a
 * CLI command starts outlives it for the commands after
 */
export async function ownV3SidecarsFromThisProcess(): Promise<void> {
  const self = await localProcess();
  setV3SidecarOwner({ pid: self.pid, process: self.identity });
}

export function setV3SidecarOwner(owner: SupervisorOwner | undefined): void {
  replication().sidecarOwner = owner;
}

export function setV3ReplicationForTesting(
  deps: Partial<ReplicatorDeps> | undefined,
  options: {
    readonly syncDeadlineMs?: number;
    readonly requestSyncDeadlineMs?: number;
  } = {},
): void {
  const state = replication();
  state.testDeps = deps;
  state.replicator = undefined;
  state.syncDeadlineMs = options.syncDeadlineMs;
  state.requestSyncDeadlineMs = options.requestSyncDeadlineMs;
  state.closingDeadline = undefined;
  state.sidecarOwner = undefined;
}

export function v3Replicator(): LitestreamReplicator {
  return theReplicator();
}

/**
 * a copy's paths come from the same private root as the replicator, so the two
 * always agree
 */
export function v3PrivateRoot(): string {
  return replication().testDeps?.privateRoot ?? defaultPrivateRoot();
}

/**
 * its span says whether the binary was downloaded: a fresh swamp home pays that
 * on its first restore
 */
export function resolveV3LitestreamBinary(): Promise<string> {
  return withSpan("swamp.datastore.v3.litestream.binary", {}, async (span) => {
    const resolveBinary = replication().testDeps?.resolveBinary;
    if (resolveBinary !== undefined) return await resolveBinary();
    const resolved = await defaultLitestreamBinaryProvider().resolve();
    span.setAttribute("swamp.datastore.v3.binary_source", resolved.source);
    return resolved.path;
  });
}

function theReplicator(): LitestreamReplicator {
  const state = replication();
  state.replicator ??= new LitestreamReplicator({
    processes: hostLitestreamProcesses,
    control: unixLitestreamControl,
    async resolveBinary() {
      return (await defaultLitestreamBinaryProvider().resolve()).path;
    },
    supervisor: hostSupervisorCommand(),
    timings: DEFAULT_REPLICATOR_TIMINGS,
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    ...state.testDeps,
  });
  return state.replicator;
}

export async function acquireV3Replication(
  commitsDb: string,
  datastorePath: string,
  fence: number,
): Promise<ReplicationHandle | undefined> {
  const replica = v3ReplicaFor(datastorePath);
  if (replica === undefined) return undefined;
  const sidecarOwner = replication().sidecarOwner;
  // only the bridge's own replica ships; the internal test setting never does
  const own = v3BucketBindingAt(datastorePath)?.bridge;
  const bridge = own !== undefined && replica.type === "file" &&
      replica.path === own.localRoot
    ? own
    : undefined;
  // before any sidecar starts on the file, whichever path starts it
  stopAutoCheckpointAt(commitsDb);
  return await theReplicator().acquire({
    commitsDb,
    replica,
    fence,
    snapshotIntervalMs: v3SnapshotIntervalFor(datastorePath),
    // A writer that lost its lease reports nothing as replicated.
    assertLeaseCurrent: () => checkV3WriterLease(datastorePath),
    ...(sidecarOwner !== undefined ? { owner: sidecarOwner } : {}),
    ...(bridge !== undefined ? { bridge } : {}),
  });
}
