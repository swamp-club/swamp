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

import { unlockAndClose } from "../../persistence/unlock_and_close.ts";
import { basename, dirname, fromFileUrl, join } from "@std/path";
import { padFence } from "../../../domain/datastore_v3/writer_lease.ts";
import { normalizeTxid } from "../../../domain/datastore_v3/published_lineage.ts";
import { WriterFencedError } from "../../../domain/datastore_v3/writer_lease.ts";
import {
  decideLineage,
  replicaPathFor,
  type ReplicationLineage,
} from "../../../domain/datastore_v3/replication_lineage.ts";
import {
  decideSidecarAction,
  type LitestreamSyncResponse,
  type PresenceObservation,
  SIDECAR_IDLE_TIMEOUT_MS,
  type SidecarAction,
  syncCoverage,
  V3ReplicationError,
  V3ReplicationUnavailableError,
} from "../../../domain/datastore_v3/litestream_replication.ts";
import { markErrorPaths } from "../../../domain/errors.ts";
import { withSpan } from "../../tracing/tracer.ts";
import { helperProcessEnv } from "../../runtime/helper_process_env.ts";
import {
  type LitestreamControl,
  LitestreamControlError,
} from "./litestream_control_client.ts";
import {
  isLitestreamFor,
  isSupervisorFor,
  type LitestreamProcesses,
  type SupervisorLaunch,
} from "./litestream_processes.ts";
import {
  defaultPrivateRoot,
  ensurePrivateDir,
  ensureSharedDir,
  isMarkedForReplacement,
  litestreamReplicaPath,
  litestreamStateDirName,
  markForReplacement,
  type PresenceRecord,
  readCopyState,
  readLineage,
  readLitestreamStateOwner,
  readPresence,
  renderLitestreamConfig,
  renderLitestreamRestoreConfig,
  type ReplicationPaths,
  replicationPathsFor,
  sameSupervisorOwner,
  type SupervisorOwner,
  verifyTempFiles,
  verifyTempPath,
  writeBridgeVerification,
  writeLineage,
  writeLitestreamStateOwner,
} from "./replication_files.ts";
import { VERIFY_DEADLINE_MS } from "./replica_verifier.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { ReplicaBridgeError } from "./replica_bridge.ts";
import { replicaRootOf, type V3ReplicaSetting } from "./replica_setting.ts";
import {
  type LocalProcess,
  sameKernel,
} from "../../../domain/datastore_v3/process_liveness.ts";
import { hostnameOf, localProcess } from "../process_identity.ts";
import { supervisorArgs, touchUseLock } from "./replication_supervisor.ts";
import {
  readReplicaMaxTxid,
  type SnapshotListRequest,
} from "./replica_snapshot.ts";
import {
  restoreAndCheck,
  type RestoreAndCheckRequest,
  V3RestoredDatabaseCorruptError,
} from "./litestream_restorer.ts";
import type { LitestreamReplicaType } from "./sidecar_env.ts";

const logger = getSwampLogger(["datastore", "v3", "replication"]);

export interface ReplicatorTimings {
  readonly idleMs: number;
  readonly stopWaitMs: number;
  readonly tickMs: number;
  /**
   * longer than the stop wait, so a command arriving while an idle sidecar
   * stops gets the lock once it has gone, not a failure
   */
  readonly lockWaitMs: number;
  readonly startWaitMs: number;
  readonly probeMs: number;
  readonly pollMs: number;
  readonly verifyIntervalMs?: number;
  readonly bridgeFullVerifyIntervalMs?: number;
}

export const DEFAULT_REPLICATOR_TIMINGS: ReplicatorTimings = {
  idleMs: SIDECAR_IDLE_TIMEOUT_MS,
  stopWaitMs: 10_000,
  tickMs: 5_000,
  lockWaitMs: 20_000,
  startWaitMs: 15_000,
  probeMs: 2_000,
  pollMs: 50,
};

export interface SupervisorCommand {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  /** called at each launch: a replicator outlives a temp-dir clean in serve */
  readonly env?: () => Record<string, string>;
}

export interface ReplicatorDeps {
  readonly processes: LitestreamProcesses;
  readonly control: LitestreamControl;
  resolveBinary(): Promise<string>;
  readonly supervisor: SupervisorCommand;
  readonly timings: ReplicatorTimings;
  now(): number;
  sleep(ms: number): Promise<void>;
  readonly privateRoot?: string;
  readonly replicaReader?: ReplicaReader;
}

/** reads the replica in the bucket with no sidecar running */
export interface ReplicaReader {
  maxTxid(request: SnapshotListRequest): Promise<string | undefined>;
  restore(request: RestoreAndCheckRequest): Promise<unknown>;
}

const hostReplicaReader: ReplicaReader = {
  maxTxid: readReplicaMaxTxid,
  restore: restoreAndCheck,
};

