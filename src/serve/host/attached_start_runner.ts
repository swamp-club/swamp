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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import {
  existingVerdict,
  type FollowVerdict,
  followVerdict,
  type HostRecordView,
  type HostVerdict,
  hostVerdict,
  type ObservedWorkspace,
  stopVerdict,
} from "../../domain/serve/attached_start.ts";
import { HOST_LOCK_RETRY_MS } from "../../infrastructure/persistence/host_state_lock.ts";
import { DETACHED_START_WAIT_MS } from "../../domain/serve/detached_host.ts";
import {
  HostedWorkspace,
  type HostedWorkspaceRepository,
  type HostedWorkspaceWanted,
} from "../../domain/serve/hosted_workspace.ts";
import type { ObservedServeState } from "../../domain/serve/managed_serve.ts";
import type { WorkspaceOwnerLock } from "../../infrastructure/persistence/workspace_owner_lock.ts";
import type {
  WorkspaceLogFollower,
  WorkspaceLogLine,
} from "./workspace_log_follower.ts";
import type { DetachedStartOutcome } from "./detached_host_launcher.ts";

export const HOST_START_WAIT_MS = 30_000;
export const ATTACH_POLL_MS = 250;
export const STATUS_UNREADABLE_WAIT_MS = 10_000;

export interface AttachedStartDeps {
  readonly stateDir: string;
  readonly version: string;
  readonly readHostRecord: () => Promise<HostRecordView>;
  /** one tryLock of .host-lock, released at once; true while another process holds it */
  readonly probeHostLock: () => Promise<boolean>;
  /** nothing would reap a detached host started by an init process */
  readonly pidOne: boolean;
  /** the shell signs in with SWAMP_API_KEY, which a detached host is never given */
  readonly bareApiKey: boolean;
  /** throws when the SWAMP_API_KEY_FILE a detached host would be given cannot be read */
  readonly checkHostKeyFile: () => void;
  /** whether the file a host process was started from has since been replaced */
  readonly executableReplaced: (pid: number) => boolean;
  /** starts swamp serve host detached and waits until a host listens */
  readonly startDetachedHost: () => Promise<DetachedStartOutcome>;
  /** where a detached host's stdout and stderr go */
  readonly hostLogPath: string;
  readonly readHostLogTail: () => Promise<readonly string[]>;
  /** host-root's folder by its real path; null when none is recorded */
  readonly rootFolder: () => Promise<string | null>;
  readonly realPath: (path: string) => Promise<string>;
  /** registers the repo by swamp workspace import's rule */
  readonly importRepo: (
    path: string,
  ) => Promise<{ name: string; path: string; alreadyRegistered: boolean }>;
  readonly takeOwnerLock: (
    name: string,
    signal: AbortSignal,
  ) => Promise<WorkspaceOwnerLock | null>;
  /** runs `fn` under the host's per-name lock */
  readonly withNameLock: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  readonly repository: HostedWorkspaceRepository;
  /** null when the host has written none; undefined when it cannot be read */
  readonly readStatus: (
    name: string,
  ) => Promise<ObservedWorkspace | null | undefined>;
  readonly writeEnvFile: (name: string) => Promise<void>;
  readonly removeEnvFile: (name: string) => Promise<void>;
  readonly followLog: (name: string) => Promise<WorkspaceLogFollower>;
  /** rejects once `signal` aborts */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => Date;
  /** a cleanup step that failed, which never replaces the error that ended the run */
  readonly warn: (message: string, error: unknown) => void;
  /** Ctrl-C */
  readonly signal: AbortSignal;
}

