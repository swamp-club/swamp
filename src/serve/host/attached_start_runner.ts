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
import {
  existingVerdict,
  type FollowVerdict,
  followVerdict,
  type HostRecordView,
  type ObservedWorkspace,
  stopVerdict,
} from "../../domain/serve/attached_start.ts";
import {
  HOST_DEATH_WINDOW_MS,
  HOST_LOSS_WAIT_MS,
  type HostLossExit,
  hostLossVerdict,
} from "../../domain/serve/host_loss.ts";
import {
  HostedWorkspace,
  type HostedWorkspaceRepository,
  type HostedWorkspaceWanted,
} from "../../domain/serve/hosted_workspace.ts";
import type { ObservedServeState } from "../../domain/serve/managed_serve.ts";
import type { PendingGrant } from "../../domain/serve/pending_grant.ts";
import type { WorkspaceOwnerLock } from "../../infrastructure/persistence/workspace_owner_lock.ts";
import type {
  WorkspaceLogFollower,
  WorkspaceLogLine,
} from "./workspace_log_follower.ts";
import {
  ATTACH_POLL_MS,
  findHost,
  type HostFinderDeps,
  type HostFinderEvent,
  hostRefusal,
} from "./host_finder.ts";

export const VIA_HOST_COMMAND = "swamp serve --via-host";
export const STATUS_UNREADABLE_WAIT_MS = 10_000;

export interface AttachedStartDeps extends HostFinderDeps {
  /** host-root's folder by its real path; null when none is recorded */
  readonly rootFolder: () => Promise<string | null>;
  /** the repo by its real path; refuses a folder that is missing or no swamp repo */
  readonly repoFolder: (path: string) => Promise<string>;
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
  /** the OAuth approval the workspace's serve waits on, when it was written for `status` */
  readonly readApproval: (
    name: string,
    status: ObservedWorkspace,
  ) => Promise<PendingGrant | null>;
  readonly writeEnvFile: (name: string) => Promise<void>;
  readonly removeEnvFile: (name: string) => Promise<void>;
  readonly followLog: (name: string) => Promise<WorkspaceLogFollower>;
  /** a cleanup step that failed, which never replaces the error that ended the run */
  readonly warn: (message: string, error: unknown) => void;
}

export type AttachedStartEvent =
  | HostFinderEvent
  | { readonly kind: "deprecated-variable"; readonly message: string }
  /** the host this owner followed is gone, and it waits for one or starts one */
  | {
    readonly kind: "host-lost";
    readonly why: "restart" | "daemon" | "died";
    readonly logPath: string;
  }
  | { readonly kind: "host-back" }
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
  /** a person has to approve this in a browser before the workspace can start */
  | ({ readonly kind: "approval"; readonly name: string } & PendingGrant)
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
  /** when this owner saw a detached host die, in ms since the epoch */
  deaths: number[];
}

