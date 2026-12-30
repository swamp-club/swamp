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

import { formatDuration } from "../lib/format.ts";
import type { HostWorkspaceState } from "./host_workspace_list.ts";
import { CONSOLE_SETTLE_LIMIT_MS } from "./root_workspace_reader.ts";

export type ConsoleWanted = "active" | "suspended" | "deleted";

export type ConsoleWhose = "operator" | "host";

export type ConsoleHeldBy =
  | "background"
  | "not_running"
  | "stopped_by_terminal"
  | "terminal_closed"
  | "terminal";

export type ConsoleAuthMode = "none" | "token" | "oauth";

/** why the host will not run a workspace, as workspace.get names it */
export type ConsoleRefusal =
  | "auth_none"
  | "not_created_here"
  | "folder_mismatch"
  | "not_a_repo"
  | "holds_oauth_secret"
  | "env_file_refused"
  | "owner_env_missing"
  | "owner_env_refused";

/** what the caller may change; a flag the root did not send as true is false */
export interface ConsoleAllowed {
  readonly suspend: boolean;
  readonly resume: boolean;
  readonly delete: boolean;
  /** workspace.get gives it the code of a pending OAuth approval */
  readonly approve: boolean;
}

/** One workspace as the host console shows it; null where the root sent nothing it could read. */
export interface ConsoleWorkspace {
  readonly name: string;
  readonly address: string | null;
  readonly wanted: ConsoleWanted | null;
  readonly state: HostWorkspaceState;
  readonly restarts: number | null;
  readonly reason: string | null;
  readonly whose: ConsoleWhose | null;
  readonly heldBy: ConsoleHeldBy | null;
  readonly changedAt: string | null;
  /** when the host last wrote its status file */
  readonly observedAt: string | null;
  /** when the host next starts it; null outside backoff or from an older root */
  readonly retryAt: string | null;
  /** what its serve last reported, running or not; null until the host has seen it listen */
  readonly authMode: ConsoleAuthMode | null;
  /** when the code its serve waits on expires; null when it waits on no OAuth approval */
  readonly approvalExpiresAt: string | null;
  /** null when the root sent none, so no action is enabled */
  readonly allowed: ConsoleAllowed | null;
}

export interface ConsoleWorkspaceDetail extends ConsoleWorkspace {
  readonly creator: string | null;
  /** the username the root knows for an oauth creator */
  readonly creatorName: string | null;
  readonly upSince: string | null;
  readonly lastExit: ConsoleExit | null;
  readonly refusal: ConsoleRefusal | null;
  readonly registeredAt: string | null;
  /** null unless the caller is one of the root's admins */
  readonly folder: string | null;
  /** null until its serve has told the host */
  readonly repo: ConsoleRepo | null;
  /** null when nothing waits, or the caller may not give the approval */
  readonly approval: ConsoleApproval | null;
}

export interface ConsoleApproval {
  readonly code: string;
  readonly url: string;
  readonly host: string;
  /** null when the root does not vouch for the URL: it is shown as text */
  readonly link: string | null;
  /** epoch ms by this browser's clock, from the seconds the root said were left */
  readonly expiresAtMs: number;
}

/** how a workspace's repo is set up, as its serve last reported it */
export interface ConsoleRepo {
  readonly datastoreKind: string;
  readonly datastoreFormat: string;
  readonly deploymentMode: string;
  readonly vaultKinds: readonly string[];
  readonly extensions: readonly ConsoleExtension[];
  /** more than extensions holds when some were left out */
  readonly extensionsTotal: number;
  readonly reportedAt: string;
}

export interface ConsoleExtension {
  readonly name: string;
  readonly version: string;
}

export interface ConsoleExit {
  /** null for a signal, or a serve that could not be started */
  readonly code: number | null;
  readonly at: string;
}

const WANTED: ReadonlySet<unknown> = new Set([
  "active",
  "suspended",
  "deleted",
]);
const STATES: ReadonlySet<unknown> = new Set([
  "stopped",
  "starting",
  "ready",
  "backoff",
  "failed",
]);
const WHOSE: ReadonlySet<unknown> = new Set(["operator", "host"]);
const HELD_BY: ReadonlySet<unknown> = new Set([
  "background",
  "not_running",
  "stopped_by_terminal",
  "terminal_closed",
  "terminal",
]);