export type AttachedStartEvent =
  /** a detached host keeps running after this command ends, Ctrl-C included */
  | { readonly kind: "starting-host"; readonly logPath: string }
  | { readonly kind: "host-started" }
  | {
    readonly kind: "waiting-host";
    readonly why: "starting" | "no-record-yet";
  }
  | {
    readonly kind: "host-version";
    readonly hostVersion: string;
    readonly version: string;
  }
  | {
    readonly kind: "registered";
    readonly name: string;
    readonly path: string;
    readonly alreadyRegistered: boolean;
  }
  /** another owner holds it, or it runs without one: nothing is changed */
  | {
    readonly kind: "reported";
    readonly name: string;
    readonly address: string;
    readonly state: ObservedServeState | null;
    readonly owned: boolean;
  }
  | {
    readonly kind: "owning";
    readonly name: string;
    readonly takeover: boolean;
  }
  | { readonly kind: "log"; readonly line: WorkspaceLogLine }
  | { readonly kind: "log-skipped"; readonly count: number }
  | {
    readonly kind: "waiting";
    readonly state: ObservedServeState | null;
    readonly reason: string | null;
  }
  | { readonly kind: "backoff"; readonly reason: string | null }
  | { readonly kind: "ready"; readonly name: string; readonly address: string }
  | {
    readonly kind: "replaced";
    readonly name: string;
    readonly wanted: HostedWorkspaceWanted | null;
  }
  | { readonly kind: "stopping"; readonly name: string }
  | {
    readonly kind: "stopped";
    readonly name: string;
    readonly why: "stopped" | "replaced" | "host-gone" | "unreadable";
  };

type Stage = "none" | "locked" | "env-written" | "record-written";

interface Held {
  stage: Stage;
  name: string | null;
  lock: WorkspaceOwnerLock | null;
  /** the changedAt of the record this owner wrote */
  mine: string | null;
}

/** the env file and owner lock are released on every exit, including a throw */
export async function* runAttachedStart(
  repoDir: string,
  deps: AttachedStartDeps,
): AsyncGenerator<AttachedStartEvent> {
  const held: Held = { stage: "none", name: null, lock: null, mine: null };
  try {
    try {
      yield* attachAndFollow(repoDir, deps, held);
    } catch (error) {
      if (!deps.signal.aborted || error !== deps.signal.reason) throw error;
      yield* stopOnAbort(deps, held);
    }
  } finally {
    await unwind(deps, held);
  }
}

async function* attachAndFollow(
  repoDir: string,
  deps: AttachedStartDeps,
  held: Held,
): AsyncGenerator<AttachedStartEvent> {
  const folder = await deps.realPath(repoDir);
  const root = await deps.rootFolder();
  if (root !== null && root === folder) {
    throw markErrorPaths(
      new UserError(
        `${folder} is the serve host's own root workspace, host-root, which the host serves at its own address. Run swamp serve in another repo, or manage host-root with swamp serve host.`,
      ),
      [folder],
    );
  }
  const hostAddress = yield* findHost(deps);
  const registered = await deps.importRepo(repoDir);
  const name = registered.name;
  const address = `${hostAddress.replace(/\/+$/, "")}/w/${name}`;
  yield { kind: "registered", ...registered };

  const lock = await deps.takeOwnerLock(name, deps.signal);
  if (lock === null) {
    const status = await deps.readStatus(name);
    yield {
      kind: "reported",
      name,
      address,
      state: status?.state ?? null,
      owned: true,
    };
    return;
  }
  held.lock = lock;
  held.name = name;
  held.stage = "locked";

  const record = foundOrRefuse(await deps.repository.findByName(name), name);
  // read under the lock, so the host cannot stop it for no owner before the write
  const status = await deps.readStatus(name);
  const verdict = existingVerdict(record, status ?? null);
  if (verdict.kind === "refuse-deleted") throw beingDeleted(name);
  if (verdict.kind === "report") {
    yield {
      kind: "reported",
      name,
      address,
      state: status?.state ?? null,
      owned: false,
    };
    return;
  }
  yield { kind: "owning", name, takeover: verdict.takeover };
  // a just-detached record's ready status is about to go stopped
  const readyBefore = record?.wanted === "active" &&
    status?.state === "ready" && status.wanted === "active";
  const follower = await deps.followLog(name);

  deps.signal.throwIfAborted();
  held.stage = "env-written";
  await deps.writeEnvFile(name);
  const written = await deps.withNameLock(name, async () => {
    const current = foundOrRefuse(
      await deps.repository.findByName(name),
      name,
    );
    if (current?.wanted === "deleted") throw beingDeleted(name);
    const next = (current ?? HostedWorkspace.active(name)).attach(
      registered.path,
      deps.now(),
    );
    await deps.repository.save(next);
    return next;
  });
  held.mine = written.changedAt;
  held.stage = "record-written";

  let shown: string | null = null;
  while (true) {
    for (const entry of await follower.poll()) {
      yield entry.kind === "line"
        ? { kind: "log", line: entry.line }
        : { kind: "log-skipped", count: entry.count };
    }
    const verdict = followVerdict({
      record: readOrUndefined(await deps.repository.findByName(name)),
      status: await deps.readStatus(name),
      hostLive: isLive(await deps.readHostRecord()),
      mine: held.mine!,
      readyBefore,
    });
    const key = JSON.stringify(verdict);
    if (key !== shown) {
      shown = key;
      const event = followEvent(verdict, name, address);
      if (event !== null) yield event;
    }
    if (verdict.kind === "replaced") return;
    if (verdict.kind === "failed") {
      throw new UserError(
        `Workspace ${name} kept exiting, so the serve host stopped restarting it${
          verdict.reason === null ? "" : `: ${verdict.reason}`
        }. Fix the cause, then run swamp serve again.`,
      );
    }
    if (verdict.kind === "host-gone") throw hostGone(name);
    await deps.sleep(ATTACH_POLL_MS, deps.signal);
  }
}

