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

import type { HostWorkspaceState } from "./host_workspace_list.ts";

export type ConsoleWanted = "active" | "suspended" | "deleted";

export type ConsoleWhose = "operator" | "host";

export type ConsoleHeldBy =
  | "background"
  | "not_running"
  | "stopped_by_terminal"
  | "terminal_closed"
  | "terminal";

/** what the caller may change; a flag the root did not send as true is false */
export interface ConsoleAllowed {
  readonly suspend: boolean;
  readonly resume: boolean;
  readonly delete: boolean;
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
  /** null when the root sent none, so no action is enabled */
  readonly allowed: ConsoleAllowed | null;
}

export interface ConsoleWorkspaceDetail extends ConsoleWorkspace {
  readonly creator: string | null;
  /** the username the root knows for an oauth creator */
  readonly creatorName: string | null;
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

function allowedOf(value: unknown): ConsoleAllowed | null {
  if (typeof value !== "object" || value === null) return null;
  const flags = value as Record<string, unknown>;
  return {
    suspend: flags.suspend === true,
    resume: flags.resume === true,
    delete: flags.delete === true,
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
): ConsoleWorkspaceDetail | null {
  const data = dataOf(payload);
  const workspace = workspaceOf(data);
  if (workspace === null) return null;
  return {
    ...workspace,
    creator: text((data as Record<string, unknown>).creator),
    creatorName: text((data as Record<string, unknown>).creatorName),
  };
}

export function retryText(
  state: HostWorkspaceState,
  retryAt: string | null,
  nowMs: number,
): string | null {
  if (state !== "backoff" || retryAt === null) return null;
  const at = Date.parse(retryAt);
  if (Number.isNaN(at)) return null;
  // shown until a list read changes the state, which the host does at this time
  if (at <= nowMs) return "The host is trying again now.";
  return `The host tries again in ${Math.ceil((at - nowMs) / 1000)}s.`;
}

export function stateLabel(state: HostWorkspaceState): string {
  switch (state) {
    case "ready":
      return "Ready";
    case "starting":
      return "Starting";
    case "backoff":
      return "Backing off";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case null:
      return "Not running";
  }
}

export function workspacePath(name: string): string {
  return `/w/${name}`;
}

// changedAt is the wanted file's time, which for a closed terminal is when it started the workspace
export function stoppedAt(workspace: ConsoleWorkspace): string | null {
  switch (workspace.heldBy) {
    case "stopped_by_terminal":
      return workspace.changedAt;
    case "terminal_closed":
      return workspace.observedAt;
    default:
      return null;
  }
}

export type RestartsTone = "failed" | "warning";

export function restartsTone(workspace: ConsoleWorkspace): RestartsTone | null {
  if (workspace.state === "failed") return "failed";
  return workspace.restarts !== null && workspace.restarts > 0
    ? "warning"
    : null;
}

/** The workspaces whose name contains `query`, case ignored. */
export function filterWorkspaces(
  workspaces: readonly ConsoleWorkspace[],
  query: string,
): readonly ConsoleWorkspace[] {
  const q = query.trim().toLowerCase();
  return q === ""
    ? workspaces
    : workspaces.filter((w) => w.name.toLowerCase().includes(q));
}

export interface StateCount {
  readonly state: HostWorkspaceState;
  readonly label: string;
  readonly count: number;
}

const COUNT_ORDER: readonly HostWorkspaceState[] = [
  "ready",
  "starting",
  "backoff",
  "failed",
  "stopped",
  null,
];

/** How many workspaces are in each state, in a fixed order, leaving out states with none. */
export function stateCounts(
  workspaces: readonly ConsoleWorkspace[],
): StateCount[] {
  return COUNT_ORDER.map((state) => ({
    state,
    label: stateLabel(state).toLowerCase(),
    count: workspaces.filter((w) => w.state === state).length,
  })).filter((c) => c.count > 0);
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