const AUTH_MODES: ReadonlySet<unknown> = new Set(["none", "token", "oauth"]);
const REFUSAL_TEXT: Readonly<Record<ConsoleRefusal, string>> = {
  auth_none:
    "Its auth mode is none, which this host refuses. Set auth.mode to token or oauth in its .swamp/serve.yaml, then resume it.",
  not_created_here:
    "Its wanted file says deleted, but no request created its folder, so nothing was removed. To stop listing it, run swamp workspace remove on the host's machine.",
  folder_mismatch:
    "Its wanted file does not name the folder it is registered at. Resume it to run it from that folder.",
  not_a_repo:
    "Its folder is gone or is not a swamp repo. The host starts it once the repo is back.",
  holds_oauth_secret:
    "Its folder holds the host's OAuth client secret file. The host starts it once that file is outside every repo the host runs.",
  env_file_refused:
    "The host refuses its .swamp/serve.env file, and starts it once the file is fixed or removed. Run swamp serve host status on the host's machine for the details.",
  owner_env_missing:
    "The environment file its terminal's swamp serve wrote is missing. Run swamp serve --via-host in its repo again, or choose Keep running.",
  owner_env_refused:
    "The host refuses the environment file its terminal's swamp serve wrote. Run swamp serve --via-host in its repo again, or choose Keep running.",
};
const REFUSALS: ReadonlySet<unknown> = new Set(Object.keys(REFUSAL_TEXT));