async function* findHost(
  deps: AttachedStartDeps,
): AsyncGenerator<AttachedStartEvent, string> {
  const started = deps.now().getTime();
  let announced = false;
  let launched = false;
  while (true) {
    const record = await deps.readHostRecord();
    const starting = record.kind === "found" &&
      record.liveness === "live" && record.record.state === "starting";
    const elapsed = deps.now().getTime() - started;
    const waitedEnough = elapsed >=
      (starting ? HOST_START_WAIT_MS : HOST_LOCK_RETRY_MS);
    const hostReplaced = record.kind === "found" &&
      record.liveness === "live" &&
      deps.executableReplaced(record.record.pid);
    let verdict = hostVerdict({
      record,
      waitedEnough,
      version: deps.version,
      pidOne: deps.pidOne,
      bareApiKey: deps.bareApiKey,
      hostReplaced,
    });
    if (verdict.kind === "probe-lock") {
      verdict = hostVerdict({
        record,
        hostLockHeld: await deps.probeHostLock(),
        waitedEnough,
        version: deps.version,
        pidOne: deps.pidOne,
        bareApiKey: deps.bareApiKey,
        hostReplaced,
      });
    }
    switch (verdict.kind) {
      case "attach":
        if (verdict.otherVersion !== null) {
          yield {
            kind: "host-version",
            hostVersion: verdict.otherVersion,
            version: deps.version,
          };
        }
        return verdict.address;
      case "wait":
        if (!announced) {
          announced = true;
          yield { kind: "waiting-host", why: verdict.why };
        }
        await deps.sleep(ATTACH_POLL_MS, deps.signal);
        continue;
      case "start": {
        // the host it started listened and is already gone
        if (launched) {
          throw hostStartFailed(
            "gone",
            await deps.readHostLogTail(),
            deps.hostLogPath,
          );
        }
        // reported here, not at the bottom of host.log
        deps.checkHostKeyFile();
        launched = true;
        yield { kind: "starting-host", logPath: deps.hostLogPath };
        const outcome = await deps.startDetachedHost();
        if (outcome.kind === "refuse") {
          throw hostRefusal(outcome.why, outcome.detail, deps.stateDir);
        }
        if (outcome.kind === "unstarted") {
          throw markErrorPaths(
            new UserError(
              `The serve host could not be started in the background: ${outcome.reason}. Run swamp serve host to start one, then run swamp serve again.`,
            ),
            [deps.hostLogPath],
          );
        }
        if (outcome.kind === "fail") {
          throw hostStartFailed(outcome.why, outcome.logTail, deps.hostLogPath);
        }
        yield { kind: "host-started" };
        continue;
      }
      case "refuse":
        throw hostRefusal(verdict.why, verdict.detail, deps.stateDir);
      case "probe-lock":
        throw new Error("the host lock was probed and still asked for");
    }
  }
}

