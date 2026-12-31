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

import { UserError } from "../../domain/errors.ts";
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import type { HostedWorkspaceRead } from "../../domain/serve/hosted_workspace.ts";
import {
  type LocalServeMark,
  type ServeAuthFound,
  serveAuthVerdict,
  workspaceAddress,
} from "../../domain/serve/local_serve.ts";
import type { HostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import type { HostFinderEvent } from "./host_finder.ts";
import type { LocalSignInOutcome } from "./local_sign_in.ts";
import { ROOT_WORKSPACE_NAME, SERVE_CONFIG_PATH } from "./root_workspace.ts";

export const LOCAL_UP_COMMAND = "swamp serve local up";
export const LOCAL_READY_WAIT_MS = 120_000;
const READY_POLL_MS = 250;

export interface LocalRepoFacts {
  /** by its real path */
  readonly folder: string;
  /** null when the repo is not a registered workspace */
  readonly registeredName: string | null;
  readonly serverAddress: string | null;
  readonly sharedDatastore: boolean;
  /** behaviors whose type declares a lifecycle */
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
  readonly servedElsewhere: (folder: string) => Promise<boolean>;
  readonly hostRecord: () => Promise<HostRecordView>;
  readonly hasSignIn: (address: string) => Promise<boolean>;

  readonly register: (folder: string) => Promise<string>;
  readonly writeTokenAuth: (folder: string, username: string) => Promise<void>;
  /** no host runs: makes the root if it is missing and signs this user in before a serve holds its data */
  readonly prepareRoot: (
    address: string,
    username: string,
  ) => Promise<LocalSignInOutcome>;
  /** through the running root */
  readonly renewSignIn: (
    address: string,
    username: string,
  ) => Promise<LocalSignInOutcome>;
  readonly findHost: () => AsyncGenerator<HostFinderEvent, string>;
  /** whether the last findHost installed the login service */
  readonly installedService: () => boolean;
  /** whether the root answers; a host listens before its root is ready */
  readonly rootAnswers: (address: string) => Promise<boolean>;
  readonly mark: (name: string) => Promise<LocalServeMark | null>;
  readonly saveMark: (mark: LocalServeMark) => Promise<void>;
  readonly resume: (address: string, name: string) => Promise<void>;
  readonly status: (name: string) => Promise<HostedWorkspaceStatus | null>;
  readonly checkHealth: (address: string) => Promise<void>;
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
    /** null for a sign-in up does not renew */
    readonly signInExpiresAt: string | null;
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

  const running = await checkWorkspace(repo, hostRuns, deps);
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
    throw new UserError(
      `The serve host's root at ${root.folder} has its own sign-in, and none is stored for you. Run swamp auth server-login --server ${hostAddress}${
        hostRuns ? "" : " once the host runs (swamp serve host)"
      }, then ${LOCAL_UP_COMMAND} again.`,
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

  let signIn: LocalSignInOutcome = { kind: "not-ours" };
  if (root.ours && !hostRuns) {
    signIn = await deps.prepareRoot(hostAddress, username!);
  }
  const address = yield* deps.findHost();
  await waitForRoot(address, deps);
  if (root.ours && hostRuns) {
    signIn = await deps.renewSignIn(address, username!);
  }

  const earlier = await deps.mark(name);
  const installedService = deps.installedService() ||
    (earlier?.installedService ?? false);
  // before the resume: an unmarked served workspace would refuse this repo's own commands
  await deps.saveMark({ name, folder: repo.folder, installedService });
  if (!running) {
    yield { kind: "resuming", name };
    await deps.resume(address, name);
  }
  await waitReady(name, deps);
  const served = workspaceAddress(address, name);
  await deps.checkHealth(served);
  yield {
    kind: "up",
    name,
    folder: repo.folder,
    address: served,
    alreadyRunning: running,
    installedService,
    signInExpiresAt: signIn.kind === "not-ours" ? null : signIn.expiresAt,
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
  if (repo.sharedDatastore) {
    throw new UserError(
      `This repo's datastore is shared with other checkouts, and ${LOCAL_UP_COMMAND} runs only for a repo with a datastore of its own.`,
    );
  }
  if (repo.lifecycles.length === 0) {
    throw new UserError(
      `No behavior in this repo declares a lifecycle, so there is nothing for a local serve to react to. To run a serve here anyway, use swamp serve.`,
    );
  }
}

/** whether the host already runs it, unowned; refuses one that something else serves */
async function checkWorkspace(
  repo: LocalRepoFacts,
  hostRuns: boolean,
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
      ) return true;
    }
  }
  if (await deps.servedElsewhere(repo.folder)) {
    throw new UserError(
      `Another swamp serve already runs on this repo. Stop it, then run ${LOCAL_UP_COMMAND} again.`,
    );
  }
  return false;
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
  return new UserError(
    refusal.why === "unreadable"
      ? `${file} cannot be read: ${refusal.detail}`
      : `The sign-in of ${whose} is off (auth.mode none), so anyone on this computer could run code through it. Set auth.mode to token or oauth in ${file}, with yourself under auth.admins; ${LOCAL_UP_COMMAND} never changes that file.`,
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

async function waitReady(name: string, deps: LocalUpDeps): Promise<void> {
  const until = deps.now() + LOCAL_READY_WAIT_MS;
  while (true) {
    // a status file outlives a killed host, so the host is asked first
    const live = isLive(await deps.hostRecord());
    const status = live ? await deps.status(name) : null;
    if (status?.wanted === "active") {
      if (status.state === "ready") return;
      if (status.state === "failed") {
        throw new UserError(
          `The serve of ${name} did not start: ${
            status.reason ?? "it gave no reason"
          }`,
        );
      }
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