export interface ReplicationRequest {
  readonly commitsDb: string;
  readonly replica: V3ReplicaSetting;
  readonly fence: number;
  /** a sidecar this request starts takes it; one found running keeps its own */
  readonly snapshotIntervalMs?: number;
  assertLeaseCurrent(): Promise<void>;
  /** a sidecar this request starts takes it; one found running keeps its own */
  readonly owner?: SupervisorOwner;
  /**
   * a file replica that core ships through the extension's storage: what the
   * sidecar wrote counts as replicated only once shipped
   */
  readonly bridge?: ReplicaShipper;
}

export interface ReplicaShipper {
  ship(fence: number, signal: AbortSignal): Promise<void>;
  /** undefined when every chunk the lineage names is in storage */
  missingChunks(
    fence: number,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  hydrateInto(fence: number, root: string, signal: AbortSignal): Promise<void>;
}

export const BRIDGE_FULL_VERIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BRIDGE_COMPLETENESS_INTERVAL_MS = 15 * 60 * 1000;

export interface SyncOptions {
  beforeLeaseCheck?(txid: string): Promise<void>;
  /**
   * gives the sync up as a definite failure: replica storage was found
   * unreachable; unlike a sidecar error answer, it does not mark the sidecar
   * for replacement
   */
  readonly signal?: AbortSignal;
}

export interface ReplicationHandle {
  readonly lineageFence: number;
  /**
   * forces one sync, runs beforeLeaseCheck with the replicated TXID, then
   * checks the writer lease, so what a writer publishes is visible before its
   * check passes
   */
  sync(
    deadlineMs: number,
    options?: SyncOptions,
  ): Promise<string>;
  /** passes only when readCursor of the restored replica reaches localCursor */
  confirmFromReplica(
    readCursor: (restored: string) => number | undefined,
    localCursor: number,
    deadlineMs: number,
    options?: SyncOptions,
  ): Promise<string>;
  probe(): Promise<boolean>;
  release(): Promise<void>;
}

export function sourceSupervisorCommand(): SupervisorCommand {
  const entry = fromFileUrl(
    new URL("./replication_supervisor_entry.ts", import.meta.url),
  );
  // The repo's import map, found from this file, since the supervisor runs
  // with its cwd outside the repo.
  const config = join(dirname(entry), "..", "..", "..", "..", "deno.json");
  return {
    command: Deno.execPath(),
    prefixArgs: ["run", "-A", "--config", config, entry],
  };
}

export function hostSupervisorCommand(): SupervisorCommand {
  const execPath = Deno.execPath();
  const command = /[\\/]deno(\.exe)?$/.test(execPath)
    ? sourceSupervisorCommand()
    : { command: execPath, prefixArgs: [] };
  // The whole live env, not only the temp variables: a launch with an env
  // clears the rest.
  return { ...command, env: () => helperProcessEnv(Deno.env.toObject()) };
}

/**
 * litestream keeps one local position per database, not per replica; a new
 * lineage resuming the old position fails to sync, so state from another
 * lineage is reset
 */
export async function resetForeignLitestreamState(
  paths: Pick<ReplicationPaths, "commitsDb" | "copy" | "litestreamState">,
  lineageFence: number,
): Promise<void> {
  const owner = await readLitestreamStateOwner(paths) ??
    (await readCopyState(paths))?.lineageFence;
  if (owner !== lineageFence) {
    try {
      await Deno.remove(
        join(
          dirname(paths.commitsDb),
          litestreamStateDirName(basename(paths.commitsDb)),
        ),
        { recursive: true },
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  await writeLitestreamStateOwner(paths, lineageFence);
}

export class LitestreamReplicator {
  readonly #held = new Map<string, HeldEntry>();
  readonly #acquiring = new Map<string, Promise<HeldEntry>>();

  constructor(private readonly deps: ReplicatorDeps) {}

  async acquire(request: ReplicationRequest): Promise<ReplicationHandle> {
    const paths = await replicationPathsFor(
      request.commitsDb,
      this.deps.privateRoot ?? defaultPrivateRoot(),
    );
    const key = paths.commitsDb;
    for (;;) {
      let entry = this.#held.get(key);
      // A held sidecar that stopped answering is not handed out again: the
      // entry is retired (its callers release it as they finish) and the
      // sidecar is found or made afresh.
      if (entry !== undefined && !await entry.handle.probe()) {
        if (this.#held.get(key) === entry) this.#held.delete(key);
        entry = undefined;
      }
      if (entry === undefined) {
        let acquiring = this.#acquiring.get(key);
        if (acquiring === undefined) {
          acquiring = this.#acquireNew(paths, request).then((handle) => {
            const made: HeldEntry = { handle, refs: 0 };
            this.#held.set(key, made);
            return made;
          }).finally(() => {
            this.#acquiring.delete(key);
          });
          this.#acquiring.set(key, acquiring);
        }
        entry = await acquiring;
      }
      // the last release may have retired the entry while this acquire waited;
      // its handle is released, so start over
      if (this.#held.get(key) !== entry) continue;
      const held = entry;
      held.refs++;
      return held.handle.view(() => this.#releaseShared(key, held));
    }
  }

  async #releaseShared(key: string, entry: HeldEntry): Promise<void> {
    entry.refs--;
    if (entry.refs > 0) return;
    if (this.#held.get(key) === entry) this.#held.delete(key);
    await entry.handle.release();
  }

  async #acquireNew(
    paths: ReplicationPaths,
    request: ReplicationRequest,
  ): Promise<SharedHandle> {
    await ensurePrivateDir(paths);
    if (await ensureSharedDir(paths) !== "own") {
      throw markErrorPaths(
        new V3ReplicationUnavailableError(
          `${paths.sharedDir} belongs to another user`,
        ),
        [paths.sharedDir],
      );
    }
    const lineage = await this.#lineage(paths, request);
    const replicaPath = litestreamReplicaPath(
      request.replica,
      replicaPathFor(request.replica.path, lineage.lineageFence),
    );
    const use = await Deno.open(paths.useLock, {
      read: true,
      write: true,
      create: true,
    });
    try {
      await this.#waitForLock(use, false, "the sidecar is busy stopping");
      const supervisorPid = await this.#findOrStart(
        paths,
        request.replica,
        lineage.lineageFence,
        replicaPath,
        use,
        request.owner,
        request.snapshotIntervalMs,
      );
      return new SharedHandle(
        paths,
        use,
        lineage.lineageFence,
        supervisorPid,
        this.deps,
        request.assertLeaseCurrent,
        request.replica.type,
        request.bridge,
      );
    } catch (error) {
      // A failed acquire records no use: retrying must not keep an old
      // sidecar from idling out.
      unlockAndClose(use);
      throw error;
    }
  }

  async #lineage(
    paths: ReplicationPaths,
    request: ReplicationRequest,
  ): Promise<ReplicationLineage> {
    const root = replicaRootOf(request.replica);
    const recorded = await readLineage(paths);
    if (
      recorded !== undefined && root.matches(recorded.replicaRoot) &&
      recorded.lastFence === request.fence
    ) {
      return recorded;
    }
    const decided = decideLineage(recorded, root, request.fence);
    if (decided.kind === "conflict") {
      throw markErrorPaths(
        new V3ReplicationUnavailableError(
          `the writer lease's fence ${request.fence} would restart ` +
            `replication on a replica path this copy used before (the ` +
            `lease's records were recreated). Remove that path's ` +
            `_litestream/${padFence(request.fence)} history from the ` +
            `replica, then delete ${paths.lineage} to start a new lineage`,
        ),
        [paths.lineage],
      );
    }
    await writeLineage(paths, decided.lineage);
    return decided.lineage;
  }

  async #waitForLock(
    file: Deno.FsFile,
    exclusive: boolean,
    busy: string,
  ): Promise<void> {
    const until = this.deps.now() + this.deps.timings.lockWaitMs;
    while (!await file.tryLock(exclusive)) {
      if (this.deps.now() >= until) {
        throw new V3ReplicationUnavailableError(busy);
      }
      await this.deps.sleep(this.deps.timings.pollMs);
    }
  }

  async #findOrStart(
    paths: ReplicationPaths,
    replica: V3ReplicaSetting,
    lineageFence: number,
    replicaPath: string,
    use: Deno.FsFile,
    owner: SupervisorOwner | undefined,
    snapshotIntervalMs: number | undefined,
  ): Promise<number> {
    const timings = this.deps.timings;
    let waitingSince = this.deps.now();
    let launchedPid: number | undefined;
    while (true) {
      const waited = this.deps.now() - waitingSince >= timings.startWaitMs;
      const step = await this.#observeAndDecide(
        paths,
        lineageFence,
        waited,
        owner,
      );
      const action = step.action;
      switch (action.kind) {
        case "reuse":
          return step.supervisorPid!;
        case "refuse":
          step.release();
          throw new V3ReplicationUnavailableError(action.reason);
        case "wait":
          step.release();
          await this.deps.sleep(timings.pollMs);
          continue;
        case "start": {
          if (launchedPid !== undefined) {
            // The lock is free: the launched supervisor either has not taken
            // it yet (it loads first), so wait rather than launch another, or
            // has already exited.
            step.release();
            if (!this.deps.processes.isAlive(launchedPid)) {
              throw new V3ReplicationUnavailableError(
                "the Litestream sidecar exited before it started",
              );
            }
            if (waited) {
              throw new V3ReplicationUnavailableError(
                "the Litestream sidecar did not start in time",
              );
            }
            await this.deps.sleep(timings.pollMs);
            continue;
          }
          try {
            if (action.orphanPid !== undefined) {
              this.deps.processes.signal(action.orphanPid, "SIGKILL");
            }
            launchedPid = await this.#launch(
              paths,
              replica,
              lineageFence,
              replicaPath,
              owner,
              snapshotIntervalMs,
            );
          } finally {
            // The probe lock goes once the supervisor is launched (it retries
            // the lock for long enough to get it), and on a failed launch
            // too: a lock left held would block every later start.
            step.release();
          }
          waitingSince = this.deps.now();
          await this.deps.sleep(timings.pollMs);
          continue;
        }
        case "replace":
          step.release();
          await this.#replace(paths, action, use);
          launchedPid = undefined;
          waitingSince = this.deps.now();
          continue;
      }
    }
  }

  /**
   * a free supervisor lock stays held by this probe until the caller acts, so
   * none can start between observing and killing the orphan it names
   */
  async #observeAndDecide(
    paths: ReplicationPaths,
    lineageFence: number,
    waitedPastDeadline: boolean,
    owner: SupervisorOwner | undefined,
  ): Promise<{
    action: SidecarAction;
    supervisorPid?: number;
    release: () => void;
  }> {
    const probe = await Deno.open(paths.supervisorLock, {
      read: true,
      write: true,
      create: true,
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      unlockAndClose(probe);
    };
    try {
      const free = await probe.tryLock(true);
      if (!free) release();
      const read = await readPresence(paths);
      let presence: PresenceObservation;
      let answered = false;
      let marked = false;
      let supervisorPid: number | undefined;
      if (read.kind !== "found") {
        presence = read;
      } else {
        const record = read.record;
        supervisorPid = record.supervisorPid;
        const processes = this.deps.processes;
        const otherOwner = !isOwnHost(record, await localProcess()) ||
          record.uid !== Deno.uid();
        const supervisorVerified = !otherOwner && !free &&
          isSupervisorFor(
            await processes.commandLine(record.supervisorPid),
            paths.commitsDb,
          );
        const litestreamVerified = !otherOwner &&
          record.litestreamPid !== undefined &&
          processes.isAlive(record.litestreamPid) &&
          isLitestreamFor(
            await processes.commandLine(record.litestreamPid),
            paths.config,
          );
        presence = {
          kind: "found",
          otherOwner,
          supervisorVerified,
          supervisorPid: record.supervisorPid,
          ...(record.litestreamPid !== undefined
            ? { litestreamPid: record.litestreamPid }
            : {}),
          litestreamVerified,
          lineageFence: record.lineageFence,
        };
        if (!free && supervisorVerified) {
          marked = await isMarkedForReplacement(paths, record.supervisorPid);
          answered = await this.#answers(paths, record.litestreamPid);
        }
      }
      const action = decideSidecarAction({
        supervisorLock: free ? "free" : "held",
        presence,
        answered,
        lineageFence,
        marked,
        waitedPastDeadline,
        // a request with no owner reuses whatever runs, an owned sidecar too
        ownerDiffers: owner !== undefined && read.kind === "found" &&
          !sameSupervisorOwner(read.record.owner, owner),
      });
      return {
        action,
        ...(supervisorPid !== undefined ? { supervisorPid } : {}),
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async #answers(
    paths: ReplicationPaths,
    litestreamPid: number | undefined,
  ): Promise<boolean> {
    if (litestreamPid === undefined) return false;
    try {
      const info = await this.deps.control.info(
        paths.socket,
        this.deps.timings.probeMs,
      );
      return info.pid === undefined || info.pid === litestreamPid;
    } catch (error) {
      if (error instanceof LitestreamControlError) return false;
      throw error;
    }
  }

  async #launch(
    paths: ReplicationPaths,
    replica: V3ReplicaSetting,
    lineageFence: number,
    replicaPath: string,
    owner: SupervisorOwner | undefined,
    snapshotIntervalMs: number | undefined,
  ): Promise<number> {
    // Fails here, in the command, when the binary cannot be had.
    await this.deps.resolveBinary();
    await resetForeignLitestreamState(paths, lineageFence);
    await Deno.writeTextFile(
      paths.config,
      renderLitestreamConfig(paths, replica, replicaPath, snapshotIntervalMs),
      { mode: 0o600 },
    );
    const timings = this.deps.timings;
    const supervisor = this.deps.supervisor;
    const launch: SupervisorLaunch = {
      command: supervisor.command,
      args: [
        ...supervisor.prefixArgs,
        ...supervisorArgs({
          commitsDb: paths.commitsDb,
          privateRoot: dirname(paths.privateDir),
          lineageFence,
          replicaPath,
          replicaType: replica.type,
          idleMs: timings.idleMs,
          stopWaitMs: timings.stopWaitMs,
          tickMs: timings.tickMs,
          ...(timings.verifyIntervalMs !== undefined
            ? { verifyIntervalMs: timings.verifyIntervalMs }
            : {}),
          ...(owner !== undefined ? { owner } : {}),
        }),
      ],
      // Outside any repo, so nothing in one is loaded.
      cwd: paths.privateDir,
      ...(supervisor.env !== undefined ? { env: supervisor.env() } : {}),
    };
    return this.deps.processes.launch(launch);
  }

  async #replace(
    paths: ReplicationPaths,
    action: Extract<SidecarAction, { kind: "replace" }>,
    use: Deno.FsFile,
  ): Promise<void> {
    // Converting a flock is not atomic: if this wait times out, the shared
    // hold may already be gone. The caller closes `use` on the error.
    await this.#waitForLock(
      use,
      true,
      "another command is using the sidecar this one must replace",
    );
    try {
      const processes = this.deps.processes;
      // the shared hold may have lapsed while waiting and another command
      // replaced the sidecar; kill only the supervisor the record still names,
      // verified again, else look afresh
      const now = await readPresence(paths);
      if (
        now.kind !== "found" ||
        now.record.supervisorPid !== action.supervisorPid ||
        !isSupervisorFor(
          await processes.commandLine(action.supervisorPid),
          paths.commitsDb,
        )
      ) {
        return;
      }
      // Verified as this database's supervisor, which leads its own group,
      // its Litestream included.
      if (
        action.reason === "owner" &&
        await this.#stopGracefully(paths, action.supervisorPid)
      ) {
        await Deno.remove(paths.socket).catch(() => {});
        return;
      }
      processes.signalGroup(action.supervisorPid, "SIGKILL");
      if (action.litestreamPid !== undefined) {
        processes.signal(action.litestreamPid, "SIGKILL");
      }
      const until = this.deps.now() + this.deps.timings.startWaitMs;
      while (!await this.#supervisorLockFree(paths)) {
        if (this.deps.now() >= until) {
          throw new V3ReplicationUnavailableError(
            "the Litestream sidecar being replaced did not stop",
          );
        }
        await this.deps.sleep(this.deps.timings.pollMs);
      }
      await Deno.remove(paths.socket).catch(() => {});
    } finally {
      // Back to shared on the same descriptor, polled like every other
      // wait here: the conversion is not atomic, so another command may
      // take the lock exclusively in between.
      await this.#waitForLock(
        use,
        false,
        "another command took the sidecar while this one replaced it",
      );
    }
  }

  /**
   * the supervisor's stop path: SIGTERM reaches Litestream too, which makes
   * its final upload before the supervisor exits
   */
  async #stopGracefully(
    paths: ReplicationPaths,
    supervisorPid: number,
  ): Promise<boolean> {
    this.deps.processes.signalGroup(supervisorPid, "SIGTERM");
    const timings = this.deps.timings;
    const until = this.deps.now() + timings.tickMs + 2 * timings.stopWaitMs;
    while (!await this.#supervisorLockFree(paths)) {
      if (this.deps.now() >= until) return false;
      await this.deps.sleep(timings.pollMs);
    }
    return true;
  }

  /**
   * stops the sidecar so the copy can be replaced by a restore, holding
   * use.lock exclusively until the returned release; a sidecar not verified as
   * this user's, host and database is refused, never killed
   */
  async quiesce(commitsDb: string): Promise<() => void> {
    const paths = await replicationPathsFor(
      commitsDb,
      this.deps.privateRoot ?? defaultPrivateRoot(),
    );
    if (this.#held.has(paths.commitsDb)) {
      throw new V3ReplicationUnavailableError(
        "this process still holds the sidecar of the copy it must restore",
      );
    }
    if (await ensureSharedDir(paths) !== "own") {
      throw markErrorPaths(
        new V3ReplicationUnavailableError(
          `${paths.sharedDir} belongs to another user`,
        ),
        [paths.sharedDir],
      );
    }
    const use = await Deno.open(paths.useLock, {
      read: true,
      write: true,
      create: true,
    });
    try {
      await this.#waitForLock(
        use,
        true,
        "another command is using the sidecar of the copy this one must restore",
      );
      const processes = this.deps.processes;
      const read = await readPresence(paths);
      if (read.kind === "foreign") {
        throw markErrorPaths(
          new V3ReplicationUnavailableError(
            `${paths.presence} belongs to another user`,
          ),
          [paths.presence],
        );
      }
      if (!await this.#supervisorLockFree(paths)) {
        const record = read.kind === "found" ? read.record : undefined;
        if (
          record === undefined || !isOwnHost(record, await localProcess()) ||
          record.uid !== Deno.uid() ||
          !isSupervisorFor(
            await processes.commandLine(record.supervisorPid),
            paths.commitsDb,
          )
        ) {
          throw new V3ReplicationUnavailableError(
            "a Litestream sidecar this command cannot verify holds the copy " +
              "it must restore",
          );
        }
        processes.signalGroup(record.supervisorPid, "SIGKILL");
        if (record.litestreamPid !== undefined) {
          processes.signal(record.litestreamPid, "SIGKILL");
        }
        const until = this.deps.now() + this.deps.timings.startWaitMs;
        while (!await this.#supervisorLockFree(paths)) {
          if (this.deps.now() >= until) {
            throw new V3ReplicationUnavailableError(
              "the Litestream sidecar of the copy being restored did not stop",
            );
          }
          await this.deps.sleep(this.deps.timings.pollMs);
        }
      } else if (
        read.kind === "found" && read.record.litestreamPid !== undefined &&
        isOwnHost(read.record, await localProcess()) &&
        read.record.uid === Deno.uid() &&
        processes.isAlive(read.record.litestreamPid) &&
        isLitestreamFor(
          await processes.commandLine(read.record.litestreamPid),
          paths.config,
        )
      ) {
        // A Litestream its dead supervisor left behind.
        processes.signal(read.record.litestreamPid, "SIGKILL");
      }
      await Deno.remove(paths.socket).catch(() => {});
    } catch (error) {
      unlockAndClose(use);
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unlockAndClose(use);
    };
  }

  async #supervisorLockFree(paths: ReplicationPaths): Promise<boolean> {
    const probe = await Deno.open(paths.supervisorLock, {
      read: true,
      write: true,
      create: true,
    });
    try {
      return await probe.tryLock(true);
    } finally {
      unlockAndClose(probe);
    }
  }
}