async function* stopOnAbort(
  deps: AttachedStartDeps,
  held: Held,
): AsyncGenerator<AttachedStartEvent> {
  if (held.stage !== "record-written") return;
  const name = held.name!;
  const mine = held.mine!;
  const detached = await deps.withNameLock(name, async () => {
    const read = await deps.repository.findByName(name);
    if (read.kind !== "found" || !read.workspace.heldBy(mine)) return null;
    const next = read.workspace.detach(deps.now());
    await deps.repository.save(next);
    return next;
  });
  if (detached === null) {
    yield { kind: "stopped", name, why: "replaced" };
    return;
  }
  held.mine = detached.changedAt;
  yield { kind: "stopping", name };
  let unreadableSince: number | null = null;
  while (true) {
    const status = await deps.readStatus(name);
    const now = deps.now().getTime();
    unreadableSince = status === undefined ? unreadableSince ?? now : null;
    const verdict = stopVerdict({
      record: readOrUndefined(await deps.repository.findByName(name)),
      status,
      hostLive: isLive(await deps.readHostRecord()),
      mine: held.mine!,
      unreadableTooLong: unreadableSince !== null &&
        now - unreadableSince >= STATUS_UNREADABLE_WAIT_MS,
    });
    if (verdict.kind === "done") {
      yield { kind: "stopped", name, why: verdict.why };
      return;
    }
    // Ctrl-C has already fired; a second one exits the process
    await deps.sleep(ATTACH_POLL_MS);
  }
}

/** each step is tried whatever the one before did; the lock goes last, so no other owner writes the file first */
async function unwind(deps: AttachedStartDeps, held: Held): Promise<void> {
  if (
    held.name !== null &&
    (held.stage === "env-written" || held.stage === "record-written")
  ) {
    try {
      await deps.removeEnvFile(held.name);
    } catch (error) {
      deps.warn(
        `The environment file of workspace ${held.name} could not be removed; the serve host removes it once no owner holds the workspace`,
        error,
      );
    }
  }
  if (held.lock !== null) {
    try {
      held.lock.release();
    } catch (error) {
      deps.warn(
        `The owner lock of workspace ${held.name} could not be released; it is released when this process exits`,
        error,
      );
    }
    held.lock = null;
  }
  held.stage = "none";
}

function followEvent(
  verdict: FollowVerdict,
  name: string,
  address: string,
): AttachedStartEvent | null {
  switch (verdict.kind) {
    case "ready":
      return { kind: "ready", name, address };
    case "backoff":
      return { kind: "backoff", reason: verdict.reason };
    case "waiting":
      return { kind: "waiting", state: verdict.state, reason: verdict.reason };
    case "replaced":
      return { kind: "replaced", name, wanted: verdict.wanted };
    default:
      return null;
  }
}

function foundOrRefuse(
  read: Awaited<ReturnType<HostedWorkspaceRepository["findByName"]>>,
  name: string,
): HostedWorkspace | null {
  if (read.kind === "found") return read.workspace;
  if (read.kind === "absent") return null;
  throw new UserError(
    `${read.reason}. Fix or remove it, then run swamp serve again; workspace ${name} is left as it is.`,
  );
}

