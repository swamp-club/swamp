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

import {
  type ConsoleWanted,
  type ConsoleWorkspace,
  shownState,
  stateLabel,
} from "./host_console_workspaces.ts";
import { CONSOLE_SETTLE_LIMIT_MS } from "./root_workspace_reader.ts";
import { reached, type WorkspaceAction } from "./workspace_actions.ts";

/** One of this page's own actions, from the host accepting it until its end. */
export interface FollowedAction {
  readonly name: string;
  readonly action: WorkspaceAction;
  /** epoch ms */
  readonly acceptedAt: number;
  /** it was failed when the action was sent */
  readonly hadFailed: boolean;
  /** it was not in the end state when the action was sent, or a list has shown it leave it */
  readonly left: boolean;
  /** the host's last status write when the action was sent */
  readonly observedBefore: string | null;
  /** a list has shown what the action asked for */
  readonly shown: boolean;
  /** a list was read since; the first may have been sent before the action */
  readonly answered: boolean;
  /** its overdue message was given */
  readonly overdue: boolean;
}

/** each workspace's followed action by name */
export type FollowedActions = Readonly<Record<string, FollowedAction>>;

export interface ActionMessage {
  readonly name: string;
  readonly tone: "done" | "problem";
  readonly text: string;
}

export interface Progress {
  readonly followed: FollowedActions;
  /** in the order of the workspaces' names */
  readonly messages: readonly ActionMessage[];
  /** the workspaces an action of this page's removed */
  readonly deleted: readonly string[];
}

const WANTED: Readonly<Record<WorkspaceAction, ConsoleWanted>> = {
  "keep-running": "active",
  resume: "active",
  suspend: "suspended",
  delete: "deleted",
};

function find(
  list: readonly ConsoleWorkspace[],
  name: string,
): ConsoleWorkspace | undefined {
  return list.find((w) => w.name === name);
}

export function followAction(
  followed: FollowedActions,
  { action, name }: {
    readonly action: WorkspaceAction;
    readonly name: string;
  },
  /** the list as it was when the action was sent */
  before: readonly ConsoleWorkspace[] | null,
  nowMs: number,
): FollowedActions {
  const was = before === null ? undefined : find(before, name);
  return {
    ...followed,
    [name]: {
      name,
      action,
      acceptedAt: nowMs,
      hadFailed: was?.state === "failed",
      left: before === null || !reached({ action, name }, was),
      observedBefore: was?.observedAt ?? null,
      shown: false,
      answered: false,
      overdue: false,
    },
  };
}

function endMessage(
  { name, action, hadFailed }: FollowedAction,
  workspace: ConsoleWorkspace | undefined,
): ActionMessage {
  const failed = workspace?.state === "failed";
  switch (action) {
    case "delete":
      return { name, tone: "done", text: "deleted" };
    case "keep-running":
      return { name, tone: "done", text: "keeps running in the background" };
    case "suspend":
      return failed
        ? { name, tone: "problem", text: "had already failed when suspended" }
        : { name, tone: "done", text: "suspended" };
    case "resume":
      return failed
        ? {
          name,
          tone: "problem",
          text: hadFailed ? "failed again" : "failed",
        }
        : { name, tone: "done", text: "is ready" };
  }
}

function overdueMessage(
  { name, action }: FollowedAction,
  workspace: ConsoleWorkspace,
): ActionMessage {
  const text = (() => {
    switch (action) {
      case "delete":
        return "has still not been removed";
      case "suspend":
        return "has still not stopped";
      case "keep-running":
        return "is still held by its terminal";
      case "resume":
        return `is still not ready: ${stateLabel(shownState(workspace))}`;
    }
  })();
  return { name, tone: "problem", text };
}

/** the host has written a status since the action changed what it should keep, both by the host's clock */
function wroteSince(was: FollowedAction, workspace: ConsoleWorkspace): boolean {
  const { observedAt, changedAt } = workspace;
  return observedAt !== null && changedAt !== null &&
    observedAt !== was.observedBefore &&
    Date.parse(observedAt) > Date.parse(changedAt);
}