/** the env file and owner lock are released on every exit, including a throw */
export async function* runAttachedStart(
  repoDir: string,
  deps: AttachedStartDeps,
): AsyncGenerator<AttachedStartEvent> {
  const held: Held = {
    stage: "none",
    name: null,
    lock: null,
    mine: null,
    deaths: [],
  };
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
  // before a host is started, which would outlive the refusal
  const folder = await deps.repoFolder(repoDir);
  const root = await deps.rootFolder();
  if (root !== null && root === folder) {
    // with root: set, host-root is not what the host serves at its address
    await deps.refuseHostRoot();
    throw markErrorPaths(
      new UserError(
        `${folder} is the serve host's own root workspace, host-root, which the host serves at its own address. Run swamp serve --via-host in another repo, or manage host-root with swamp serve host.`,
      ),
      [folder],
    );
  }
  const hostAddress = yield* findHost(deps);
  const registered = await deps.importRepo(repoDir);
  const name = registered.name;
  const addressOn = (host: string) => `${host.replace(/\/+$/, "")}/w/${name}`;
  let address = addressOn(hostAddress);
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
  let freshAfter: string | undefined;
  let asked: string | null = null;
  while (true) {
    for (const entry of await follower.poll()) {
      yield entry.kind === "line"
        ? { kind: "log", line: entry.line }
        : { kind: "log-skipped", count: entry.count };
    }
    const hostRecord = await deps.readHostRecord();
    const record = readOrUndefined(await deps.repository.findByName(name));
    const status = await deps.readStatus(name);
    const verdict = followVerdict({
      record,
      status,
      hostLive: isLive(hostRecord),
      mine: held.mine!,
      readyBefore,
      freshAfter,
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
        }. Fix the cause, then run swamp serve --via-host again.`,
      );
    }
    if (verdict.kind === "host-gone") {
      const lostAt = deps.now().toISOString();
      const back = yield* awaitHost(deps, held, name, hostRecord);
      address = addressOn(back.hostAddress);
      // a draining host still reports, and the next one may report before this owner sees it back
      freshAfter = back.goneAt === null
        ? lostAt
        : new Date(back.goneAt).toISOString();
      shown = null;
      continue;
    }
    if (verdict.kind === "waiting" && verdict.state === "starting" && status) {
      const grant = await deps.readApproval(name, status);
      if (grant !== null && grant.userCode !== asked) {
        asked = grant.userCode;
        yield { kind: "approval", name, ...grant };
      }
    }
    await deps.sleep(ATTACH_POLL_MS, deps.signal);
  }
}

/** what a gone host's owner does until one runs again; returns once attached to it */
async function* awaitHost(
  deps: AttachedStartDeps,
  held: Held,
  name: string,
  lost: HostRecordView,
): AsyncGenerator<
  AttachedStartEvent,
  { readonly goneAt: number | null; readonly hostAddress: string }
> {
  let downSince: number | null = null;
  let announced: string | null = null;
  /** when the old host was first seen gone, after which it reports nothing */
  let goneAt: number | null = null;
  // judged from the record that showed the loss, so a death another owner restarted still counts here
  let next: HostRecordView | null = lost;
  while (true) {
    const record = next ?? await deps.readHostRecord();
    next = null;
    const now = deps.now().getTime();
    const down = record.kind !== "found" || record.liveness !== "live";
    downSince = down ? downSince ?? now : null;
    if (down) goneAt ??= now;
    const verdict = hostLossVerdict({
      record,
      downForMs: downSince === null ? 0 : now - downSince,
      deaths: held.deaths,
      now,
    });
    switch (verdict.kind) {
      case "back":
        yield { kind: "host-back" };
        return { goneAt, hostAddress: yield* findHost(deps) };
      case "wait":
        if (announced !== verdict.why) {
          announced = verdict.why;
          yield {
            kind: "host-lost",
            why: verdict.why,
            logPath: deps.hostLogPath,
          };
        }
        await deps.sleep(ATTACH_POLL_MS, deps.signal);
        continue;
      case "restart":
        held.deaths.push(now);
        yield { kind: "host-lost", why: "died", logPath: deps.hostLogPath };
        return { goneAt, hostAddress: yield* findHost(deps, downSince) };
      case "exit":
        throw hostLost(
          verdict.why,
          verdict.detail,
          name,
          verdict.why === "second-death" ? await deps.readHostLogTail() : [],
          deps.hostLogPath,
          deps.stateDir,
        );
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
    `${read.reason}. Fix or remove it, then run swamp serve --via-host again; workspace ${name} is left as it is.`,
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
    `Workspace ${name} is being deleted by the serve host, so it cannot be attached. Wait until it is gone, then run swamp serve --via-host again.`,
  );
}

function hostLost(
  why: HostLossExit,
  detail: string | null,
  name: string,
  logTail: readonly string[],
  logPath: string,
  stateDir: string,
): UserError {
  switch (why) {
    case "stopped":
      return new UserError(
        `The serve host was stopped, so workspace ${name} no longer runs. Run swamp serve --via-host again to start a host and serve it.`,
      );
    case "second-death": {
      const tail = logTail.length === 0
        ? ` Its log ${logPath} is empty or missing.`
        : ` The end of its log, ${logPath}:\n${
          logTail.map((line) => `  ${line}`).join("\n")
        }`;
      return markErrorPaths(
        new UserError(
          `The serve host started in the background died again within ${
            HOST_DEATH_WINDOW_MS / 60_000
          } minutes of its restart, so workspace ${name} no longer runs and the host is not restarted again.${tail}`,
        ),
        [logPath],
      );
    }
    case "daemon":
      return new UserError(
        `The serve host run by the swamp serve host daemon did not come back within ${
          HOST_LOSS_WAIT_MS / 1000
        } s, so workspace ${name} no longer runs. Check it with swamp serve host daemon status, then run swamp serve --via-host again.`,
      );
    case "foreground":
      return new UserError(
        `The serve host run in a terminal stopped, so workspace ${name} no longer runs. Start it again with swamp serve host, then run swamp serve --via-host again.`,
      );
    case "gone":
      return new UserError(
        `The serve host stopped, so workspace ${name} no longer runs. Run swamp serve --via-host again to start a host and serve it.`,
      );
    case "unreadable":
      return hostRefusal("unreadable", detail, stateDir, VIA_HOST_COMMAND);
  }
}