function readOrUndefined(
  read: Awaited<ReturnType<HostedWorkspaceRepository["findByName"]>>,
): HostedWorkspace | null | undefined {
  return read.kind === "found"
    ? read.workspace
    : read.kind === "absent"
    ? null
    : undefined;
}

function isLive(record: HostRecordView): boolean {
  return record.kind === "found" && record.liveness === "live" &&
    record.record.state !== "stopping";
}

function beingDeleted(name: string): UserError {
  return new UserError(
    `Workspace ${name} is being deleted by the serve host, so it cannot be attached. Wait until it is gone, then run swamp serve again.`,
  );
}

function hostGone(name: string): UserError {
  return new UserError(
    `The serve host stopped, so workspace ${name} no longer runs. Start the host again with swamp serve host, then run swamp serve again.`,
  );
}

const HOST_STOP_HELP =
  "Stop it from its own terminal with Ctrl-C, with swamp serve host daemon disable if a daemon runs it, or with swamp serve host stop, then start it again with this swamp";

function hostStartFailed(
  why: "exited" | "timeout" | "gone",
  logTail: readonly string[],
  logPath: string,
): UserError {
  const what = why === "exited"
    ? "exited before it listened."
    : why === "gone"
    ? "listened, then stopped before this workspace could attach."
    : `did not listen within ${
      DETACHED_START_WAIT_MS / 1000
    } s. It may still be starting: check it with swamp serve host status, and stop it with swamp serve host stop.`;
  const tail = logTail.length === 0
    ? ` Its log ${logPath} is empty or missing; a missing log means its log relay could not create it.`
    : ` The end of its log, ${logPath}:\n${
      logTail.map((line) => `  ${line}`).join("\n")
    }`;
  return markErrorPaths(
    new UserError(`The serve host started in the background ${what}${tail}`),
    [logPath],
  );
}

function hostRefusal(
  why: Extract<HostVerdict, { kind: "refuse" }>["why"],
  detail: string | null,
  stateDir: string,
): UserError {
  switch (why) {
    case "pid-one":
      return new UserError(
        "No serve host is running, and swamp is running as PID 1, where nothing would reap a host started in the background. Run swamp serve host as the container's entrypoint, then run swamp serve in it.",
      );
    case "api-key":
      return new UserError(
        "No serve host is running, and a serve host started in the background can't take SWAMP_API_KEY, which holds the key itself. Put the key in a file and set SWAMP_API_KEY_FILE to it, or unset SWAMP_API_KEY and run swamp auth login.",
      );
    case "replaced":
      return new UserError(
        `The serve host (pid ${detail}) runs a swamp binary that has since been replaced, as an update does, so it can start no workspace. Run swamp serve host stop, then run swamp serve again to start a host with this swamp.`,
      );
    case "old":
      return detail === null
        ? markErrorPaths(
          new UserError(
            `A serve host holds ${stateDir} but writes no host record: it predates the attached start or was started without ${SERVE_VIA_HOST_GATE_VARIABLE}=1. ${HOST_STOP_HELP}, with ${SERVE_VIA_HOST_GATE_VARIABLE}=1 set.`,
          ),
          [stateDir],
        )
        : markErrorPaths(
          new UserError(
            `The serve host running on ${stateDir} (version ${detail}) cannot attach a repo. ${HOST_STOP_HELP}.`,
          ),
          [stateDir],
        );
    case "stopping":
      return new UserError(
        "The serve host is stopping. Start it again with swamp serve host once it has stopped, then run swamp serve again.",
      );
    case "still-starting":
      return new UserError(
        `The serve host has been starting for over ${
          HOST_START_WAIT_MS / 1000
        } s. Check its output, then run swamp serve again.`,
      );
    case "unreadable":
      return markErrorPaths(
        new UserError(
          `The host record in ${stateDir} cannot be read, so swamp cannot tell whether a host runs: ${detail}.`,
        ),
        [stateDir],
      );
  }
}
