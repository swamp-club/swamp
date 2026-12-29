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

import { isWorkspaceName } from "./console_route.ts";
import {
  type ConsoleWorkspace,
  pendingChange,
} from "./host_console_workspaces.ts";

export type WorkspaceAction = "keep-running" | "suspend" | "resume" | "delete";

export const ACTION_REQUEST: Readonly<Record<WorkspaceAction, string>> = {
  "keep-running": "workspace.resume",
  suspend: "workspace.suspend",
  resume: "workspace.resume",
  delete: "workspace.delete",
};

export interface ActionButton {
  readonly action: WorkspaceAction;
  readonly label: string;
  readonly enabled: boolean;
  /** why it is disabled; null when enabled */
  readonly why: string | null;
}

export interface WorkspaceActionSet {
  /** ready, so its dashboard answers */
  readonly open: boolean;
  readonly buttons: readonly ActionButton[];
  /** for the operator's own repo, which no request deletes */
  readonly removeCommand: string | null;
}

const LABELS: Readonly<Record<WorkspaceAction, string>> = {
  "keep-running": "Keep running",
  suspend: "Suspend",
  resume: "Resume",
  delete: "Delete",
};

function why(workspace: ConsoleWorkspace, action: WorkspaceAction): string {
  if (workspace.allowed === null) {
    return "The host did not say what you may change here.";
  }
  if (action !== "delete" && workspace.whose === "operator") {
    return "Only the root's admins may suspend or resume a repo the host's user registered.";
  }
  return "The host would refuse this right now: your grants or the workspace's state do not allow it.";
}

function button(
  workspace: ConsoleWorkspace,
  action: WorkspaceAction,
): ActionButton {
  const allowed = workspace.allowed;
  const enabled = allowed !== null &&
    (action === "suspend"
      ? allowed.suspend
      : action === "delete"
      ? allowed.delete
      : allowed.resume);
  return {
    action,
    label: LABELS[action],
    enabled,
    why: enabled ? null : why(workspace, action),
  };
}

/** Which actions apply to a workspace as listed, and which the caller may take. */
export function workspaceActions(
  workspace: ConsoleWorkspace,
): WorkspaceActionSet {
  const { state, heldBy, wanted, whose } = workspace;
  // nothing more is offered until the host has done what it was last asked
  const held = wanted === "deleted" || pendingChange(workspace) !== null;
  const shown: WorkspaceAction[] = [];
  if (!held && heldBy === "terminal") shown.push("keep-running");
  if (
    !held &&
    (state === "ready" || state === "starting" || state === "backoff")
  ) shown.push("suspend");
  // a resume takes a workspace from its terminal, so while one holds it only Keep running, which warns, offers that
  if (
    !held && heldBy !== "terminal" &&
    (state === "stopped" || state === "failed" ||
      heldBy === "terminal_closed" ||
      // a workspace created without starting it has no status yet
      (state === null && wanted === "suspended"))
  ) shown.push("resume");
  if (!held && whose === "host") shown.push("delete");
  return {
    open: !held && state === "ready",
    buttons: shown.map((action) => button(workspace, action)),
    removeCommand: whose === "operator"
      ? `swamp workspace remove ${workspace.name}`
      : null,
  };
}

export type RowAction =
  | { readonly kind: "open" }
  | { readonly kind: "resume"; readonly button: ActionButton };

/** The one action a workspace's row ends in; null leaves it to the inspector. */
export function rowAction(workspace: ConsoleWorkspace): RowAction | null {
  const { open, buttons } = workspaceActions(workspace);
  if (open) return { kind: "open" };
  const resume = buttons.find((b) => b.action === "resume");
  return resume === undefined ? null : { kind: "resume", button: resume };
}

export interface InspectorActions {
  /** null while no action leads, as when starting or backing off */
  readonly primary: "open" | ActionButton | null;
  readonly secondary: readonly ActionButton[];
  readonly remove: ActionButton | null;
}

