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

import type {
  ExamplePrompt,
  LaunchEvent,
  LaunchFailure,
  LaunchMethod,
  SigninEvent,
  StartHarness,
  StartScreen,
  StartSignals,
  StartStatus,
  TaskSummary,
  TerminalAttempt,
  WorkspaceSummary,
} from "./types.ts";

/** The sessionStorage key that keeps the token across reloads. */
export const START_TOKEN_KEY = "swamp-start-token";

/** The header `/start/ping` reads the token from. */
export const START_PING_TOKEN_HEADER = "x-swamp-start-token";

/** How long the page waits for `/start/ping` before calling it stopped. */
export const START_PING_TIMEOUT_MS = 5_000;

export type StartTokenCheck = "accepted" | "refused" | "unreachable";

/**
 * Asks `/start/ping` about `token`. A 401 is a swamp start on this port
 * with another token, i.e. another run; any other failure counts as gone.
 */
export async function checkStartToken(
  fetchFn: typeof fetch,
  token: string,
  signal: AbortSignal,
): Promise<StartTokenCheck> {
  try {
    const response = await fetchFn("/start/ping", {
      headers: { [START_PING_TOKEN_HEADER]: token },
      cache: "no-store",
      signal,
    });
    await response.body?.cancel();
    if (response.status === 401) return "refused";
    return response.ok ? "accepted" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/** The longest task title, before the ellipsis. */
export const TITLE_MAX = 120;

/**
 * Reads the token from a URL fragment such as `#token=abc`. Returns null
 * when the fragment carries no non-empty token.
 */
export function parseTokenFromHash(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return null;
  const token = new URLSearchParams(raw).get("token");
  return token && token.trim() !== "" ? token.trim() : null;
}

const SCREENS: ReadonlySet<string> = new Set<StartScreen>([
  "workspace",
  "task",
  "sign_in",
  "blocked",
  "agent",
  "trust",
  "launched",
  "handed_off",
  "home",
]);

/**
 * The screen component to render for a status `screen` value. A value this
 * page doesn't know (a newer server) maps to "unknown", never to a guess.
 */
export function screenComponentKey(
  screen: unknown,
): StartScreen | "unknown" {
  return typeof screen === "string" && SCREENS.has(screen)
    ? screen as StartScreen
    : "unknown";
}

/**
 * The task screen's example cards. The ones without a signal need no
 * account, so they lead unless a local signal moves its card first.
 */
export const START_EXAMPLES: readonly ExamplePrompt[] = [
  {
    id: "links",
    text: "Check my website for broken links.\n\n" +
      "Start from the address I give you and follow links on the same site " +
      "two levels deep. List every link that returns an error or redirects " +
      "more than once, with the page it was found on.",
  },
  {
    id: "releases",
    text: "Tell me what's new in the open-source projects I depend on.\n\n" +
      "For each GitHub repository I name, read its latest release from the " +
      "public GitHub API, no token needed, and show the version, the date " +
      "and a one-line summary of the notes.",
  },
  {
    id: "content",
    text: "Check a folder of Markdown files for problems.\n\n" +
      "In the folder I point you to, flag files with missing or invalid " +
      "front matter, images that don't exist, and relative links to pages " +
      "that aren't there.",
  },
  {
    id: "pods",
    signal: "kubeconfig",
    text: "Show me which pods are failing in staging.\n\n" +
      "For each one, include the namespace, how many times it restarted in " +
      "the last 24 hours, and the last error from its logs. Ignore anything " +
      "in kube-system.",
  },
  {
    id: "aws",
    signal: "awsConfig",
    text: "List the VPCs in my dev AWS account.\n\n" +
      "Flag any that have no flow logs enabled, and any default VPC that " +
      "still has resources in it.",
  },
];

/**
 * Orders the example prompts so the ones whose signal is present come
 * first. The order is otherwise stable.
 */
export function orderExamples(
  examples: readonly ExamplePrompt[],
  signals: StartSignals,
): ExamplePrompt[] {
  const relevant = (e: ExamplePrompt) =>
    e.signal !== undefined && signals[e.signal] === true;
  return [
    ...examples.filter(relevant),
    ...examples.filter((e) => !relevant(e)),
  ];
}

/**
 * Splits a task into its title (the first non-empty line, cut to
 * {@link TITLE_MAX} characters) and the rest of the text.
 */
export function splitTask(text: string): { title: string; rest: string } {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim() !== "");
  if (index === -1) return { title: "", rest: "" };
  const first = lines[index].trim();
  const title = first.length > TITLE_MAX
    ? `${first.slice(0, TITLE_MAX).trimEnd()}…`
    : first;
  const rest = lines.slice(index + 1).join("\n").trim();
  return { title, rest };
}

/** The first line of an example prompt, shown on its card. */
export function firstLine(text: string): string {
  return splitTask(text).title;
}

/**
 * Reads a stream event's discriminator. Events may name it `kind` (as
 * libswamp does) or `type`; either is accepted.
 */
function eventKind(event: unknown): string | null {
  if (event === null || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  const kind = record.kind ?? record.type;
  return typeof kind === "string" ? kind : null;
}

function str(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/** Normalises a `start.signin` stream event, or null for one to skip. */
export function toSigninEvent(event: unknown): SigninEvent | null {
  const kind = eventKind(event);
  const record = event as Record<string, unknown>;
  switch (kind) {
    case "device_verification": {
      const complete = str(record, "verificationUriComplete");
      return {
        kind,
        userCode: str(record, "userCode"),
        verificationUri: str(record, "verificationUri"),
        ...(complete !== "" && { verificationUriComplete: complete }),
      };
    }
    case "polling":
    case "securing_session":
      return { kind };
    case "completed":
      return { kind, username: str(record, "username") };
    case "error":
      return { kind, message: str(record, "message") || "Sign-in failed." };
    default:
      return null;
  }
}

const ATTEMPT_CHOICES = ["set", "running_here", "open", "default"] as const;
const ATTEMPT_RESULTS = ["not_found", "failed", "couldnt_start"] as const;
const FAILURE_REASONS = [
  "container",
  "no_display",
  "ssh",
  "remote_browser",
] as const;

function oneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(
    value,
  );
}

/** The well-formed `tried` and `reason` of a launch, dropping anything else. */
export function toLaunchFailure(
  record: Record<string, unknown>,
): LaunchFailure {
  const failure: LaunchFailure = {};
  if (Array.isArray(record.tried)) {
    failure.tried = record.tried.flatMap((raw): TerminalAttempt[] => {
      if (typeof raw !== "object" || raw === null) return [];
      const a = raw as Record<string, unknown>;
      return typeof a.terminal === "string" &&
          oneOf(ATTEMPT_CHOICES, a.chosen) && oneOf(ATTEMPT_RESULTS, a.result)
        ? [{ terminal: a.terminal, chosen: a.chosen, result: a.result }]
        : [];
    });
  }
  if (oneOf(FAILURE_REASONS, record.reason)) failure.reason = record.reason;
  return failure;
}

const ATTEMPT_TEXT: Record<TerminalAttempt["result"], string> = {
  not_found: "not found",
  failed: "exited with an error",
  couldnt_start: "couldn't start",
};

const REASON_TEXT: Record<NonNullable<LaunchFailure["reason"]>, string> = {
  container:
    "swamp start is running inside a container (toolbox or distrobox), so your desktop's terminals aren't available to it. Run swamp start on the host, or copy the command.",
  no_display:
    "No graphical display was found to open a terminal on. Copy the command instead.",
  ssh:
    "swamp start is running over SSH, so a window would open where you can't see it. Copy the command instead.",
  remote_browser:
    "This page is open on another machine, so a window would open where you can't see it. Copy the command instead.",
};

/**
 * The one line under the copy-command steps: what was tried and what to do.
 * `repeated` is set when the attempt before this one failed too.
 */
export function launchFailureLine(
  failure: LaunchFailure,
  repeated = false,
): string {
  const parts = [
    repeated ? "Still couldn't open a terminal." : "Couldn't open a terminal.",
  ];
  const tried = failure.tried ?? [];
  if (tried.length > 0) {
    parts.push(
      `Tried: ${
        tried.map((t) =>
          `${t.terminal} (${
            t.chosen === "open" || t.chosen === "running_here" ? "open, " : ""
          }${ATTEMPT_TEXT[t.result]})`
        ).join(", ")
      }.`,
    );
  }
  if (failure.reason !== undefined) {
    parts.push(REASON_TEXT[failure.reason]);
  } else if (tried.some((t) => t.result === "not_found")) {
    // Only a PATH lookup reports not found, so this is a Linux desktop.
    parts.push("Set TERMINAL to your terminal, or copy the command.");
  } else {
    parts.push("Copy the command instead.");
  }
  return parts.join(" ");
}

/**
 * Whether a launch opened no window, and whether the one before it opened
 * none either, so the page can say a retry failed again.
 */
export function failureStreak(
  lastFailed: boolean,
  launch: { opened?: boolean; method?: string } | undefined,
): { failed: boolean; repeated: boolean } {
  const failed = launch !== undefined && !launchOpened(launch);
  return { failed, repeated: failed && lastFailed };
}

/** Normalises a `start.launch` stream event, or null for one to skip. */
export function toLaunchEvent(event: unknown): LaunchEvent | null {
  const kind = eventKind(event);
  const record = event as Record<string, unknown>;
  switch (kind) {
    case "checking":
    case "enrolling":
    case "brief_written":
    case "window_opening":
      return { kind };
    case "launched": {
      const launched: Extract<LaunchEvent, { kind: "launched" }> = {
        kind,
        method: str(record, "method") as LaunchMethod,
        command: str(record, "command"),
      };
      if (typeof record.opened === "boolean") launched.opened = record.opened;
      return { ...launched, ...toLaunchFailure(record) };
    }
    case "error":
      return { kind, message: str(record, "message") || "Launch failed." };
    default:
      return null;
  }
}

/** The launch progress steps, in order, as the checklist shows them. */
const LAUNCH_STEPS = [
  "checking",
  "enrolling",
  "brief_written",
  "window_opening",
  "launched",
] as const;

export type LaunchStep = typeof LAUNCH_STEPS[number];

/** The resume progress steps: a launch's, without writing the brief. */
const RESUME_STEPS: readonly LaunchStep[] = LAUNCH_STEPS.filter((s) =>
  s !== "brief_written"
);

export type ChecklistItem = {
  step: LaunchStep;
  state: "done" | "active" | "pending";
};

function checklist(
  steps: readonly LaunchStep[],
  reached: LaunchStep | null,
): ChecklistItem[] {
  const at = reached === null ? -1 : steps.indexOf(reached);
  return steps.map((step, i) => ({
    step,
    state: i < at || (i === at && step === "launched")
      ? "done"
      : i === at
      ? "active"
      : "pending",
  }));
}

/**
 * Each checklist step's state, given the furthest step reached so far.
 * Steps before it are done; it is active, or done once it is `launched`.
 */
export function launchChecklist(reached: LaunchStep | null): ChecklistItem[] {
  return checklist(LAUNCH_STEPS, reached);
}

/** {@link launchChecklist} for `start.resume`, which writes no brief. */
export function resumeChecklist(reached: LaunchStep | null): ChecklistItem[] {
  return checklist(RESUME_STEPS, reached);
}

/** The shape a workspace name must have (checked again by the server). */
const WORKSPACE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** True when `name` is a valid workspace name. */
export function isValidWorkspaceName(name: string): boolean {
  return WORKSPACE_NAME_PATTERN.test(name);
}

/**
 * Why `name` can't be used for a new workspace, or null when it can. An
 * empty name has no message; the create button is just disabled.
 */
export function newWorkspaceNameProblem(
  name: string,
  existing: readonly WorkspaceSummary[],
): string | null {
  if (name === "") return null;
  if (!isValidWorkspaceName(name)) {
    return "Use lowercase letters, digits and dashes";
  }
  if (existing.some((w) => w.name === name)) {
    return "A workspace with that name exists — pick it above or choose " +
      "another name";
  }
  return null;
}

/** A column the workspace list can be sorted by. */
export type WorkspaceSortKey = "name" | "created" | "updated";

/** How the workspace list is ordered. */
export interface WorkspaceOrder {
  key: WorkspaceSortKey;
  dir: "asc" | "desc";
}

/** Newest created first: the list's order until someone picks another. */
export const DEFAULT_WORKSPACE_ORDER: WorkspaceOrder = {
  key: "created",
  dir: "desc",
};

/** Where the chosen order is kept between visits, in this browser only. */
export const WORKSPACE_ORDER_KEY = "swamp-start-workspace-order";

/** Reads a stored `key:dir` order, else newest created first. */
export function parseWorkspaceOrder(value: string | null): WorkspaceOrder {
  const [key, dir] = (value ?? "").split(":");
  return (key === "name" || key === "created" || key === "updated") &&
      (dir === "asc" || dir === "desc")
    ? { key, dir }
    : DEFAULT_WORKSPACE_ORDER;
}

/** The stored form of an order, read back by {@link parseWorkspaceOrder}. */
export function formatWorkspaceOrder(order: WorkspaceOrder): string {
  return `${order.key}:${order.dir}`;
}

/**
 * The order after a click on a column header: the same column flips, a new
 * one starts A to Z for names and newest first for dates.
 */
export function nextWorkspaceOrder(
  current: WorkspaceOrder,
  key: WorkspaceSortKey,
): WorkspaceOrder {
  if (current.key === key) {
    return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  return { key, dir: key === "name" ? "asc" : "desc" };
}

const byName = (a: WorkspaceSummary, b: WorkspaceSummary) =>
  a.name.localeCompare(b.name, undefined, {
    numeric: true,
    sensitivity: "base",
  });

function timeOf(iso: string | null | undefined): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : t;
}

/**
 * Workspaces in `order`. Names ignore case and read digits as numbers;
 * workspaces with no readable date go last either way, and ties fall back
 * to the name.
 */
export function sortWorkspaces(
  workspaces: readonly WorkspaceSummary[],
  order: WorkspaceOrder = DEFAULT_WORKSPACE_ORDER,
): WorkspaceSummary[] {
  const sign = order.dir === "asc" ? 1 : -1;
  if (order.key === "name") {
    return [...workspaces].sort((a, b) => sign * byName(a, b));
  }
  const field = order.key === "created" ? "createdAt" : "updatedAt";
  return [...workspaces].sort((a, b) => {
    const ta = timeOf(a[field]);
    const tb = timeOf(b[field]);
    if (ta === null || tb === null) {
      return ta === tb ? byName(a, b) : ta === null ? 1 : -1;
    }
    return sign * (ta - tb) || byName(a, b);
  });
}

/**
 * How long ago `iso` was: "just now", "N units ago" for the last week, else
 * the ISO date (flagged so callers can phrase it). Null when unreadable.
 */
function relativeTime(
  iso: string | null | undefined,
  now: Date,
): { text: string; isDate: boolean } | null {
  if (iso === null || iso === undefined) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const seconds = Math.max(0, Math.round((now.getTime() - then) / 1000));
  const ago = (n: number, unit: string) => ({
    text: `${n} ${unit}${n === 1 ? "" : "s"} ago`,
    isDate: false,
  });
  if (seconds < 60) return { text: "just now", isDate: false };
  if (seconds < 3600) return ago(Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return ago(Math.floor(seconds / 3600), "hour");
  if (seconds < 7 * 86400) return ago(Math.floor(seconds / 86400), "day");
  return { text: new Date(then).toISOString().slice(0, 10), isDate: true };
}

/**
 * A short "updated" phrase: "5m ago", "3h ago" or "2d ago" for the last week,
 * else the day as {@link createdLabel} gives it. Null when unreadable.
 */
export function updatedLabel(
  updatedAt: string | null,
  now: Date,
): string | null {
  const t = updatedAt === null ? NaN : Date.parse(updatedAt);
  if (Number.isNaN(t)) return null;
  const minutes = Math.max(0, Math.floor((now.getTime() - t) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d ago`;
  return createdLabel(updatedAt, now);
}

/**
 * A lower-case "launched" phrase for the resume summary: "launched 3 hours
 * ago", or "launched on 2026-09-01" after a week. Null when unreadable.
 */
export function launchedLabel(
  at: string | null | undefined,
  now: Date,
): string | null {
  const when = relativeTime(at, now);
  if (when === null) return null;
  return when.isDate ? `launched on ${when.text}` : `launched ${when.text}`;
}

/**
 * What the workspace holds, as "2 behaviors, 1 workflow", or "Nothing built
 * yet" when both are zero. Null when the server didn't say.
 */
export function contentsLabel(
  contents: StartStatus["contents"],
): string | null {
  if (!contents) return null;
  const { models, workflows } = contents;
  if (models === 0 && workflows === 0) return "Nothing built yet";
  const count = (n: number, unit: string) =>
    `${n} ${unit}${n === 1 ? "" : "s"}`;
  return `${count(models, "behavior")}, ${count(workflows, "workflow")}`;
}

/**
 * The home screen's launch button: a workspace not yet trusted on this
 * machine asks for that confirmation with the same click.
 */
export function resumeLaunchLabel(working: boolean, trusted: boolean): string {
  if (working) return "Launching…";
  return trusted ? "Launch agent" : "Trust folder and launch";
}

/** The home screen's one line of guidance for reopening a task's agent. */
export function resumeGuidance(
  harness: StartStatus["harness"],
  briefFile?: string,
): string {
  const name = harness?.displayName ?? "Your agent";
  return harness?.canResume === true
    ? "Pick up the conversation where you left off. " +
      `${name} opens in a new window with your earlier session.`
    : `${name} opens in a new window in this workspace. The task is in ` +
      `${briefFile ?? "its brief under tasks/"} if it needs a reminder.`;
}

/**
 * Splits the harness list into the ones found on this machine (launchable
 * first, otherwise in table order) and the ones that weren't.
 */
export function splitHarnesses(
  list: readonly StartHarness[],
): { available: StartHarness[]; unavailable: StartHarness[] } {
  const found = list.filter((h) => h.found);
  return {
    available: [
      ...found.filter((h) => h.launchable),
      ...found.filter((h) => !h.launchable),
    ],
    unavailable: list.filter((h) => !h.found),
  };
}

/** Which import field a problem belongs to, and what to say about it. */
export interface ImportProblem {
  field: "path" | "name";
  message: string;
}

/**
 * Why the import form can't be sent yet, or null when it can. The name is
 * optional: it's checked only when given.
 */
export function importProblem(
  path: string,
  name: string,
  existingNames: readonly string[],
): ImportProblem | null {
  const trimmedName = name.trim();
  if (trimmedName !== "") {
    if (!isValidWorkspaceName(trimmedName)) {
      return {
        field: "name",
        message: "Use lowercase letters, digits and dashes",
      };
    }
    if (existingNames.includes(trimmedName)) {
      return {
        field: "name",
        message: "A workspace with that name exists — choose another name, " +
          "or leave it empty",
      };
    }
  }
  if (path.trim() === "") {
    return { field: "path", message: "Enter the folder to import" };
  }
  return null;
}

/**
 * A folder path short enough for a list row: the home folder as `~`, then
 * as many trailing folders as fit after `…/`, since the end names the
 * workspace. A last folder too long on its own is cut in the middle.
 */
export function pathLabel(path: string, max: number): string {
  const home =
    /^(\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/
      .exec(path);
  const short = home ? `~${path.slice(home[0].length)}` : path;
  if (short.length <= max) return short;
  const sep = short.includes("\\") && !short.includes("/") ? "\\" : "/";
  const drive = home ? null : /^[A-Za-z]:(?=\\)/.exec(short)?.[0] ?? null;
  const parts = (drive ? short.slice(drive.length) : short).split(sep);
  const root = home ? `~${sep}` : `${drive ?? ""}${sep}`;
  let tail = parts.pop() ?? "";
  if (root.length + 2 + tail.length > max) {
    return `${root}…${sep}${middleEllipsis(tail, max - root.length - 2)}`;
  }
  while (parts.length > 1) {
    const next = `${parts[parts.length - 1]}${sep}${tail}`;
    if (root.length + 2 + next.length > max) break;
    tail = next;
    parts.pop();
  }
  return `${root}…${sep}${tail}`;
}

/**
 * `text` shortened to at most `max` characters by replacing its middle with
 * an ellipsis, so both the start and the end stay readable.
 */
export function middleEllipsis(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…".slice(0, Math.max(0, max));
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${text.slice(0, head)}…${tail > 0 ? text.slice(-tail) : ""}`;
}

/**
 * The message for a failed `start.workspace.choose` or
 * `start.workspace.import`, by error code.
 */
export function workspaceChooseError(
  code: string | undefined,
  message: string,
): string {
  switch (code) {
    case "not_found":
      return "There's no folder at that path. Check it and try again.";
    case "not_a_repo":
      return "This isn't a swamp folder.";
    case "name_taken":
      return "A workspace with that name already exists. Choose another " +
        "name.";
    case "invalid_name":
      return "That name isn't allowed. Use lowercase letters, digits and " +
        "dashes.";
    case "not_a_workspace":
      return "That folder exists but isn't a swamp workspace. Choose another " +
        "name.";
    default:
      return startErrorText(code) ??
        (message || "Couldn't open that workspace. Try again.");
  }
}

/**
 * Friendly text for the error codes any `start.*` request can fail with,
 * or null for a code with no special wording.
 */
export function startErrorText(code: string | undefined): string | null {
  switch (code) {
    case "not_signed_in":
      return "Sign in to Swamp Club first. Reload this page to sign in.";
    case "workspace_missing":
      return "That workspace's folder isn't there any more. It may have " +
        "been moved or deleted. Import it from its new location, or pick " +
        "another workspace.";
    case "task_file_exists":
      return "There's already a file at this task's brief path (under " +
        "tasks/) that Swamp didn't write. Move or rename it, then launch " +
        "again.";
    case "registry_unreadable":
      return "Swamp couldn't read its list of workspaces " +
        "(`workspaces.json` in the Swamp config folder). Fix that file, " +
        "then reload this page.";
    default:
      return null;
  }
}

/** Display names for the agent harnesses swamp supports, by tool id. */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
  copilot: "Copilot",
  kiro: "Kiro",
  pi: "Pi",
  amp: "Amp",
  antigravity: "Antigravity",
};

/** A tool id's display name; an unknown id is shown as it is. */
export function toolDisplayName(id: string): string {
  return TOOL_DISPLAY_NAMES[id] ?? id;
}

/** Joins names as "A", "A and B" or "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The extra tools `start.harness.choose` should set up: the checked ones,
 * without the picked agent (always set up) or ones already enrolled.
 */
export function extraToolsToSend(
  checked: Iterable<string>,
  picked: string,
  enrolled: readonly string[],
): string[] {
  const out: string[] = [];
  for (const id of checked) {
    if (id === picked || enrolled.includes(id) || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/**
 * Whether the agent screen shows the "also set up" agents open. A first
 * launch in a new workspace (nothing set up yet, no extras ticked) folds
 * them away; otherwise they stay open.
 */
export function showExtrasOpen(
  enrolledTools: readonly string[] | undefined,
  tools: readonly string[] | undefined,
): boolean {
  return (enrolledTools ?? []).length > 0 || (tools ?? []).length > 0;
}

/**
 * The agent screen's heading and intro. With one launchable agent there is
 * nothing to pick, so it names that agent; the intro is null while none is
 * known.
 */
export function agentScreenHeading(
  launchableCount: number,
  name: string | undefined,
): { heading: string; intro: string | null } {
  if (launchableCount === 1 && name) {
    return {
      heading: "Your agent",
      intro:
        `Swamp found ${name} on this machine. It opens in a new window and starts on your task.`,
    };
  }
  return {
    heading: "Who should do the work?",
    intro: launchableCount === 0
      ? null
      : `${
        launchableCount === 1
          ? "Swamp found one agent on this machine."
          : `Swamp found ${launchableCount} agents on this machine.`
      } The one you pick opens in a new window and starts on your task.`,
  };
}

/**
 * The trust screen's line naming every tool the workspace is set up for,
 * the harness first. Null when only one tool is involved.
 */
export function setupSummary(
  enrolled: readonly string[] | undefined,
  tools: readonly string[] | undefined,
  harnessId: string | undefined,
): string | null {
  const ids: string[] = [];
  for (const id of [harnessId, ...(enrolled ?? []), ...(tools ?? [])]) {
    if (id !== undefined && id !== "" && !ids.includes(id)) ids.push(id);
  }
  if (ids.length <= 1) return null;
  const names = joinNames(ids.map(toolDisplayName));
  const opens = harnessId ? `${toolDisplayName(harnessId)} opens.` : "";
  return `Swamp sets this workspace up for ${names}.${opens && ` ${opens}`}`;
}

/** At most this many agent tags on a workspace card before "+N". */
const MAX_AGENT_TAGS = 3;

/**
 * The agent tags on a workspace card: every agent it is set up for, the one
 * its task was launched with first, cut to {@link MAX_AGENT_TAGS} with the
 * rest counted and listed for a hover.
 */
export function workspaceAgentTags(summary: WorkspaceSummary): {
  tags: { id: string; name: string; launched: boolean }[];
  more: number;
  moreTitle: string | null;
} {
  const launched = summary.step === "launched" ? summary.harness : null;
  const ids = [...new Set(summary.enrolledTools ?? [])];
  if (launched && !ids.includes(launched)) ids.unshift(launched);
  ids.sort((a, b) => (a === launched ? -1 : b === launched ? 1 : 0));
  const shown = ids.slice(0, MAX_AGENT_TAGS);
  const rest = ids.slice(MAX_AGENT_TAGS);
  return {
    tags: shown.map((id) => ({
      id,
      name: toolDisplayName(id),
      launched: id === launched,
    })),
    more: rest.length,
    moreTitle: rest.length > 0 ? joinNames(rest.map(toolDisplayName)) : null,
  };
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** "11 Oct", with the year when it isn't this year. */
export function createdLabel(
  createdAt: string | null | undefined,
  now: Date,
): string | null {
  if (!createdAt) return null;
  const t = new Date(createdAt);
  if (Number.isNaN(t.getTime())) return null;
  const day = `${t.getDate()} ${MONTHS.at(t.getMonth())}`;
  return t.getFullYear() === now.getFullYear()
    ? day
    : `${day} ${t.getFullYear()}`;
}

/**
 * When a task was created, always with its date and time, and how long ago
 * for the last week: "Created 12 Oct, 14:05 · 2 hours ago". The year is
 * added when it isn't this year. Null when the time is missing or
 * unreadable.
 */
export function taskCreatedLabel(
  createdAt: string | null | undefined,
  now: Date,
): string | null {
  if (!createdAt) return null;
  const t = new Date(createdAt);
  if (Number.isNaN(t.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${t.getDate()} ${MONTHS.at(t.getMonth())}${
    t.getFullYear() === now.getFullYear() ? "" : ` ${t.getFullYear()}`
  }`;
  const absolute = `Created ${day}, ${pad(t.getHours())}:${
    pad(t.getMinutes())
  }`;
  const when = relativeTime(createdAt, now);
  return when && !when.isDate ? `${absolute} · ${when.text}` : absolute;
}

/** What a task that hasn't launched is waiting on, by step. */
function unlaunchedStepLabel(step: TaskSummary["step"]): string {
  switch (step) {
    case "agent":
      return "choosing an agent";
    case "trust":
      return "ready to launch";
    default:
      return "writing";
  }
}

/**
 * A task card's status: "Launched 3 hours ago" (or "Launched on
 * 2026-09-01"), else "Not launched — writing" and the like.
 */
export function taskStatusLabel(task: TaskSummary, now: Date): string {
  if (task.closedAt) return closedLabel(task.closedAt, now);
  if (task.step === "launched") {
    const when = relativeTime(task.launchedAt, now);
    if (when === null) return "Launched";
    return when.isDate ? `Launched on ${when.text}` : `Launched ${when.text}`;
  }
  return `Not launched — ${unlaunchedStepLabel(task.step)}`;
}

/** "Closed 3 hours ago", or "Closed on 4 Oct" once it is a date. */
export function closedLabel(
  closedAt: string | null | undefined,
  now: Date,
): string {
  const when = relativeTime(closedAt, now);
  if (when === null) return "Closed";
  return when.isDate ? `Closed on ${when.text}` : `Closed ${when.text}`;
}

/** The home list's two groups, each keeping the server's order. */
export function splitClosedTasks(
  tasks: readonly TaskSummary[],
): { open: TaskSummary[]; closed: TaskSummary[] } {
  return {
    open: tasks.filter((t) => !t.closedAt),
    closed: tasks.filter((t) => !!t.closedAt),
  };
}

/**
 * The "All tasks (N)" link back to the workspace's home, from a count of
 * every task. Null when the workspace has none.
 */
export function allTasksLabel(tasks: number | undefined): string | null {
  if (tasks === undefined || !Number.isFinite(tasks) || tasks < 1) {
    return null;
  }
  return `All tasks (${Math.floor(tasks)})`;
}

/**
 * The tools `start.tools.add` should set up: the ticked ones not already
 * enrolled, once each, in tick order.
 */
export function toolsToAdd(
  checked: Iterable<string>,
  enrolled: readonly string[],
): string[] {
  const out: string[] = [];
  for (const id of checked) {
    if (id === "" || enrolled.includes(id) || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/** The workspace agents panel's toggle label. */
export function agentsToggleLabel(enrolledCount: number): string {
  const n = Number.isFinite(enrolledCount) && enrolledCount > 0
    ? Math.floor(enrolledCount)
    : 0;
  return `Configured agents (${n})`;
}

/** True when Swamp found the agent here and can start it with a task. */
export function isLaunchable(harness: StartHarness): boolean {
  return harness.found && harness.launchable;
}

/**
 * The agent the agent screen selects: the user's current pick while it can
 * still launch, else the task's own agent, else the agent last picked for a
 * task (in any workspace), else the first that can launch.
 */
export function initialAgentPick(
  launchable: readonly string[],
  current: string | null,
  taskAgent: string | undefined,
  lastAgent: string | undefined,
): string | null {
  const keep = [current, taskAgent, lastAgent].find((id) =>
    id != null && launchable.includes(id)
  );
  return keep ?? launchable[0] ?? null;
}

/**
 * The agents the home screen offers: configured for the workspace and
 * launchable here, the task's own agent first. The task's agent is listed
 * even when it can't be launched, so the screen can show it as unavailable
 * rather than silently offering another.
 */
export function launchChoices(
  harnesses: readonly StartHarness[],
  enrolled: readonly string[],
  taskHarness: string | null,
): StartHarness[] {
  const usable = harnesses.filter((h) =>
    h.id === taskHarness || (isLaunchable(h) && enrolled.includes(h.id))
  );
  return usable.sort((a, b) =>
    a.id === taskHarness ? -1 : b.id === taskHarness ? 1 : 0
  );
}

/**
 * True when a launch opened a window, rather than offering a command to
 * copy. A launch that doesn't say is taken to have opened one.
 */
export function launchOpened(
  launch: { opened?: boolean; method?: string } | undefined,
): boolean {
  return launch?.opened !== false && launch?.method !== "copy_command";
}

/** True for an `https:` URL, the only kind the page links out to. */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * What a summary names from a workspace's contents: each behavior as
 * "name · type" and each workflow by name, with how many more there are.
 */
export function contentsNames(contents: StartStatus["contents"]): {
  models: string[];
  moreModels: number;
  workflows: string[];
  moreWorkflows: number;
} | null {
  if (!contents) return null;
  const models = (contents.modelList ?? []).map((m) => {
    const type = m.type.split("/").at(-1) ?? m.type;
    return `${m.name} · ${type}`;
  });
  const workflows = [...(contents.workflowList ?? [])];
  return {
    models,
    moreModels: Math.max(0, contents.models - models.length),
    workflows,
    moreWorkflows: Math.max(0, contents.workflows - workflows.length),
  };
}

/**
 * The hint under the first-run create form: where new workspaces go when
 * no other folder is chosen.
 */
export function workspaceLocationHint(defaultLocation: string): string {
  return defaultLocation === ""
    ? "Workspaces live in `~/.swamp/workspaces` on this machine. No Git needed."
    : `New workspaces go in \`${defaultLocation}\` unless you choose another folder. No Git needed.`;
}

/** The server's answer to `start.workspace.location.check`. */
export type LocationCheckReply =
  | { ok: true; path: string }
  | {
    ok: false;
    field: "name" | "location";
    code: string;
    message: string;
    path?: string;
  };

/**
 * What a new-workspace location check is about: the name it would be
 * created under and the folder typed (empty for the default). A reply is
 * shown only while it still matches what is typed.
 */
export function locationCheckKey(name: string, location: string): string {
  return `${name}\u0000${location.trim()}`;
}

/**
 * The workspace name to suggest. The server offers a fresh random name each
 * time the list is read; the page keeps the one it showed first, so the
 * suggestion doesn't change while someone reads, until it is taken.
 */
export function keepSuggestion(
  current: string,
  offered: string,
  taken: readonly string[],
): string {
  return current !== "" && !taken.includes(current) ? current : offered;
}

/**
 * The workspace name a folder gets on import, as the server names it: the
 * folder's name in lowercase, with runs of other characters as one dash.
 */
export function nameFromFolder(folder: string): string {
  const slug = folder.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(
    /^-+|-+$/g,
    "",
  ).slice(0, 63).replace(/-+$/, "");
  return slug || "workspace";
}

/**
 * The name an import of `path` defaults to, or null while the path has no
 * folder name to go on yet (empty, `~`, `.` or `..`).
 */
export function importNameFromPath(path: string): string | null {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  if (base === "" || base === "~" || base === "." || base === "..") {
    return null;
  }
  return nameFromFolder(base);
}

/** Good first tasks, one shown at random in the empty task box. */
export const FIRST_TASK_IDEAS: readonly string[] = [
  "Check the site I give you for broken links",
  "Tell me when the page at an address I give you changes",
  "Check every URL in a sitemap I give you still loads",
  "Validate the JSON files in a folder I point you to against a schema",
  "Find the CSV files in a folder I name whose columns don't match",
  "Flag Markdown files in a folder I name with missing front matter",
  "Show me today's exchange rates for the currencies I list",
  "Get this week's weather forecast for my city from Open-Meteo",
  "Tell me which npm packages I name have a new major version",
  "Summarise the newest posts on an RSS feed I give you",
  "Summarise yesterday's failed GitHub Actions runs",
  "Check which of my domains' TLS certificates expire this month",
  "List the open pull requests waiting on my review",
  "List the Kubernetes pods restarting in staging",
  "Tell me which of my EC2 instances have been running for more than 30 days",
  "Find S3 buckets that allow public access",
  "Show me last week's AWS spend by service",
  "List the Terraform resources that drifted from their state",
  "Check our DNS records point where we think they do",
  "Tell me which GitHub repos haven't had a commit in a year",
];

/** One first-task idea, picked with `random` (0 ≤ x < 1). */
export function pickFirstTaskIdea(random: number): string {
  const index = Math.min(
    FIRST_TASK_IDEAS.length - 1,
    Math.max(0, Math.floor(random * FIRST_TASK_IDEAS.length)),
  );
  return FIRST_TASK_IDEAS[index];
}

/** A request that takes the page one screen back, as Back on it would. */
export type BackRequest =
  | "start.workspace.leave"
  | "start.tasks.show"
  | "start.new_task.cancel"
  | "start.back"
  | "start.handoff.leave";

type NavStatus = Pick<
  StartStatus,
  "screen" | "taskId" | "tasks" | "reachedFrom"
>;

const LAUNCH_SCREENS: ReadonlySet<string> = new Set([
  "agent",
  "trust",
  "launched",
  "handed_off",
]);

function hasTasks(status: NavStatus): boolean {
  return (status.tasks?.length ?? 0) > 0;
}

/**
 * Where Back goes from a screen: a new task returns to the workspace's
 * tasks, a launch step to its task, a launched task to the task list, and a
 * workspace's first screen to all workspaces. Null where there is no back.
 */
export function backRequest(status: NavStatus): BackRequest | null {
  // A kick-off reaches its launch step from the panel on all workspaces.
  if (status.reachedFrom === "kickoff" && LAUNCH_SCREENS.has(status.screen)) {
    return "start.workspace.leave";
  }
  if (
    status.reachedFrom === "home" &&
    (status.screen === "agent" || status.screen === "trust")
  ) {
    return "start.tasks.show";
  }
  switch (status.screen) {
    case "home":
      return "start.workspace.leave";
    case "task":
      if (!hasTasks(status)) return "start.workspace.leave";
      return status.taskId === undefined
        ? "start.new_task.cancel"
        : "start.tasks.show";
    case "agent":
    case "trust":
      return "start.back";
    case "launched":
      return "start.tasks.show";
    case "handed_off":
      return "start.handoff.leave";
    default:
      return null;
  }
}

/**
 * The browser history entry a screen sits on above the workspace list:
 * 1 inside a workspace, 2 on a task's launch. No forward step climbs more
 * than one, since Chrome's Back skips entries added without a click between.
 */
export function navDepth(status: NavStatus): number {
  switch (status.screen) {
    case "home":
    case "task":
      return 1;
    case "agent":
    case "trust":
    case "launched":
    case "handed_off":
      return 2;
    default:
      return 0;
  }
}

/** How to bring the page's history entries in line with the screen. */
export type HistorySync =
  | { kind: "none" }
  | { kind: "push"; depth: number }
  | { kind: "go"; delta: number; to: number };

/**
 * The one history move that puts the page on an entry for `want`, given the
 * depth of each entry the page made (index 0 is the page's own) and the one
 * it is on. Up adds a single entry, never several in a row, since Chrome's
 * Back skips entries added without a click between; down returns to the
 * nearest earlier entry not above `want`, never past the page's first.
 */
export function planHistorySync(
  entries: readonly number[],
  at: number,
  want: number,
): HistorySync {
  const here = entries[at] ?? 0;
  if (want > here) return { kind: "push", depth: want };
  if (want === here) return { kind: "none" };
  let to = at - 1;
  while (to > 0 && (entries[to] ?? 0) > want) to--;
  to = Math.max(0, to);
  return { kind: "go", delta: to - at, to };
}

/**
 * What a click on a finished step in the rail sends: Workspace leaves for
 * all workspaces, and Task steps back from launch. A launched task can't go
 * back to its task, so there Task is not a link.
 */
export function railRequest(
  step: "workspace" | "task",
  screen: StartStatus["screen"],
  reachedFrom?: StartStatus["reachedFrom"],
): BackRequest | null {
  // A kick-off's task is the panel's, never typed in the editor.
  if (step === "task" && reachedFrom === "kickoff") return null;
  if (step === "workspace") {
    return screen === "task" || screen === "agent" || screen === "trust" ||
        screen === "launched" || screen === "handed_off"
      ? "start.workspace.leave"
      : null;
  }
  return screen === "agent" || screen === "trust" || screen === "handed_off"
    ? "start.back"
    : null;
}

/** The agents "Start from your past sessions" can read with. */
export type PastSessionsHarness = "claude" | "codex";

/** A window in days, or all history (no start date). */
export type PastSessionsWindow = number | "all";

/** The window choices offered; the default is 30 days. */
export const PAST_SESSIONS_WINDOWS: readonly PastSessionsWindow[] = [
  7,
  30,
  90,
  180,
  365,
  "all",
];
export const PAST_SESSIONS_DEFAULT_WINDOW: PastSessionsWindow = 30;

/** Past this many days a window gets the note that assessing takes longer. */
const PAST_SESSIONS_LONG_WINDOW = 90;

export function pastSessionsWindowLabel(window: PastSessionsWindow): string {
  return window === "all" ? "All history" : `Last ${window} days`;
}

/** The window a select value names; anything else is the default. */
export function parsePastSessionsWindow(value: string): PastSessionsWindow {
  return PAST_SESSIONS_WINDOWS.find((w) => String(w) === value) ??
    PAST_SESSIONS_DEFAULT_WINDOW;
}

/** True for the choices that get the "takes longer to assess" note. */
export function isLongPastSessionsWindow(window: PastSessionsWindow): boolean {
  return window === "all" || window > PAST_SESSIONS_LONG_WINDOW;
}

/** The harnesses whose history was found here, Claude Code first. */
export function pastSessionsHarnesses(
  signals: StartSignals,
): PastSessionsHarness[] {
  return [
    ...(signals.claudeTranscripts === true ? ["claude" as const] : []),
    ...(signals.codexSessions === true ? ["codex" as const] : []),
  ];
}

/** Whether to offer "Start from your past sessions" at all. */
export function showPastSessions(
  status: Pick<StartStatus, "signals">,
): boolean {
  return pastSessionsHarnesses(status.signals).length > 0;
}

/**
 * The workspace name to prefill: `swampify`, or `swampify-2`, `-3`… when
 * taken.
 */
export function swampifyWorkspaceName(taken: readonly string[]): string {
  const names = new Set(taken);
  if (!names.has("swampify")) return "swampify";
  let n = 2;
  while (names.has(`swampify-${n}`)) n++;
  return `swampify-${n}`;
}

/**
 * The excluded paths typed one per line: trimmed, blanks dropped, repeats
 * removed. The server checks each path; this only splits.
 */
export function parseExcludedPaths(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const path = line.trim();
    if (path !== "" && !out.includes(path)) out.push(path);
  }
  return out;
}