type Observed =
  | { readonly kind: "following"; readonly action: FollowedAction }
  | { readonly kind: "ended"; readonly message: ActionMessage | null };

function observeOne(
  was: FollowedAction,
  list: readonly ConsoleWorkspace[],
  nowMs: number,
): Observed & { readonly overdue?: ActionMessage } {
  const workspace = find(list, was.name);
  if (workspace === undefined) {
    // gone under any other action, someone else removed it
    return {
      kind: "ended",
      message: was.action === "delete" ? endMessage(was, undefined) : null,
    };
  }
  const { wanted } = workspace;
  const shown = was.shown || wanted === WANTED[was.action];
  if (wanted !== null && wanted !== WANTED[was.action]) {
    // someone else changed it since, unless this list may be older than the action
    if (was.shown || was.answered) return { kind: "ended", message: null };
    return { kind: "following", action: { ...was, answered: true } };
  }
  const now = reached(was, workspace);
  const left = was.left || !now || wroteSince(was, workspace);
  if (now && left && shown) {
    return { kind: "ended", message: endMessage(was, workspace) };
  }
  // a person approves in their own time, so the limit starts again once they have
  const waiting = was.action === "resume" &&
    shownState(workspace) === "needs_approval";
  const due = !was.overdue && !waiting &&
    nowMs - was.acceptedAt >= CONSOLE_SETTLE_LIMIT_MS;
  return {
    kind: "following",
    action: {
      ...was,
      left,
      shown,
      answered: true,
      acceptedAt: waiting ? nowMs : was.acceptedAt,
      overdue: was.overdue || due,
    },
    ...(due ? { overdue: overdueMessage(was, workspace) } : {}),
  };
}

/** Moves every followed action on by one list, and says which ended or are overdue. */
export function observeList(
  followed: FollowedActions,
  list: readonly ConsoleWorkspace[],
  nowMs: number,
): Progress {
  const next: Record<string, FollowedAction> = {};
  const messages: ActionMessage[] = [];
  const deleted: string[] = [];
  for (const name of Object.keys(followed).sort()) {
    const observed = observeOne(followed[name], list, nowMs);
    if (observed.kind === "following") {
      next[name] = observed.action;
      if (observed.overdue !== undefined) messages.push(observed.overdue);
      continue;
    }
    if (observed.message === null) continue;
    messages.push(observed.message);
    if (followed[name].action === "delete") deleted.push(name);
  }
  return { followed: next, messages, deleted };
}

/** `list` with each accepted suspend and delete it does not show yet, so no row goes back to Ready between the two */
export function withAccepted(
  list: readonly ConsoleWorkspace[],
  followed: FollowedActions,
): readonly ConsoleWorkspace[] {
  const unseen = (name: string): FollowedAction | null => {
    const action = Object.hasOwn(followed, name) ? followed[name] : null;
    return action !== null && !action.shown &&
        (action.action === "suspend" || action.action === "delete")
      ? action
      : null;
  };
  if (!list.some((w) => unseen(w.name) !== null)) return list;
  return list.map((workspace) => {
    const action = unseen(workspace.name);
    if (
      action === null || workspace.wanted === null ||
      workspace.wanted === WANTED[action.action]
    ) return workspace;
    return {
      ...workspace,
      wanted: WANTED[action.action],
      changedAt: new Date(action.acceptedAt).toISOString(),
    };
  });
}

/** `shown` with each workspace's newest message in place of its older one */
export function withMessages(
  shown: readonly ActionMessage[],
  added: readonly ActionMessage[],
): readonly ActionMessage[] {
  if (added.length === 0) return shown;
  const names = new Set(added.map((m) => m.name));
  return [...shown.filter((m) => !names.has(m.name)), ...added];
}