/** Which of a workspace's actions leads; it neither adds an action nor drops one. */
export function inspectorActions(set: WorkspaceActionSet): InspectorActions {
  const resume = set.buttons.find((b) => b.action === "resume") ?? null;
  const primary = set.open ? "open" : resume;
  return {
    primary,
    secondary: set.buttons.filter((b) =>
      b !== primary && b.action !== "delete"
    ),
    remove: set.buttons.find((b) => b.action === "delete") ?? null,
  };
}

export interface ActionConfirmation {
  readonly title: string;
  readonly body: readonly string[];
  readonly confirmLabel: string;
  /** the name must be typed before the action is sent */
  readonly typeName: boolean;
}

/** What the confirmation says; null for an action sent at once. */
export function actionConfirmation(
  action: WorkspaceAction,
  workspace: ConsoleWorkspace,
): ActionConfirmation | null {
  const { name } = workspace;
  switch (action) {
    case "keep-running":
      return {
        title: `Keep ${name} running?`,
        body: [
          "It keeps running in the background after its terminal closes, until someone suspends it.",
          "The swamp serve in its terminal says its record was changed by someone else, and exits. Its Ctrl-C no longer stops the workspace.",
        ],
        confirmLabel: "Keep running",
        typeName: false,
      };
    case "suspend":
      return {
        title: `Suspend ${name}?`,
        body: workspace.heldBy === "terminal"
          ? [
            "The host stops its serve.",
            "A terminal holds it, so the swamp serve in that terminal exits.",
          ]
          : ["The host stops its serve until someone resumes it."],
        confirmLabel: "Suspend",
        typeName: false,
      };
    case "delete":
      return {
        title: `Delete ${name}?`,
        body: [
          "The host stops its serve and removes its folder and everything in it. This cannot be undone.",
        ],
        confirmLabel: "Delete",
        typeName: true,
      };
    case "resume":
      return null;
  }
}

export type ActionStep =
  | { readonly kind: "idle" }
  | {
    readonly kind: "confirming";
    readonly action: WorkspaceAction;
    readonly typeName: boolean;
    readonly typed: string;
  }
  | { readonly kind: "sending"; readonly action: WorkspaceAction }
  | {
    readonly kind: "refused";
    readonly action: WorkspaceAction;
    readonly message: string;
  };

/** each workspace's step by name; one that is idle has none */
export type ActionSteps = Readonly<Record<string, ActionStep>>;

export type ActionEvent =
  | {
    readonly type: "ask";
    readonly action: WorkspaceAction;
    readonly confirmation: ActionConfirmation | null;
  }
  | { readonly type: "type"; readonly text: string }
  | { readonly type: "keep" }
  | { readonly type: "confirm" }
  | { readonly type: "done" }
  | { readonly type: "failed"; readonly message: string };

export const IDLE: ActionStep = { kind: "idle" };

/**
 * The next step for one workspace's actions. A request is sent on entering
 * `sending`, which only the request ending leaves, so a second click never
 * sends twice; a typed name must match exactly.
 */
export function nextActionStep(
  step: ActionStep,
  event: ActionEvent,
  name: string,
): ActionStep {
  switch (step.kind) {
    case "idle":
    case "refused":
      if (event.type !== "ask") return step;
      return event.confirmation === null
        ? { kind: "sending", action: event.action }
        : {
          kind: "confirming",
          action: event.action,
          typeName: event.confirmation.typeName,
          typed: "",
        };
    case "confirming":
      if (event.type === "type") return { ...step, typed: event.text };
      if (event.type === "keep") return IDLE;
      if (event.type === "confirm" && (!step.typeName || step.typed === name)) {
        return { kind: "sending", action: step.action };
      }
      return step;
    case "sending":
      if (event.type === "done") return IDLE;
      if (event.type === "failed") {
        return { kind: "refused", action: step.action, message: event.message };
      }
      return step;
  }
}

/** an action, or create with or without starting it, whose effect the list should show */
export type SettleTarget =
  | { readonly action: WorkspaceAction; readonly name: string }
  | {
    readonly action: "create";
    readonly name: string;
    readonly start: boolean;
  };