interface HeldEntry {
  readonly handle: SharedHandle;
  refs: number;
}

class SharedHandle {
  #released = false;

  constructor(
    private readonly paths: ReplicationPaths,
    private readonly use: Deno.FsFile,
    readonly lineageFence: number,
    private readonly supervisorPid: number,
    private readonly deps: ReplicatorDeps,
    private readonly assertLeaseCurrent: () => Promise<void>,
    private readonly replicaType: LitestreamReplicaType,
    private readonly bridge?: ReplicaShipper,
  ) {}

  #bridgeChecks: Promise<void> | undefined;
  #bridgeChecksAbort: AbortController | undefined;

  /**
   * a leader never restores its own replica, so lost or damaged chunks in the
   * extension's storage are found here; a failure is recorded as a broken
   * lineage, which starts a new one
   */
  #startBridgeChecks(): void {
    if (this.bridge === undefined || this.#bridgeChecks !== undefined) return;
    const abort = new AbortController();
    this.#bridgeChecksAbort = abort;
    this.#bridgeChecks = this.#runBridgeChecks(abort.signal).catch((error) => {
      logger
        .debug`Checking the bridged replica of ${this.paths.commitsDb} could not run; the next sync tries again: ${error}`;
    }).finally(() => {
      this.#bridgeChecks = undefined;
    });
  }

  /** an aborted check records nothing and leaves its timestamp, so a later run does it */
  async #runBridgeChecks(stop: AbortSignal): Promise<void> {
    const bridge = this.bridge!;
    const statePath = join(this.paths.privateDir, "bridge-checks.json");
    let state: { complete?: number; full?: number } = {};
    try {
      state = JSON.parse(await Deno.readTextFile(statePath));
    } catch {
      // never checked
    }
    const now = this.deps.now();
    const completenessEvery = this.deps.timings.verifyIntervalMs ??
      BRIDGE_COMPLETENESS_INTERVAL_MS;
    const dueComplete = now - (state.complete ?? 0) >= completenessEvery;
    const dueFull = now - (state.full ?? 0) >=
      (this.deps.timings.bridgeFullVerifyIntervalMs ??
        BRIDGE_FULL_VERIFY_INTERVAL_MS);
    if (!dueComplete && !dueFull) return;
    const copy = await readCopyState(this.paths);
    if (copy === undefined || copy.lineageFence !== this.lineageFence) return;
    const signal = AbortSignal.any([
      stop,
      AbortSignal.timeout(VERIFY_DEADLINE_MS),
    ]);
    let problem: string | undefined;
    if (dueComplete) {
      try {
        problem = await bridge.missingChunks(this.lineageFence, signal);
      } catch (error) {
        // an unreadable record would refuse every sync of this lineage
        if (!(error instanceof ReplicaBridgeError)) throw error;
        problem = messageOf(error);
      }
      signal.throwIfAborted();
      state.complete = now;
      await Deno.writeTextFile(statePath, JSON.stringify(state));
    }
    if (problem === undefined && dueFull) {
      problem = await this.#fullBridgeVerify(copy.txid, signal);
      signal.throwIfAborted();
      state.full = now;
      await Deno.writeTextFile(statePath, JSON.stringify(state));
    }
    if (problem === undefined) return;
    logger
      .warn`The bridged replica of ${this.paths.commitsDb} failed its check, so its lineage is restarted: ${problem}`;
    await writeBridgeVerification(this.paths, {
      lineageFence: this.lineageFence,
      txid: copy.txid,
      checkedAt: new Date(now).toISOString(),
      ok: false,
      error: problem.slice(0, 400),
    });
  }

  /** undefined when the stored lineage downloads whole and restores intact */
  async #fullBridgeVerify(
    txid: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const scratch = join(
      this.paths.privateDir,
      `bridge-verify-${crypto.randomUUID().slice(0, 8)}`,
    );
    try {
      try {
        await this.bridge!.hydrateInto(this.lineageFence, scratch, signal);
      } catch (error) {
        // only missing or damaged bytes break the lineage; anything else is
        // retried by a later check
        if (error instanceof ReplicaBridgeError) return messageOf(error);
        throw error;
      }
      const config = join(scratch, "restore.yml");
      await Deno.writeTextFile(
        config,
        renderLitestreamRestoreConfig(
          this.paths.commitsDb,
          { type: "file", path: scratch },
          litestreamReplicaPath(
            { type: "file", path: scratch },
            replicaPathFor(scratch, this.lineageFence),
          ),
        ),
      );
      const temp = verifyTempPath(this.paths);
      try {
        await (this.deps.replicaReader ?? hostReplicaReader).restore({
          binary: await this.deps.resolveBinary(),
          config,
          source: this.paths.commitsDb,
          temp,
          txid,
          lineageFence: this.lineageFence,
          replicaType: "file",
          signal,
        });
      } catch (error) {
        if (error instanceof V3RestoredDatabaseCorruptError) {
          return messageOf(error);
        }
        throw error;
      } finally {
        for (const file of verifyTempFiles(temp)) {
          await Deno.remove(file).catch(() => {});
        }
      }
      return undefined;
    } finally {
      await Deno.remove(scratch, { recursive: true }).catch(() => {});
    }
  }

  /** a failed upload is an unconfirmed sync, never a sidecar to replace */
  async #ship(deadlineMs: number, options: SyncOptions): Promise<void> {
    if (this.bridge === undefined) return;
    const signal = AbortSignal.any([
      AbortSignal.timeout(Math.max(1, deadlineMs)),
      ...(options.signal !== undefined ? [options.signal] : []),
    ]);
    try {
      await withSpan(
        "swamp.datastore.v3.replica_bridge.ship",
        { "swamp.datastore.v3.lineage": this.lineageFence },
        () => this.bridge!.ship(this.lineageFence, signal),
      );
    } catch (error) {
      throw new V3ReplicationError(
        `the replica could not be stored through the datastore extension: ${
          messageOf(error)
        }`,
        { cause: error },
      );
    }
  }

  view(releaseShared: () => Promise<void>): ReplicationHandle {
    let released = false;
    return {
      lineageFence: this.lineageFence,
      sync: (deadlineMs, options) => this.sync(deadlineMs, options),
      confirmFromReplica: (readCursor, localCursor, deadlineMs, options) =>
        this.confirmFromReplica(readCursor, localCursor, deadlineMs, options),
      probe: () => this.probe(),
      release: async () => {
        if (released) return;
        released = true;
        await releaseShared();
      },
    };
  }

  async sync(deadlineMs: number, options: SyncOptions = {}): Promise<string> {
    const startedAt = this.deps.now();
    let response = await this.#syncOnce(deadlineMs, options);
    let coverage = syncCoverage(response);
    // the retries share the caller's deadline; the pause keeps a sidecar that
    // answers short at once from being asked in a tight loop
    while (coverage.kind === "short") {
      await this.deps.sleep(this.deps.timings.pollMs);
      const left = deadlineMs - (this.deps.now() - startedAt);
      if (left <= 0) break;
      response = await this.#syncOnce(left, options);
      coverage = syncCoverage(response, coverage.target);
    }
    const txid = normalizeTxid(response.replicated_txid);
    if (coverage.kind !== "confirmed" || txid === undefined) {
      await this.#condemn();
      throw new V3ReplicationError(
        `Litestream answered ${JSON.stringify(response)}`,
      );
    }
    await this.#ship(deadlineMs - (this.deps.now() - startedAt), options);
    this.#startBridgeChecks();
    return await this.#publishAndCheckLease(txid, options);
  }

  async confirmFromReplica(
    readCursor: (restored: string) => number | undefined,
    localCursor: number,
    deadlineMs: number,
    options: SyncOptions = {},
  ): Promise<string> {
    // what the gone sidecar wrote is checked as it is shipped
    await this.#ship(deadlineMs, options);
    const reader = this.deps.replicaReader ?? hostReplicaReader;
    const signal = AbortSignal.any([
      AbortSignal.timeout(deadlineMs),
      ...(options.signal !== undefined ? [options.signal] : []),
    ]);
    const listing = {
      binary: await this.deps.resolveBinary(),
      config: this.paths.config,
      source: this.paths.commitsDb,
      replicaType: this.replicaType,
      signal,
    };
    const txid = await reader.maxTxid(listing);
    if (txid === undefined) {
      throw new V3ReplicationError(
        "the sidecar was gone and the replica's position could not be read",
      );
    }
    const temp = verifyTempPath(this.paths);
    let restored: number | undefined;
    try {
      await reader.restore({
        ...listing,
        temp,
        txid,
        lineageFence: this.lineageFence,
      });
      restored = readCursor(temp);
    } catch (error) {
      throw new V3ReplicationError(
        `the sidecar was gone and the replica could not be restored to check it: ${
          messageOf(error)
        }`,
        { cause: error },
      );
    } finally {
      for (const file of verifyTempFiles(temp)) {
        await Deno.remove(file).catch(() => {});
      }
    }
    if (restored === undefined || restored < localCursor) {
      throw new V3ReplicationError(
        `the sidecar was gone and the replica holds commits up to cursor ${
          restored ?? "unknown"
        } of this copy's ${localCursor}`,
      );
    }
    return await this.#publishAndCheckLease(txid, options);
  }

  async #syncOnce(
    deadlineMs: number,
    options: SyncOptions,
  ): Promise<LitestreamSyncResponse> {
    try {
      return await withSpan(
        "swamp.datastore.v3.litestream.sync",
        {},
        () =>
          this.deps.control.sync(
            this.paths.socket,
            this.paths.commitsDb,
            deadlineMs,
            options.signal,
          ),
      );
    } catch (error) {
      if (options.signal?.aborted === true) {
        // the caller found the storage unreachable, not a sidecar failure, so
        // the sidecar is kept for the next command
        throw new V3ReplicationError(messageOf(options.signal.reason), {
          cause: error,
        });
      }
      if (error instanceof LitestreamControlError && error.timedOut) {
        // Still uploading, perhaps a large first snapshot: leave it be.
        throw new V3ReplicationError(
          `the sync did not finish within ${Math.round(deadlineMs / 1000)}s`,
          { cause: error },
        );
      }
      await this.#condemn();
      throw new V3ReplicationError(
        `the Litestream sidecar failed: ${messageOf(error)}`,
        { cause: error },
      );
    }
  }

  async #publishAndCheckLease(
    txid: string,
    options: SyncOptions,
  ): Promise<string> {
    let published = false;
    const beforeLeaseCheck = options.beforeLeaseCheck;
    if (beforeLeaseCheck !== undefined) {
      try {
        await withSpan(
          "swamp.datastore.v3.lineage.publish_head",
          {},
          () => beforeLeaseCheck(txid),
        );
        published = true;
      } catch (error) {
        throw error instanceof V3ReplicationError
          ? error
          : new V3ReplicationError(
            `the replicated state could not be published: ${messageOf(error)}`,
            { cause: error },
          );
      }
    }
    // The lease could have been taken over while the sync ran: a fenced
    // writer reports nothing as replicated.
    try {
      await withSpan(
        "swamp.datastore.v3.writer_lease.check",
        {},
        () => this.assertLeaseCurrent(),
      );
    } catch (error) {
      if (!(error instanceof WriterFencedError)) {
        // not a takeover: the lease could not be checked
        throw new V3ReplicationError(
          (published ? "they were published to the replica, but " : "") +
            `this process's writer lease could not be checked: ${
              messageOf(error)
            }`,
          { cause: error },
        );
      }
      if (published) {
        // The head is out: the writer that took over may restore these
        // commits, so saying nothing landed would not be true.
        const refused = new WriterFencedError(
          error.fence,
          error.currentFence,
          "published",
        );
        refused.cause = error;
        throw refused;
      }
      throw new V3ReplicationError(
        `this process lost its writer lease while the sync ran: ${
          messageOf(error)
        }`,
        { cause: error },
      );
    }
    return txid;
  }

  async probe(): Promise<boolean> {
    try {
      await this.deps.control.info(
        this.paths.socket,
        this.deps.timings.probeMs,
      );
      return true;
    } catch (error) {
      if (error instanceof LitestreamControlError) return false;
      throw error;
    }
  }

  async #condemn(): Promise<void> {
    await markForReplacement(this.paths, this.supervisorPid).catch(() => {});
  }

  async release(): Promise<void> {
    // a check in flight is stopped, not waited out: a command must not wait
    // on a full verify to exit
    this.#bridgeChecksAbort?.abort();
    await this.#bridgeChecks;
    if (this.#released) return;
    this.#released = true;
    try {
      await touchUseLock(this.paths, this.deps.now());
    } finally {
      unlockAndClose(this.use);
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * judge own host by the supervisor's process identity, whatever the hostname is
 * now; a record without identity, or no boot id on either side, goes by
 * hostname
 */
function isOwnHost(record: PresenceRecord, local: LocalProcess): boolean {
  const process = record.process;
  if (
    process !== undefined && process.bootId !== undefined &&
    local.identity.bootId !== undefined
  ) {
    return sameKernel(process, local);
  }
  return record.hostname === hostnameOf(local);
}
