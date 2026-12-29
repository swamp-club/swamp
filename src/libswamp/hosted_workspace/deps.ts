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

import { ensureDir } from "@std/fs";
import { UserError } from "../../domain/errors.ts";
import type { AuthMode } from "../../domain/access/serve_auth_config.ts";
import {
  HostedWorkspace,
  type HostedWorkspaceRead,
  type HostedWorkspaceRepository,
  type HostedWorkspaceStart,
  type HostedWorkspaceWanted,
} from "../../domain/serve/hosted_workspace.ts";
import {
  heldByOf,
  type HostedWorkspaceHeldBy,
  NO_OWNER_REASON,
} from "../../domain/serve/workspace_held_by.ts";
import type { ObservedServeState } from "../../domain/serve/managed_serve.ts";
import type { HostedRepoFactsProps } from "../../domain/serve/hosted_repo_facts.ts";
import type { PendingGrant } from "../../domain/serve/pending_grant.ts";
import type { HostedWorkspaceRefusal } from "../../domain/serve/workspace_refusal.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import {
  HostedWorkspaceFileRepository,
  hostedWorkspaceLock,
} from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { scanWorkspaces } from "../../infrastructure/persistence/hosted_workspace_folder_scan.ts";
import {
  type HostedWorkspaceFacts,
  type HostedWorkspaceStatus,
  type HostedWorkspaceStatusRead,
  readHostedWorkspaceApproval,
  readHostedWorkspaceFacts,
  readHostedWorkspaceRepo,
  readHostedWorkspaceRetryAt,
  readHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import type { LibSwampContext } from "../context.ts";
import type { HostedRegistryDeps } from "../workspace/hosted_registration.ts";
import {
  type HostedWorkspaceFolder,
  hostedWorkspaceFolders,
  type HostedWorkspaceOwner,
  readHostedRegistry,
  registryOfRead,
} from "../workspace/hosted_roster.ts";
import type { SwampError } from "../errors.ts";
import { approvalOf, type HostedWorkspaceApproval } from "./approval.ts";

/** who asks; the services do no authorization of their own */
export interface HostedWorkspaceCaller {
  /** user:<sub> in oauth mode, user:<name> in token mode; recorded as creator */
  readonly principal: string;
  /** the provider username, or null when the root knows the caller only by subject */
  readonly username: string | null;
}

/** the root's own access settings, which a new workspace starts from */
export interface HostedWorkspaceRootAccess {
  readonly mode: AuthMode;
  readonly oauthProvider: string | null;
  readonly allowedUsers: readonly string[];
  readonly allowedCollectives: readonly string[];
  /** the root's oauth-resolved-admins map as it holds it in memory */
  readonly nameCache: Readonly<Record<string, string>>;
}

export interface HostedWorkspaceProvisionSpec {
  readonly access: HostedWorkspaceRootAccess;
  /** the new workspace's one admins entry; null in none mode */
  readonly admin: string | null;
  /** in oauth mode, the subject the admins entry names */
  readonly adminSubject: string | null;
}

export interface HostedWorkspaceProvisioner {
  /** sets a repo up in `dir`, which exists and is empty; rejects when it cannot */
  provision(
    dir: string,
    spec: HostedWorkspaceProvisionSpec,
    signal: AbortSignal,
  ): Promise<void>;
}

/** where a host creates: the location swamp workspace create uses */
export interface HostedWorkspacePlacement {
  /** workspaces.dir as set; undefined for the data dir's own folder */
  readonly configuredParent: () => Promise<string | undefined>;
  /** the lock swamp workspace create holds for the name */
  readonly withCreateLock: <T>(
    name: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
}

export interface HostedWorkspaceDeps {
  /** the host's state folder: wanted, status and lock files */
  readonly workspacesDir: string;
  readonly placement: HostedWorkspacePlacement;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly repository: HostedWorkspaceRepository;
  readonly provisioner: HostedWorkspaceProvisioner;
  readonly addressOf: (name: string) => string;
  readonly now: () => Date;
  /** runs `fn` while no other service changes the named workspace */
  readonly withLock: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  readonly provisionTimeoutMs: number;
  readonly workspaceStore: HostedRegistryDeps;
  /** the root's own repo, which is never one of the workspaces */
  readonly rootRepo: string | null;
  /** a gated host's root, whose summaries say who holds a workspace */
  readonly attachedStart: boolean;
  /** a gated host's root only */
  readonly logs?: HostedWorkspaceLogs;
}

export interface HostedWorkspaceLogLine {
  readonly time: string;
  readonly source: string;
  readonly level: string;
  readonly message: string;
}

/** where a read of a log stopped; only the port that gave it reads it */
export interface HostedWorkspaceLogPosition {
  readonly identity: number | null;
  readonly offset: number;
}

export interface HostedWorkspaceLogBatch {
  /** oldest first */
  readonly lines: HostedWorkspaceLogLine[];
  /** lines that were not the host's JSON, counted, never shown */
  readonly skipped: number;
  /** a limit cut a message or left out lines the caller asked for */
  readonly truncated: boolean;
}

export interface HostedWorkspaceLogTail extends HostedWorkspaceLogBatch {
  /** where a follow starts */
  readonly end: HostedWorkspaceLogPosition;
}

/** the folder a log was written for; the host writes its owner before the log */
export type HostedWorkspaceLogOwner =
  | { readonly kind: "absent" }
  | { readonly kind: "found"; readonly folder: string }
  | { readonly kind: "not_a_file" };

/** a root reads its workspaces' logs through this and never writes them */
export interface HostedWorkspaceLogs {
  owner(name: string): Promise<HostedWorkspaceLogOwner>;
  /** null when a file it reads is not regular, or the log rolled during both reads */
  tail(name: string, lines: number): Promise<HostedWorkspaceLogTail | null>;
  follow(
    name: string,
    from: HostedWorkspaceLogPosition,
  ): Promise<{ poll(): Promise<HostedWorkspaceLogBatch> }>;
}

export const DEFAULT_PROVISION_TIMEOUT_MS = 120_000;
const LOCK_WAIT_MARGIN_MS = 30_000;

export function createHostedWorkspaceDeps(options: {
  workspacesDir: string;
  placement: HostedWorkspacePlacement;
  rename?: (from: string, to: string) => Promise<void>;
  provisioner: HostedWorkspaceProvisioner;
  addressOf: (name: string) => string;
  workspaceStore: HostedRegistryDeps;
  rootRepo?: string | null;
  attachedStart?: boolean;
  logs?: HostedWorkspaceLogs;
  provisionTimeoutMs?: number;
  lockWaitMs?: number;
}): HostedWorkspaceDeps {
  const { workspacesDir } = options;
  const provisionTimeoutMs = options.provisionTimeoutMs ??
    DEFAULT_PROVISION_TIMEOUT_MS;
  // a change waits out a create's whole set-up rather than failing beside it
  const lockWaitMs = options.lockWaitMs ??
    provisionTimeoutMs + LOCK_WAIT_MARGIN_MS;
  return {
    workspacesDir,
    placement: options.placement,
    rename: options.rename ?? Deno.rename,
    repository: new HostedWorkspaceFileRepository(workspacesDir),
    provisioner: options.provisioner,
    addressOf: options.addressOf,
    now: () => new Date(),
    withLock: async (name, fn) => {
      await ensureDir(workspacesDir);
      const lock = hostedWorkspaceLock(workspacesDir, name, lockWaitMs);
      try {
        await lock.acquire();
      } catch (error) {
        // the timeout's own message names the lock's host path and holder
        if (error instanceof LockTimeoutError) {
          throw new UserError(
            `Workspace ${name} is busy with another change. Retry in a moment.`,
            "busy",
          );
        }
        throw error;
      }
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    },
    provisionTimeoutMs,
    workspaceStore: options.workspaceStore,
    rootRepo: options.rootRepo ?? null,
    attachedStart: options.attachedStart ?? false,
    ...(options.logs === undefined ? {} : { logs: options.logs }),
  };
}

/** messages reach remote callers, so they name no host path; any other error goes to the host's log */
export function hostedWorkspaceErrorEvent(
  ctx: LibSwampContext,
  error: unknown,
): { kind: "error"; error: SwampError } {
  if (error instanceof UserError) {
    return {
      kind: "error",
      error: {
        code: error.code ?? "user_error",
        message: error.message,
        cause: error,
      },
    };
  }
  ctx.logger.error`A hosted workspace request failed: ${error}`;
  return {
    kind: "error",
    error: {
      code: "host_error",
      message:
        "The host could not complete the request. The host's log has the details.",
      cause: error instanceof Error ? error : new Error(String(error)),
    },
  };
}

export function hostedWorkspaceNotFound(name: string): UserError {
  return new UserError(`No hosted workspace named ${name}.`, "not_found");
}

/** a request refused because the workspace is a repo the host's user registered */
export const OPERATOR_WORKSPACE_CODE = "operator_workspace";

export function operatorWorkspaceUndeletable(name: string): UserError {
  return new UserError(
    `Workspace ${name} is a repo the host's user registered, so no request deletes it. To stop serving it, run swamp workspace remove ${name} on the host; its folder is kept.`,
    OPERATOR_WORKSPACE_CODE,
  );
}

export function registryUnreadableUndeletable(name: string): UserError {
  return new UserError(
    `No workspace can be deleted while the host cannot read its workspace registry, since a registered repo may hold the name or folder of ${name}. Fix the registry on the host, then retry.`,
    OPERATOR_WORKSPACE_CODE,
  );
}

export function ownerUnknownAdminOnly(name: string): UserError {
  return new UserError(
    `The host cannot read its workspace registry, so only the root's admins may suspend or resume workspace ${name} until it can.`,
    OPERATOR_WORKSPACE_CODE,
  );
}

/** a registered repo, or one whose owner cannot be told, for a caller who is not a root admin */
export function adminOnlyRefusal(
  name: string,
  whose: WorkspaceWhose,
  rootAdmin: boolean | undefined,
): UserError | null {
  if (rootAdmin === true) return null;
  if (whose.owner === "operator") return operatorWorkspaceAdminOnly(name);
  if (whose.owner === "unknown") return ownerUnknownAdminOnly(name);
  return null;
}

export function operatorWorkspaceAdminOnly(name: string): UserError {
  return new UserError(
    `Workspace ${name} is a repo the host's user registered, so only the root's admins may suspend or resume it.`,
    OPERATOR_WORKSPACE_CODE,
  );
}

export interface HostedWorkspaceSummary {
  readonly name: string;
  readonly address: string;
  /** null when the wanted file cannot be read */
  readonly wanted: HostedWorkspaceWanted | null;
  /** what the host last observed; null before the host has written a status */
  readonly state: ObservedServeState | null;
  readonly restarts: number | null;
  /** fixed text per state; the host's own reason stays in its status file */
  readonly reason: string | null;
  /** host for one a request created, operator for any other registered repo */
  readonly owner?: HostedWorkspaceOwner;
  /** sent by a gated host's root only; null when the wanted file cannot be read */
  readonly start?: HostedWorkspaceStart | null;
  /** sent by a gated host's root only; null when either file cannot be read */
  readonly heldBy?: HostedWorkspaceHeldBy | null;
  /** sent by a gated host's root only; null when the wanted file names no time or cannot be read */
  readonly changedAt?: string | null;
  /** sent by a gated host's root only: when the host last wrote its status file; null when there is none or it cannot be read */
  readonly observedAt?: string | null;
  /** sent by a gated host's root only: when the host next starts it, set only in backoff */
  readonly retryAt?: string | null;
  /** sent by a gated host's root only: what its serve last reported, running or not; null when the host has not seen it listen */
  readonly authMode?: AuthMode | null;
  /** sent by a gated host's root only: when the code of the OAuth approval its serve waits on expires; null when it waits on none */
  readonly approvalExpiresAt?: string | null;
  /** sent by a gated host's root on list only: what this caller may change */
  readonly allowed?: HostedWorkspaceAllowed;
}

export interface HostedWorkspaceAllowed {
  readonly suspend: boolean;
  readonly resume: boolean;
  readonly delete: boolean;
  /** get gives this caller the code of a pending OAuth approval */
  readonly approve: boolean;
}

export interface HostedWorkspaceActionCaller {
  readonly rootAdmin: boolean;
  /** admin on workspace:<name> */
  readonly adminOn: (name: string) => boolean;
  /** may see a pending approval's code, as the request handler decides it for get too */
  readonly mayApprove: (name: string) => boolean;
}

/** a caller who may give a workspace's OAuth approval */
export interface HostedWorkspaceApprover {
  /** the provider the root signs its own callers in with; null outside oauth mode */
  readonly rootProvider: string | null;
}

export interface HostedWorkspaceDetail extends HostedWorkspaceSummary {
  /** sent by a gated host's root only; null unless a request created it and its wanted file names who */
  readonly creator?: string | null;
  /** set only while it is ready; this and the next three are sent by a gated host's root only */
  readonly upSince?: string | null;
  /** its last exit since the host started; code is null for a signal, or a serve that could not be started */
  readonly lastExit?:
    | { readonly code: number | null; readonly at: string }
    | null;
  /** why the host will not run it; null when it will, or for a cause with no name */
  readonly refusal?: HostedWorkspaceRefusal | null;
  /** null when the registry cannot be read or names no time */
  readonly registeredAt?: string | null;
  /** sent by a gated host's root to its admins only: the one host path a reply holds */
  readonly folder?: string | null;
  /** sent by a gated host's root only: how its repo is set up, as its serve last reported, running or not */
  readonly repo?: HostedWorkspaceRepo | null;
  /** sent by a gated host's root only, to a caller who may give the approval; null when its serve waits on none */
  readonly approval?: HostedWorkspaceApproval | null;
}

export interface HostedWorkspaceRepo extends HostedRepoFactsProps {
  readonly reportedAt: string;
}

export async function summarizeHostedWorkspace(
  deps: HostedWorkspaceDeps,
  name: string,
  owner?: HostedWorkspaceOwner,
): Promise<HostedWorkspaceSummary> {
  return (await readHostedWorkspace(deps, name, owner)).summary;
}

async function readHostedWorkspace(
  deps: HostedWorkspaceDeps,
  name: string,
  owner: HostedWorkspaceOwner | undefined,
): Promise<{
  summary: HostedWorkspaceSummary;
  wanted: HostedWorkspaceRead;
  facts: HostedWorkspaceFacts | null;
  grant: PendingGrant | null;
}> {
  const [wanted, status] = await Promise.all([
    deps.repository.findByName(name),
    readHostedWorkspaceStatus(deps.workspacesDir, name),
  ]);
  const found = status.kind === "found" ? status.status : null;
  // after the status file, so a list of many workspaces opens no more files at once
  const facts = deps.attachedStart && found !== null
    ? await readHostedWorkspaceFacts(deps.workspacesDir, name, found)
    : null;
  const grant = deps.attachedStart && found !== null
    ? await readHostedWorkspaceApproval(
      deps.workspacesDir,
      name,
      found,
      deps.now(),
    )
    : null;
  const reason = wanted.kind === "unreadable"
    ? "Its wanted file cannot be read, so the host leaves it as it is."
    : status.kind === "unreadable"
    ? "Its status file cannot be read."
    : found === null
    ? null
    : reasonShown(found, deps.logs !== undefined);
  const wantedShown = wanted.kind === "found"
    ? wanted.workspace.wanted
    : wanted.kind === "absent"
    // the host starts no registered repo without a wanted file
    ? owner === "operator" ? "suspended" : "active"
    : null;
  const summary: HostedWorkspaceSummary = {
    name,
    address: deps.addressOf(name),
    wanted: wantedShown,
    state: found?.state ?? null,
    restarts: found?.restarts ?? null,
    reason,
    ...(owner === undefined ? {} : { owner }),
    ...(deps.attachedStart
      ? {
        ...holderOf(wanted, wantedShown, status),
        retryAt: found === null
          ? null
          : await readHostedWorkspaceRetryAt(deps.workspacesDir, name, found),
        authMode: facts?.authMode ?? null,
        approvalExpiresAt: grant?.expiresAt ?? null,
      }
      : {}),
  };
  return { summary, wanted, facts, grant };
}

function holderOf(
  wanted: HostedWorkspaceRead,
  wantedShown: HostedWorkspaceWanted | null,
  status: HostedWorkspaceStatusRead,
): Pick<
  HostedWorkspaceSummary,
  "start" | "heldBy" | "changedAt" | "observedAt"
> {
  const observedAt = status.kind === "found" ? status.status.updatedAt : null;
  if (wanted.kind === "unreadable" || wantedShown === null) {
    return { start: null, heldBy: null, changedAt: null, observedAt };
  }
  const record = wanted.kind === "found" ? wanted.workspace : null;
  const start = record?.start ?? null;
  const heldBy = status.kind === "unreadable" ? null : heldByOf({
    start,
    wanted: wantedShown,
    statusReason: status.kind === "found" ? status.status.reason : undefined,
  });
  return {
    start,
    heldBy,
    changedAt: record?.changedAt ?? null,
    observedAt,
  };
}

// the host's reason can hold host paths and the serve's own stderr, which a
// lifecycle caller may not read, so only the state it came with is described
function reasonShown(
  status: HostedWorkspaceStatus,
  hasLog: boolean,
): string | null {
  if (status.reason === null) return null;
  const details = hasLog
    ? "see its log, or run swamp serve host status on the host's machine, for the details."
    : "run swamp serve host status on the host's machine for the details.";
  if (status.wanted === "deleted") {
    // the host's own error, which the workspace's log never holds
    return "Removing it failed, and the host tries again at every rescan; run swamp serve host status on the host's machine for the details.";
  }
  // the host writes no owner over the serve's own reason, so a serve that kept exiting is told by its state
  if (status.state === "failed") {
    return `Its serve kept exiting, so the host stopped restarting it. Resume it to try again; ${details}`;
  }
  if (status.reason === NO_OWNER_REASON) {
    return "Its terminal closed, so the host stopped it.";
  }
  if (status.state === "backoff") {
    return "Its serve exited, and the host starts it again shortly.";
  }
  return `The host reported a problem with it; ${details}`;
}

/** the summary of a name as list and get show it */
export async function summarizeListedName(
  deps: HostedWorkspaceDeps,
  names: { workspaces: ReadonlyMap<string, HostedWorkspaceFolder> },
  name: string,
): Promise<HostedWorkspaceSummary> {
  return await summarizeHostedWorkspace(
    deps,
    name,
    names.workspaces.get(name)?.owner,
  );
}

// read without the lock, so it is a hint: each request decides again under it
export async function summarizeForCaller(
  deps: HostedWorkspaceDeps,
  names: {
    workspaces: ReadonlyMap<string, HostedWorkspaceFolder>;
    registryRead: boolean;
  },
  name: string,
  caller: HostedWorkspaceActionCaller,
): Promise<HostedWorkspaceSummary> {
  const listing = names.workspaces.get(name);
  const { summary, wanted } = await readHostedWorkspace(
    deps,
    name,
    listing?.owner,
  );
  const admin = caller.adminOn(name);
  const may = (change: HostedWorkspaceChange) =>
    admin &&
    changeOutcome(name, change, listing, names, wanted, deps.now).kind ===
      "changed";
  return {
    ...summary,
    allowed: {
      suspend: may(suspendChange(caller.rootAdmin)),
      resume: may(resumeChange(caller.rootAdmin)),
      delete: may(deleteChange),
      approve: caller.mayApprove(name),
    },
  };
}

// list is open to any authenticated principal, so only get, which needs read on the workspace, says these
export async function describeListedName(
  deps: HostedWorkspaceDeps,
  names: { workspaces: ReadonlyMap<string, HostedWorkspaceFolder> },
  name: string,
  rootAdmin: boolean,
  approver: HostedWorkspaceApprover | undefined,
): Promise<HostedWorkspaceDetail> {
  const listing = names.workspaces.get(name);
  const owner = listing?.owner;
  const { summary, wanted, facts, grant } = await readHostedWorkspace(
    deps,
    name,
    owner,
  );
  if (!deps.attachedStart) return summary;
  const repo = listing === undefined
    ? null
    : await readHostedWorkspaceRepo(deps.workspacesDir, name, listing.folder);
  const creator = owner === "host" && wanted.kind === "found"
    ? wanted.workspace.creator
    : null;
  return {
    ...summary,
    creator,
    upSince: facts?.upSince ?? null,
    lastExit: facts?.lastExit ?? null,
    refusal: facts?.refusal ?? null,
    registeredAt: instantOf(listing?.registeredAt),
    ...(rootAdmin ? { folder: listing?.folder ?? null } : {}),
    repo: repo === null
      ? null
      : { ...repo.facts.toJSON(), reportedAt: repo.reportedAt },
    ...(approver === undefined ? {} : {
      approval: grant === null
        ? null
        : approvalOf(grant, approver.rootProvider, deps.now()),
    }),
  };
}

// the registry checks only that it is text, which could be anything
function instantOf(value: string | undefined): string | null {
  const ms = value === undefined ? NaN : Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** a workspace the host would run, or a wanted file with or without one */
export async function hostedWorkspaceNames(
  deps: Pick<
    HostedWorkspaceDeps,
    | "workspacesDir"
    | "workspaceStore"
    | "repository"
    | "rootRepo"
  >,
): Promise<{
  workspaces: ReadonlyMap<string, HostedWorkspaceFolder>;
  all: string[];
  /** false while the registry cannot be read, when whose a name is may be unknown */
  registryRead: boolean;
}> {
  const scan = await scanWorkspaces(deps.workspacesDir);
  // the host logs a registry it cannot read; a request is answered as a host started then serves
  const registry = registryOfRead(
    await readHostedRegistry(deps.workspaceStore),
  );
  // a wanted file decides whose an entry is
  const wanted = new Map<string, HostedWorkspace>();
  for (const name of scan.wantedFiles) {
    const read = await deps.repository.findByName(name);
    if (read.kind === "found") wanted.set(name, read.workspace);
  }
  const roster = await hostedWorkspaceFolders({
    registry,
    rootRepo: deps.rootRepo,
    wanted,
  });
  const workspaces = new Map(roster.workspaces.map((w) => [w.name, w]));
  return {
    workspaces,
    all: [...new Set([...workspaces.keys(), ...scan.wantedFiles])].sort(),
    registryRead: registry !== null,
  };
}

/** unknown: not listed while the registry cannot be read, so it may be a registered repo */
export interface WorkspaceWhose {
  readonly owner: HostedWorkspaceOwner | "unknown";
  /** false while the registry cannot be read, when no clash can be seen */
  readonly registryRead: boolean;
}

// only a change to a registered repo writes a folder, and an unreadable registry may hide one
function whoseOf(
  listing: HostedWorkspaceFolder | undefined,
  names: { registryRead: boolean },
  read: HostedWorkspaceRead,
): WorkspaceWhose {
  if (listing !== undefined) {
    return {
      // a creator decides, and only the registry can confirm its folder
      owner: listing.fromWantedFile ? "unknown" : listing.owner,
      registryRead: names.registryRead,
    };
  }
  // a name with neither is not found, which the caller says
  if (!names.registryRead && read.kind !== "absent") {
    return { owner: "unknown", registryRead: names.registryRead };
  }
  // a name no entry holds is the host's own only as a create left it
  if (
    read.kind === "found" &&
    (read.workspace.creator === null || read.workspace.folder === null)
  ) {
    return { owner: "operator", registryRead: names.registryRead };
  }
  return { owner: "host", registryRead: names.registryRead };
}

export interface HostedWorkspaceChange {
  readonly apply: (workspace: HostedWorkspace, at: Date) => HostedWorkspace;
  /** a refusal decided under the lock from whose the workspace is; null allows */
  readonly refuse: (name: string, whose: WorkspaceWhose) => UserError | null;
}

export function suspendChange(
  rootAdmin: boolean | undefined,
): HostedWorkspaceChange {
  return {
    apply: (current, at) => current.suspend(at),
    refuse: (name, whose) => adminOnlyRefusal(name, whose, rootAdmin),
  };
}

export function resumeChange(
  rootAdmin: boolean | undefined,
): HostedWorkspaceChange {
  return {
    apply: (current, at) => current.resume(at),
    refuse: (name, whose) => adminOnlyRefusal(name, whose, rootAdmin),
  };
}

export const deleteChange: HostedWorkspaceChange = {
  apply: (current, at) => current.markDeleted(at),
  // without the registry no clash can be seen, so nothing is deleted
  refuse: (name, whose) =>
    !whose.registryRead
      ? registryUnreadableUndeletable(name)
      : whose.owner === "operator"
      ? operatorWorkspaceUndeletable(name)
      : null,
};

type ChangeOutcome =
  | { readonly kind: "refused"; readonly error: UserError }
  | {
    readonly kind: "changed";
    readonly current: HostedWorkspace;
    readonly next: HostedWorkspace;
  };

/** the change applied, or its refusal; writes and logs nothing */
function changeOutcome(
  name: string,
  change: HostedWorkspaceChange,
  listing: HostedWorkspaceFolder | undefined,
  names: { registryRead: boolean },
  read: HostedWorkspaceRead,
  now: () => Date,
): ChangeOutcome {
  const refusal = change.refuse(name, whoseOf(listing, names, read));
  if (refusal !== null) return { kind: "refused", error: refusal };
  let current: HostedWorkspace;
  if (read.kind === "found") {
    current = read.workspace;
  } else if (read.kind === "unreadable") {
    return {
      kind: "refused",
      error: new UserError(
        `The wanted file of workspace ${name} cannot be read, so it is left as it is. Fix or remove it on the host, then retry.`,
        "wanted_unreadable",
      ),
    };
  } else if (listing !== undefined) {
    current = HostedWorkspace.active(name);
  } else {
    return { kind: "refused", error: hostedWorkspaceNotFound(name) };
  }
  // deleted is final only for the host's own: nothing was removed for a registered repo
  if (listing?.owner === "operator" && current.wanted === "deleted") {
    current = HostedWorkspace.fromRecord({
      ...current.toRecord(),
      wanted: "suspended",
    });
  }
  let next: HostedWorkspace;
  try {
    next = change.apply(current, now());
  } catch (error) {
    if (error instanceof UserError) return { kind: "refused", error };
    throw error;
  }
  return { kind: "changed", current, next };
}

/**
 * every change writes a new changedAt and names the folder it was written for;
 * an unreadable wanted file is left for the operator
 */
export async function changeHostedWorkspace(
  ctx: LibSwampContext,
  deps: HostedWorkspaceDeps,
  rawName: string,
  change: HostedWorkspaceChange,
): Promise<HostedWorkspace> {
  const name = parseWorkspaceName(rawName);
  return await deps.withLock(name, async () => {
    const names = await hostedWorkspaceNames(deps);
    const listing = names.workspaces.get(name);
    const read = await deps.repository.findByName(name);
    const outcome = changeOutcome(
      name,
      change,
      listing,
      names,
      read,
      deps.now,
    );
    if (outcome.kind === "refused") {
      if (
        outcome.error.code === "wanted_unreadable" && read.kind === "unreadable"
      ) {
        ctx.logger.warn`${read.reason}; workspace ${name} is left as it is`;
      }
      throw outcome.error;
    }
    const { current } = outcome;
    let next = outcome.next;
    // a creator makes ownership, which only create writes;
    // one listed from its wanted file has an owner the registry cannot confirm, so it is kept
    if (listing?.owner === "operator" && !listing.fromWantedFile) {
      next = HostedWorkspace.fromRecord({
        ...next.toRecord(),
        creator: null,
        repoId: null,
      });
    }
    if (listing !== undefined) next = next.withFolder(listing.folder);
    if (read.kind === "absent" || !next.equals(current)) {
      await deps.repository.save(next);
    }
    return next;
  });
}