/** whether the list shows an action's end state */
export function reached(
  target: SettleTarget,
  workspace: ConsoleWorkspace | undefined,
): boolean {
  switch (target.action) {
    case "delete":
      return workspace === undefined;
    case "create":
      if (workspace === undefined) return false;
      if (!target.start) return true;
      return workspace.state === "ready" || workspace.state === "failed";
    case "suspend":
      return workspace === undefined || workspace.state === "stopped" ||
        workspace.state === null ||
        // the host leaves a serve that failed first as it is
        (workspace.state === "failed" && workspace.wanted === "suspended");
    case "resume":
      return workspace !== undefined &&
        (workspace.state === "ready" || workspace.state === "failed");
    case "keep-running":
      return workspace === undefined || workspace.heldBy !== "terminal";
  }
}

/**
 * Whether lists read after an action show it settled. A workspace already in
 * the end state when the action was sent (a failed one resumed) settles only
 * once a list has shown it leave that state.
 */
export function settleWatch(
  target: SettleTarget,
  before: readonly ConsoleWorkspace[] | null,
): (list: readonly ConsoleWorkspace[]) => boolean {
  const find = (list: readonly ConsoleWorkspace[]) =>
    list.find((w) => w.name === target.name);
  let left = before === null || !reached(target, find(before));
  return (list) => {
    const now = reached(target, find(list));
    if (!now) left = true;
    return now && left;
  };
}

export type NewWorkspaceProblem = "invalid" | "taken" | null;

export function newWorkspaceProblem(
  name: string,
  listed: readonly ConsoleWorkspace[] | null,
): NewWorkspaceProblem {
  if (name === "") return null;
  if (!isWorkspaceName(name)) return "invalid";
  return listed?.some((w) => w.name === name) ? "taken" : null;
}

/** the address serve gives a workspace on this host; a valid name needs no encoding */
export function workspaceAddress(hostAddress: string, name: string): string {
  return `${hostAddress.replace(/\/+$/, "")}/w/${name}`;
}

export const INVALID_NAME_MESSAGE =
  "Use lowercase letters, digits and dashes, starting with a letter or digit (at most 63 characters).";

export type CreateStep =
  | { readonly kind: "editing"; readonly name: string; readonly start: boolean }
  | {
    readonly kind: "creating";
    readonly name: string;
    readonly start: boolean;
  }
  | { readonly kind: "starting"; readonly name: string }
  | { readonly kind: "done"; readonly name: string; readonly start: boolean }
  | {
    readonly kind: "refused";
    readonly name: string;
    readonly start: boolean;
    readonly message: string;
  }
  | {
    readonly kind: "created-not-started";
    readonly name: string;
    readonly message: string;
  };

export type CreateEvent =
  | { readonly type: "name"; readonly name: string }
  | { readonly type: "start"; readonly start: boolean }
  | { readonly type: "submit"; readonly problem: NewWorkspaceProblem }
  | { readonly type: "created" }
  | { readonly type: "started" }
  | { readonly type: "failed"; readonly message: string };

export function newCreateStep(): CreateStep {
  return { kind: "editing", name: "", start: true };
}

/**
 * The New workspace dialog's flow: create, then resume when "Start it now"
 * is ticked. A refused resume keeps the workspace, which was created.
 */
export function nextCreateStep(
  step: CreateStep,
  event: CreateEvent,
): CreateStep {
  switch (step.kind) {
    case "editing":
    case "refused": {
      const { name, start } = step;
      if (event.type === "name") {
        return { kind: "editing", name: event.name, start };
      }
      if (event.type === "start") {
        return { kind: "editing", name, start: event.start };
      }
      if (event.type === "submit" && name !== "" && event.problem === null) {
        return { kind: "creating", name, start };
      }
      return step;
    }
    case "creating":
      if (event.type === "created") {
        return step.start
          ? { kind: "starting", name: step.name }
          : { kind: "done", name: step.name, start: false };
      }
      if (event.type === "failed") {
        return {
          kind: "refused",
          name: step.name,
          start: step.start,
          message: event.message,
        };
      }
      return step;
    case "starting":
      if (event.type === "started") {
        return { kind: "done", name: step.name, start: true };
      }
      if (event.type === "failed") {
        return {
          kind: "created-not-started",
          name: step.name,
          message: event.message,
        };
      }
      return step;
    case "done":
    case "created-not-started":
      return step;
  }
}
