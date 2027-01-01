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
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import type { HostedWorkspaceRead } from "../../domain/serve/hosted_workspace.ts";
import {
  type DatastoreServe,
  datastoreServedRefusal,
  datastoreSignInHint,
  type LocalDatastore,
  localDatastoreRefusal,
  type LocalHostLasts,
  localHostLasts,
  type LocalServeMark,
  type ServeAuthFound,
  serveAuthVerdict,
  workspaceAddress,
} from "../../domain/serve/local_serve.ts";
import type { HostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import type { HostFinderEvent } from "./host_finder.ts";
import { LOCAL_DOWN_COMMAND, waitStopped } from "./local_down_runner.ts";
import type { LocalSignInOutcome } from "./local_sign_in.ts";
import { ROOT_WORKSPACE_NAME, SERVE_CONFIG_PATH } from "./root_workspace.ts";

export const LOCAL_UP_COMMAND = "swamp serve local up";
export const LOCAL_READY_WAIT_MS = 120_000;
const READY_POLL_MS = 250;
/** a bucket is asked over the network */
const OTHER_SERVE_POLL_MS = 5_000;

export interface LocalRepoFacts {
  /** by its real path */
  readonly folder: string;
  /** null when the repo is not a registered workspace */
  readonly registeredName: string | null;
  readonly serverAddress: string | null;
  /** null when .swamp.yaml names a server, which then has the datastore */
  readonly datastore: LocalDatastore | null;
  /** types that have a lifecycle, with or without a behavior yet */
  readonly lifecycles: readonly string[];
}

export interface LocalRootFacts {
  /** null for a root the host would make on its start */
  readonly folder: string | null;
  /** up made it, or began to: its sign-in is up's to write and to renew */
  readonly ours: boolean;
}

export interface LocalUpDeps {
  readonly repo: () => Promise<LocalRepoFacts>;
  /** the signed-in club username, or null */
  readonly username: () => Promise<string | null>;
  /** throws what a host start would refuse; the address clients use */
  readonly hostAddress: () => Promise<string>;
  readonly root: () => Promise<LocalRootFacts>;
  readonly auth: (folder: string) => ServeAuthFound;
  readonly wanted: (name: string) => Promise<HostedWorkspaceRead>;
  readonly terminalOwns: (name: string) => Promise<boolean>;
  /** throws where a shared datastore's lease cannot be read */
  readonly otherServe: (folder: string) => Promise<DatastoreServe | null>;
  readonly hostRecord: () => Promise<HostRecordView>;
  readonly hasSignIn: (address: string) => Promise<boolean>;

  readonly register: (folder: string) => Promise<string>;
  readonly writeTokenAuth: (folder: string, username: string) => Promise<void>;
  /** makes the root if it is missing and signs this user in before a serve holds its data; null once a host runs */
  readonly prepareRoot: (
    address: string,
    username: string,
  ) => Promise<LocalSignInOutcome | null>;
  /** through the running root */
  readonly renewSignIn: (
    address: string,
    username: string,
  ) => Promise<LocalSignInOutcome>;
  readonly findHost: (
    /** called before a login service is installed, so a crash never leaves one unclaimed */
    claimService: () => Promise<void>,
  ) => AsyncGenerator<HostFinderEvent, string>;
  /** whether the root answers; a host listens before its root is ready */
  readonly rootAnswers: (address: string) => Promise<boolean>;
  readonly mark: (name: string) => Promise<LocalServeMark | null>;
  readonly saveMark: (mark: LocalServeMark) => Promise<void>;
  readonly resume: (address: string, name: string) => Promise<void>;
  readonly suspend: (address: string, name: string) => Promise<void>;
  /** as swamp serve local down --force, so a login service goes only by this repo's mark */
  readonly undo: () => Promise<void>;
  readonly status: (name: string) => Promise<HostedWorkspaceStatus | null>;
  readonly checkHealth: (address: string) => Promise<void>;
  /** whether the user's services run while they are signed out; null off Linux or with no answer */
  readonly lingering: () => Promise<boolean | null>;
  /** what is wrong with a serve that runs, such as a missing grant */
  readonly problems: () => Promise<readonly string[]>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export type LocalUpEvent =
  | HostFinderEvent
  | {
    readonly kind: "auth-written";
    readonly folder: string;
    readonly username: string;
  }
  | {
    readonly kind: "registered";
    readonly name: string;
    readonly folder: string;
  }
  | { readonly kind: "resuming"; readonly name: string }
  | {
    readonly kind: "up";
    readonly name: string;
    readonly folder: string;
    readonly address: string;
    readonly alreadyRunning: boolean;
    readonly installedService: boolean;
    readonly hostLasts: LocalHostLasts | null;
    /** null for a sign-in up does not renew */
    readonly signInExpiresAt: string | null;
    readonly problems: readonly string[];
  };

/** every check comes before any change, and a run cut short is finished by the next */
export async function* runLocalUp(
  deps: LocalUpDeps,
): AsyncGenerator<LocalUpEvent> {
  const repo = await deps.repo();
  refuseRepo(repo);
  const username = await deps.username();
  const hostAddress = await deps.hostAddress();
  const root = await deps.root();
  const hostRuns = isLive(await deps.hostRecord());
  if (root.folder === repo.folder) {
    throw new UserError(
      `This repo is the serve host's own root, which the host already serves at ${hostAddress}. Run ${LOCAL_UP_COMMAND} in the repo you work in.`,
    );
  }

  // read before a host is started, which may bring the serve up by itself: the resume then changes nothing
  const before = repo.registeredName === null
    ? null
    : await deps.status(repo.registeredName);
  const shared = repo.datastore?.shared === true;
  const running = await checkWorkspace(repo, hostRuns, before, deps);
  const repoAuth = serveAuthVerdict(deps.auth(repo.folder), !running);
  if (repoAuth.kind === "refuse") throw authRefusal(repo.folder, repoAuth);
  const rootAuth = root.folder === null
    ? { kind: "write-token" as const }
    : serveAuthVerdict(deps.auth(root.folder), root.ours && !hostRuns);
  if (rootAuth.kind === "refuse") {
    throw authRefusal(root.folder!, rootAuth, "the serve host's root");
  }
  const needsUsername = repoAuth.kind === "write-token" || root.ours;
  if (needsUsername && username === null) {
    throw new UserError(
      `${LOCAL_UP_COMMAND} signs you in to the local serve under your swamp-club username, and you are not signed in. Run swamp auth login first.`,
    );
  }
  if (!root.ours && !await deps.hasSignIn(hostAddress)) {
    throw markErrorPaths(
      new UserError(
        `The serve host's root at ${root.folder} has its own sign-in, and none is stored for you. Run swamp auth server-login --server ${hostAddress}${
          hostRuns ? "" : " once the host runs (swamp serve host)"
        }, then ${LOCAL_UP_COMMAND} again.`,
      ),
      [root.folder ?? undefined],
    );
  }

  const name = repo.registeredName ?? await deps.register(repo.folder);
  if (repo.registeredName === null) {
    yield { kind: "registered", name, folder: repo.folder };
  }
  if (repoAuth.kind === "write-token") {
    await deps.writeTokenAuth(repo.folder, username!);
    yield { kind: "auth-written", folder: repo.folder, username: username! };
  }

  // null where the running root is to be asked, as when another up started the host meanwhile
  let signIn: LocalSignInOutcome | null = root.ours
    ? null
    : { kind: "not-ours" };
  if (root.ours && !hostRuns) {
    signIn = await deps.prepareRoot(hostAddress, username!);
  }
  const earlier = await deps.mark(name);
  let mark: LocalServeMark = {
    name,
    folder: repo.folder,
    installedService: earlier?.installedService ?? false,
  };
  const address = yield* deps.findHost(async () => {
    mark = { ...mark, installedService: true };
    await deps.saveMark(mark);
  });
  await waitForRoot(address, deps);
  signIn ??= await deps.renewSignIn(address, username!);

  // before the resume: an unmarked served workspace would refuse this repo's own commands
  await deps.saveMark(mark);
  // the host gives up on a serve that failed too often, until it is resumed
  const retrying = running && shared && before?.state === "backoff" &&
    // its last try may have worked meanwhile
    (await deps.status(name))?.state !== "ready";
  const resumes = !running || retrying || before?.state === "failed";
  if (resumes) {
    yield { kind: "resuming", name };
    if (retrying) {
      // only a stopped serve starts with serve.env as it is now
      try {
        await deps.suspend(address, name);
        await waitStopped(name, deps);
      } catch (error) {
        // a marked repo that is suspended would refuse its own commands
        await deps.resume(address, name).catch(() => {});
        throw error;
      }
    }
    await deps.resume(address, name);
  }
  try {
    await waitReady(name, deps, {
      staleStatusAt: resumes ? before?.updatedAt : undefined,
      sharedFolder: shared ? repo.folder : undefined,
    });
  } catch (error) {
    if (!shared || !(error instanceof ServeStartError)) throw error;
    throw await sharedStartError(error, repo, deps, resumes);
  }
  const served = workspaceAddress(address, name);
  await deps.checkHealth(served);
  yield {
    kind: "up",
    name,
    folder: repo.folder,
    address: served,
    alreadyRunning: running,
    installedService: mark.installedService,
    hostLasts: localHostLasts({
      record: await deps.hostRecord(),
      installedService: mark.installedService,
      lingering: mark.installedService ? await deps.lingering() : null,
    }),
    signInExpiresAt: signIn.kind === "not-ours" ? null : signIn.expiresAt,
    problems: await deps.problems(),
  };
}

function isLive(record: HostRecordView): boolean {
  return record.kind === "found" && record.liveness === "live";
}

function refuseRepo(repo: LocalRepoFacts): void {
  if (repo.serverAddress !== null) {
    throw new UserError(
      `This repo's .swamp.yaml sends its commands to a server (serverAddress), so a local serve would not be used. Remove serverAddress to run one here.`,
    );
  }
  const refusal = repo.datastore && localDatastoreRefusal(repo.datastore);
  if (refusal) {
    throw markErrorPaths(new UserError(refusal), [
      repo.datastore?.path ?? undefined,
    ]);
  }
  if (repo.lifecycles.length === 0) {
    throw new UserError(
      `No behavior type in this repo has a lifecycle, so there is nothing for a local serve to react to. To run a serve here anyway, use swamp serve.`,
    );
  }
}

/** whether the host already runs it, unowned; refuses one that something else serves */
async function checkWorkspace(
  repo: LocalRepoFacts,
  hostRuns: boolean,
  status: HostedWorkspaceStatus | null,
  deps: LocalUpDeps,
): Promise<boolean> {
  const name = repo.registeredName;
  if (name === ROOT_WORKSPACE_NAME) {
    throw new UserError(
      `The name ${ROOT_WORKSPACE_NAME} is the serve host's own.`,
    );
  }
  if (name !== null) {
    const read = await deps.wanted(name);
    if (read.kind === "unreadable") throw new UserError(read.reason);
    if (read.kind === "found") {
      if (
        read.workspace.start === "attached" && await deps.terminalOwns(name)
      ) {
        throw new UserError(
          `A terminal running swamp serve --via-host serves this workspace. Stop it with Ctrl-C there, then run ${LOCAL_UP_COMMAND} again.`,
        );
      }
      if (
        hostRuns && read.workspace.wanted === "active" &&
        read.workspace.start !== "attached"
      ) {
        await refuseWhileOtherLeads(repo, status, deps);
        return true;
      }
    }
  }
  const other = await deps.otherServe(repo.folder);
  if (other !== null) {
    throw new UserError(
      repo.datastore?.shared === true
        ? `${
          datastoreServedRefusal(other, LOCAL_UP_COMMAND)
        }\nNothing was changed.`
        : `Another swamp serve already runs on this repo. Stop it, then run ${LOCAL_UP_COMMAND} again.`,
    );
  }
  return false;
}

/** a serve that waits for another keeps its place, which a new start would lose */
async function refuseWhileOtherLeads(
  repo: LocalRepoFacts,
  status: HostedWorkspaceStatus | null,
  deps: LocalUpDeps,
): Promise<void> {
  const down = status?.state === "backoff" || status?.state === "failed";
  if (!down || repo.datastore?.shared !== true) return;
  const other = await deps.otherServe(repo.folder);
  if (other === null) return;
  throw new UserError(
    `${datastoreServedRefusal(other, LOCAL_UP_COMMAND)}\nNothing was changed.${
      status.state === "backoff"
        ? " The repo was up before, so its serve goes on once that one has stopped."
        : ` Once that serve has stopped, run ${LOCAL_UP_COMMAND} again: this repo's serve failed too often to go on by itself.`
    }`,
  );
}

function authRefusal(
  folder: string,
  refusal: {
    readonly why: "none" | "unreadable";
    readonly detail: string | null;
  },
  whose = "this repo",
): UserError {
  const file = `${folder}/${SERVE_CONFIG_PATH}`;
  return markErrorPaths(
    new UserError(
      refusal.why === "unreadable"
        ? `${file} cannot be read: ${refusal.detail}`
        : `The sign-in of ${whose} is off (auth.mode none), so anyone on this computer could run code through it. Set auth.mode to token or oauth in ${file}, with yourself under auth.admins; ${LOCAL_UP_COMMAND} never changes that file.`,
    ),
    [file],
  );
}

async function waitForRoot(address: string, deps: LocalUpDeps): Promise<void> {
  const until = deps.now() + LOCAL_READY_WAIT_MS;
  while (!await deps.rootAnswers(address)) {
    if (deps.now() >= until) {
      throw new UserError(
        `The serve host runs, but its root at ${address} did not answer after ${
          LOCAL_READY_WAIT_MS / 1000
        } s. Its log says why: swamp serve host status names the state folder that holds it.`,
      );
    }
    await deps.sleep(READY_POLL_MS);
  }
}

/** the serve said why it did not start */
class ServeStartError extends UserError {}

/** on a shared datastore a host would retry for good, so a start that up asked for is undone and the cause named */
async function sharedStartError(
  failure: ServeStartError,
  repo: LocalRepoFacts,
  deps: LocalUpDeps,
  undoes: boolean,
): Promise<UserError> {
  // the failed serve has ended, so a lease held now is another's
  const other = await deps.otherServe(repo.folder).catch(() => null);
  const cause = other !== null
    ? datastoreServedRefusal(other, LOCAL_UP_COMMAND)
    : [failure.message, datastoreSignInHint(repo.datastore, repo.folder)]
      .filter((line) => line !== null).join("\n");
  if (!undoes) {
    return new UserError(
      `${cause}\nThe repo was up before, so the serve host keeps trying. To stop it, run ${LOCAL_DOWN_COMMAND}.`,
    );
  }
  try {
    await deps.undo();
    return new UserError(`${cause}\nThe repo is not served.`);
  } catch (error) {
    return new UserError(
      `${cause}\nThe serve host may keep trying, since stopping it failed: ${
        error instanceof Error ? error.message : String(error)
      }. Run ${LOCAL_DOWN_COMMAND}.`,
    );
  }
}

async function waitReady(
  name: string,
  deps: LocalUpDeps,
  options: {
    /** a status from before this up says nothing of the new start */
    readonly staleStatusAt: string | undefined;
    /** the repo's, where its datastore is shared */
    readonly sharedFolder: string | undefined;
  },
): Promise<void> {
  const { staleStatusAt, sharedFolder } = options;
  const until = deps.now() + LOCAL_READY_WAIT_MS;
  let askOtherAt = deps.now() + OTHER_SERVE_POLL_MS;
  while (true) {
    // a status file outlives a killed host, so the host is asked first
    const live = isLive(await deps.hostRecord());
    const status = live ? await deps.status(name) : null;
    if (status?.wanted === "active" && status.updatedAt !== staleStatusAt) {
      if (status.state === "ready") return;
      if (
        status.state === "failed" ||
        (sharedFolder !== undefined && status.state === "backoff")
      ) {
        throw new ServeStartError(
          `The serve of ${name} did not start: ${
            status.reason ?? "it gave no reason"
          }`,
        );
      }
    }
    if (sharedFolder !== undefined && deps.now() >= askOtherAt) {
      // one that publishes an address is followed, and then never gets ready here
      const other = await deps.otherServe(sharedFolder).catch(() => null);
      if (other !== null && !other.onThisComputer) {
        throw new ServeStartError("Another serve took the datastore.");
      }
      askOtherAt = deps.now() + OTHER_SERVE_POLL_MS;
    }
    if (deps.now() >= until) {
      throw new UserError(
        `The serve of ${name} was not ready after ${
          LOCAL_READY_WAIT_MS / 1000
        } s${
          status?.reason ? `: ${status.reason}` : ""
        }. It may still start: see swamp serve local status.`,
      );
    }
    await deps.sleep(READY_POLL_MS);
  }
}