function oneOf<T>(set: ReadonlySet<unknown>, value: unknown): T | null {
  return set.has(value) ? value as T : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function time(value: unknown): string | null {
  const read = text(value);
  return read !== null && !Number.isNaN(Date.parse(read)) ? read : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= 0
    ? value
    : null;
}

function exitOf(value: unknown): ConsoleExit | null {
  if (typeof value !== "object" || value === null) return null;
  const { code, at } = value as Record<string, unknown>;
  const when = time(at);
  if (when === null) return null;
  return { code: Number.isSafeInteger(code) ? code as number : null, at: when };
}

function extensionOf(value: unknown): ConsoleExtension | null {
  const { name, version } = (value ?? {}) as Record<string, unknown>;
  return typeof name === "string" && typeof version === "string"
    ? { name, version }
    : null;
}

/** null unless every field reads, so a part of a report never passes for the whole */
function repoOf(value: unknown): ConsoleRepo | null {
  const fields = (value ?? {}) as Record<string, unknown>;
  const datastoreKind = text(fields.datastoreKind);
  const datastoreFormat = text(fields.datastoreFormat);
  const deploymentMode = text(fields.deploymentMode);
  const extensionsTotal = count(fields.extensionsTotal);
  const reportedAt = time(fields.reportedAt);
  if (
    datastoreKind === null || datastoreFormat === null ||
    deploymentMode === null || extensionsTotal === null ||
    reportedAt === null || !Array.isArray(fields.vaultKinds) ||
    !Array.isArray(fields.extensions)
  ) return null;
  const vaultKinds = fields.vaultKinds.filter((kind) => text(kind) !== null);
  const extensions = fields.extensions.map(extensionOf)
    .filter((extension) => extension !== null);
  if (
    vaultKinds.length !== fields.vaultKinds.length ||
    extensions.length !== fields.extensions.length ||
    extensions.length > extensionsTotal
  ) return null;
  return {
    datastoreKind,
    datastoreFormat,
    deploymentMode,
    vaultKinds,
    extensions,
    extensionsTotal,
    reportedAt,
  };
}

function allowedOf(value: unknown): ConsoleAllowed | null {
  if (typeof value !== "object" || value === null) return null;
  const flags = value as Record<string, unknown>;
  return {
    suspend: flags.suspend === true,
    resume: flags.resume === true,
    delete: flags.delete === true,
    approve: flags.approve === true,
  };
}

function approvalOf(value: unknown, nowMs: number): ConsoleApproval | null {
  if (typeof value !== "object" || value === null) return null;
  const fields = value as Record<string, unknown>;
  const code = text(fields.code);
  const url = text(fields.url);
  const host = text(fields.host);
  const secondsLeft = count(fields.secondsLeft);
  if (
    code === null || url === null || host === null || secondsLeft === null
  ) return null;
  const link = text(fields.link);
  return {
    code,
    url,
    host,
    link: link !== null && link.startsWith("https://") ? link : null,
    expiresAtMs: nowMs + secondsLeft * 1000,
  };
}

function workspaceOf(entry: unknown): ConsoleWorkspace | null {
  const fields = (entry ?? {}) as Record<string, unknown>;
  const name = text(fields.name);
  if (name === null) return null;
  return {
    name,
    address: text(fields.address),
    wanted: oneOf<ConsoleWanted>(WANTED, fields.wanted),
    state: oneOf<NonNullable<HostWorkspaceState>>(STATES, fields.state),
    restarts: count(fields.restarts),
    reason: text(fields.reason),
    whose: oneOf<ConsoleWhose>(WHOSE, fields.owner),
    heldBy: oneOf<ConsoleHeldBy>(HELD_BY, fields.heldBy),
    changedAt: text(fields.changedAt),
    observedAt: text(fields.observedAt),
    retryAt: time(fields.retryAt),
    authMode: oneOf<ConsoleAuthMode>(AUTH_MODES, fields.authMode),
    approvalExpiresAt: time(fields.approvalExpiresAt),
    allowed: allowedOf(fields.allowed),
  };
}

function dataOf(payload: unknown): unknown {
  return (payload as { data?: unknown } | null | undefined)?.data;
}

/** the console views a caller may open, as a console root's workspace.list says */
export interface ConsoleViews {
  readonly activity: boolean;
  readonly access: boolean;
}

export const NO_CONSOLE_VIEWS: ConsoleViews = {
  activity: false,
  access: false,
};

/** a reply without the field, or with one it cannot read, opens neither view */
export function parseConsoleViews(payload: unknown): ConsoleViews {
  const views = (dataOf(payload) as { consoleViews?: unknown } | undefined)
    ?.consoleViews;
  if (typeof views !== "object" || views === null) return NO_CONSOLE_VIEWS;
  const { activity, access } = views as Record<string, unknown>;
  return { activity: activity === true, access: access === true };
}

/** null while the first read is out; a failed read keeps the last answer, or opens neither view */
export function consoleViewsOf(
  read: { readonly kind: "loading" } | {
    readonly kind: "read";
    readonly payload: unknown;
  },
): ConsoleViews | null {
  if (read.kind === "loading") return null;
  return read.payload === null
    ? NO_CONSOLE_VIEWS
    : parseConsoleViews(read.payload);
}

/** Sorted by name; an entry without a name is dropped, and a field it cannot read is null. */
export function parseConsoleWorkspaceList(
  payload: unknown,
): ConsoleWorkspace[] | null {
  const workspaces = (dataOf(payload) as { workspaces?: unknown } | undefined)
    ?.workspaces;
  if (!Array.isArray(workspaces)) return null;
  const listed: ConsoleWorkspace[] = [];
  for (const entry of workspaces) {
    const workspace = workspaceOf(entry);
    if (workspace !== null) listed.push(workspace);
  }
  listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return listed;
}

export function parseConsoleWorkspaceDetail(
  payload: unknown,
  /** when the reply came */
  nowMs: number = Date.now(),
): ConsoleWorkspaceDetail | null {
  const data = dataOf(payload);
  const workspace = workspaceOf(data);
  if (workspace === null) return null;
  const fields = data as Record<string, unknown>;
  return {
    ...workspace,
    creator: text(fields.creator),
    creatorName: text(fields.creatorName),
    upSince: time(fields.upSince),
    lastExit: exitOf(fields.lastExit),
    refusal: oneOf<ConsoleRefusal>(REFUSALS, fields.refusal),
    registeredAt: time(fields.registeredAt),
    folder: text(fields.folder),
    repo: repoOf(fields.repo),
    approval: approvalOf(fields.approval, nowMs),
  };
}

/** null once the code has expired */
export function approvalTimeLeft(
  approval: ConsoleApproval,
  nowMs: number,
): string | null {
  const seconds = Math.ceil((approval.expiresAtMs - nowMs) / 1000);
  if (seconds <= 0) return null;
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

/** the detail when it was read for the status the list shows, so the two never disagree about the serve */
export function currentDetail(
  workspace: ConsoleWorkspace,
  detail: ConsoleWorkspaceDetail | null,
): ConsoleWorkspaceDetail | null {
  return detail !== null && detail.name === workspace.name &&
      detail.observedAt === workspace.observedAt
    ? detail
    : null;
}

/** the reason with its cause named, once the detail has it */
export function inspectorReason(
  workspace: ConsoleWorkspace,
  detail: ConsoleWorkspaceDetail | null,
): string | null {
  const reason = shownReason(workspace);
  const refusal = currentDetail(workspace, detail)?.refusal ?? null;
  return reason === null || refusal === null ? reason : REFUSAL_TEXT[refusal];
}

export interface AuthModeMark {
  readonly label: string;
  readonly title: string;
  readonly tone: "warning" | "plain";
}

/** set only when both modes are known and differ: marking every none would be noise on a laptop */
export function authModeMark(
  workspace: ConsoleWorkspace,
  rootMode: string | null,
): AuthModeMark | null {
  const { authMode, state } = workspace;
  if (authMode === null || rootMode === null || authMode === rootMode) {
    return null;
  }
  const is = state === "ready" ? "is" : "was, when it last ran,";
  return {
    label: `auth: ${authMode}`,
    title: `Its auth mode ${is} ${authMode}. The host's root uses ${rootMode}.`,
    tone: authMode === "none" ? "warning" : "plain",
  };
}

export function exitText(exit: ConsoleExit): string {
  return exit.code === null ? "No exit code" : `Code ${exit.code}`;
}

/** what the host was asked to do and has not finished, worked out from what it should keep */
export type PendingChange = "suspending" | "removing";

function isUp(state: HostWorkspaceState): boolean {
  return state === "ready" || state === "starting" || state === "backoff";
}

export function pendingChange(
  workspace: ConsoleWorkspace,
): PendingChange | null {
  const { wanted, state, whose } = workspace;
  // the host never removes a repo its user registered, whatever the wanted file says
  if (wanted === "deleted") return whose === "operator" ? null : "removing";
  // a failed workspace stays failed when it is suspended
  return wanted === "suspended" && isUp(state) ? "suspending" : null;
}

export function pendingLabel(pending: PendingChange): string {
  return pending === "suspending" ? "Suspending" : "Removing";
}

/** a suspend stops the serve whatever was wrong with it, so only a removal keeps the reason */
export function shownReason(workspace: ConsoleWorkspace): string | null {
  return pendingChange(workspace) === "suspending" ? null : workspace.reason;
}

/** a change is pending and its serve may still be up */
export function isStopping(workspace: ConsoleWorkspace): boolean {
  return pendingChange(workspace) !== null && isUp(workspace.state);
}

function pendingForMs(
  workspace: ConsoleWorkspace,
  nowMs: number,
): number | null {
  if (pendingChange(workspace) === null || workspace.changedAt === null) {
    return null;
  }
  const since = Date.parse(workspace.changedAt);
  return Number.isNaN(since) ? null : Math.max(0, nowMs - since);
}

/** how long a change has been pending; null when none is, or without a time */
export function pendingFor(
  workspace: ConsoleWorkspace,
  nowMs: number,
): string | null {
  const ms = pendingForMs(workspace, nowMs);
  if (ms === null) return null;
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

export function isOverdue(workspace: ConsoleWorkspace, nowMs: number): boolean {
  const ms = pendingForMs(workspace, nowMs);
  return ms !== null && ms >= CONSOLE_SETTLE_LIMIT_MS;
}

/** whole seconds to the next try, 0 once it is due; null outside backoff or without a time */
function secondsToRetry(
  state: HostWorkspaceState,
  retryAt: string | null,
  nowMs: number,
): number | null {
  if (state !== "backoff" || retryAt === null) return null;
  const at = Date.parse(retryAt);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

export function retryText(
  state: HostWorkspaceState,
  retryAt: string | null,
  nowMs: number,
): string | null {
  const seconds = secondsToRetry(state, retryAt, nowMs);
  if (seconds === null) return null;
  // shown until a list read changes the state, which the host does at this time
  if (seconds === 0) return "The host is trying again now.";
  return `The host tries again in ${seconds}s.`;
}

/** retryText in the few words a table cell has room for */
export function nextTryText(
  workspace: ConsoleWorkspace,
  nowMs: number,
): string | null {
  if (pendingChange(workspace) !== null) return null;
  const seconds = secondsToRetry(workspace.state, workspace.retryAt, nowMs);
  if (seconds === null) return null;
  return seconds === 0 ? "trying again now" : `next try in ${seconds}s`;
}

/** epoch ms of the last next try among the workspaces in backoff; null when there is none */
export function lastRetryMs(
  workspaces: readonly ConsoleWorkspace[],
): number | null {
  let last: number | null = null;
  for (const { state, retryAt } of workspaces) {
    if (state !== "backoff" || retryAt === null) continue;
    const at = Date.parse(retryAt);
    if (!Number.isNaN(at) && (last === null || at > last)) last = at;
  }
  return last;
}

/** The state as the console words it: the host's own, with a refusal told from a stop. */
export type ShownState =
  | "failed"
  | "refused"
  | "needs_approval"
  | "backoff"
  | "starting"
  | "ready"
  | "stopped"
  | "not_running";

/** the order of the filter chips */
const SHOWN_STATES: readonly ShownState[] = [
  "failed",
  "refused",
  "needs_approval",
  "backoff",
  "starting",
  "ready",
  "stopped",
  "not_running",
];

/** the order of the Needs attention group */
const ATTENTION_STATES: readonly ShownState[] = [
  "failed",
  "refused",
  "needs_approval",
  "backoff",
];

/** Actions decide on the host's `state`, never on this: a refused workspace is stopped to them. */
export function shownState(workspace: ConsoleWorkspace): ShownState {
  const { state, wanted, reason, heldBy } = workspace;
  if (state === null) return "not_running";
  if (state === "starting" && workspace.approvalExpiresAt !== null) {
    return "needs_approval";
  }
  return state === "stopped" && wanted === "active" && reason !== null &&
      heldBy !== "terminal_closed"
    ? "refused"
    : state;
}

export function needsAttention(workspace: ConsoleWorkspace): boolean {
  return ATTENTION_STATES.includes(shownState(workspace));
}

export function stateLabel(state: ShownState): string {
  switch (state) {
    case "ready":
      return "Ready";
    case "starting":
      return "Starting";
    case "backoff":
      return "Backing off";
    case "failed":
      return "Failed";
    case "refused":
      return "Refused";
    case "needs_approval":
      return "Needs approval";
    case "stopped":
      return "Stopped";
    case "not_running":
      return "Not running";
  }
}

// changedAt is the wanted file's time, which for a closed terminal is when it started the workspace
export function stoppedAt(workspace: ConsoleWorkspace): string | null {
  if (isStopping(workspace)) return null;
  switch (workspace.heldBy) {
    case "stopped_by_terminal":
      return workspace.changedAt;
    case "terminal_closed":
      return workspace.observedAt;
    default:
      return null;
  }
}

export interface StateSince {
  readonly at: string;
  /** the time is of a deliberate suspend, which the state's own word does not say */
  readonly suspended: boolean;
}

/** when it failed or was refused, or was suspended; Held by gives the time of a terminal's stop */
export function stateSince(workspace: ConsoleWorkspace): StateSince | null {
  const { wanted, heldBy, observedAt, changedAt } = workspace;
  switch (shownState(workspace)) {
    case "failed":
    case "refused":
      return observedAt === null ? null : { at: observedAt, suspended: false };
    case "stopped":
      return wanted === "suspended" && heldBy !== "stopped_by_terminal" &&
          changedAt !== null
        ? { at: changedAt, suspended: true }
        : null;
    default:
      return null;
  }
}

export type RestartsTone = "failed" | "warning";

export function restartsTone(workspace: ConsoleWorkspace): RestartsTone | null {
  const { state, restarts } = workspace;
  if (pendingChange(workspace) !== null) return null;
  // each code that ran out is a restart, which is nothing to warn about
  if (shownState(workspace) === "needs_approval") return null;
  if (state === "failed") return "failed";
  // the count lasts until the host restarts, so on a settled workspace it is history
  return (state === "starting" || state === "backoff") &&
      restarts !== null && restarts > 0
    ? "warning"
    : null;
}

export type StateFilter = ShownState | "all";

export interface WorkspaceFilters {
  /** part of a name */
  readonly query: string;
  readonly state: StateFilter;
}

export const NO_FILTERS: WorkspaceFilters = { query: "", state: "all" };

/** reads the filter from a URL; anything it does not know is all */
export function stateFilterOf(raw: string | null): StateFilter {
  return SHOWN_STATES.find((state) => state === raw) ?? "all";
}

export function isFiltering(filters: WorkspaceFilters): boolean {
  return filters.query.trim() !== "" || filters.state !== "all";
}

/** The workspaces in the chosen state whose name contains the query, case ignored. */
export function filterWorkspaces(
  workspaces: readonly ConsoleWorkspace[],
  filters: WorkspaceFilters,
): readonly ConsoleWorkspace[] {
  const q = filters.query.trim().toLowerCase();
  return workspaces.filter((w) =>
    w.name.toLowerCase().includes(q) &&
    (filters.state === "all" || shownState(w) === filters.state)
  );
}

export function noMatchText(filters: WorkspaceFilters): string {
  const q = filters.query.trim();
  if (filters.state === "all") return `No workspaces match ${q}.`;
  const state = filters.state === "needs_approval"
    ? "waiting for approval"
    : stateLabel(filters.state).toLowerCase();
  return q === ""
    ? `No workspaces are ${state}.`
    : `No workspaces that are ${state} match ${q}.`;
}

export interface StateCount {
  readonly state: ShownState;
  readonly label: string;
  readonly count: number;
}

/** How many workspaces are in each state, leaving out states with none but the chosen one. */
export function stateCounts(
  workspaces: readonly ConsoleWorkspace[],
  chosen: StateFilter = "all",
): StateCount[] {
  return SHOWN_STATES.map((state) => ({
    state,
    label: stateLabel(state),
    count: workspaces.filter((w) => shownState(w) === state).length,
  })).filter((c) => c.count > 0 || c.state === chosen);
}

/** The table's rows in order, those that need attention first. */
export interface WorkspaceArrangement {
  readonly attention: readonly ConsoleWorkspace[];
  readonly rest: readonly ConsoleWorkspace[];
}

/** Attention by state, failed first; `workspaces` is sorted by name, and each part keeps that order. */
export function arrangeWorkspaces(
  workspaces: readonly ConsoleWorkspace[],
): WorkspaceArrangement {
  return {
    attention: ATTENTION_STATES.flatMap((state) =>
      workspaces.filter((w) => shownState(w) === state)
    ),
    rest: workspaces.filter((w) => !needsAttention(w)),
  };
}

export function heldByLabel(heldBy: ConsoleHeldBy | null): string {
  switch (heldBy) {
    case "background":
      return "Background";
    case "not_running":
      return "Not running";
    case "stopped_by_terminal":
      return "Stopped by its terminal";
    case "terminal_closed":
      return "Terminal closed";
    case "terminal":
      return "Terminal";
    case null:
      return "Unknown";
  }
}

/** Held by as a row shows it: nothing is said to have let go of a serve that is still up */
export function heldByShown(workspace: ConsoleWorkspace): string {
  return isStopping(workspace) ? "Stopping" : heldByLabel(workspace.heldBy);
}

export function whoseLabel(whose: ConsoleWhose | null): string {
  switch (whose) {
    case "operator":
      return "Your repo";
    case "host":
      return "Created here";
    case null:
      return "Unknown";
  }
}

export function wantedLabel(wanted: ConsoleWanted | null): string {
  switch (wanted) {
    case "active":
      return "running";
    case "suspended":
      return "suspended";
    case "deleted":
      return "removed";
    case null:
      return "unknown";
  }
}

/** the state is not the one the host should keep, or the host did not say which that is */
export function wantedDiffers(workspace: ConsoleWorkspace): boolean {
  const { wanted, state } = workspace;
  switch (wanted) {
    case "active":
      return state !== "ready" && state !== "starting";
    case "suspended":
      return state !== "stopped" && state !== null;
    case "deleted":
    case null:
      return true;
  }
}

// a creator is user:<name> in token mode and user:<sub> in oauth mode, where a sub the root has no name for is shown as is
export function creatorLabel(
  creator: string,
  creatorName: string | null = null,
): string {
  if (creatorName !== null) return creatorName;
  return creator.startsWith("user:") && creator.length > "user:".length
    ? creator.slice("user:".length)
    : creator;
}
