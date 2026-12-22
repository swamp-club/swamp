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

import type { WorkspaceActiveRun } from "../../domain/start/active_run.ts";
import {
  lastRunsByBehavior,
  summariseSwampifyProgress,
  type SwampifyProgress,
  type SwampifyProgressRow,
} from "../../domain/start/swampify_progress.ts";
import {
  normalizeWorkProfile,
  WORK_PROFILE_FILE,
} from "../../domain/start/work_profile.ts";
import { getLogger } from "@logtape/logtape";
import type { FolderPicker } from "../../domain/start/folder_picker.ts";
import { createSystemFolderPicker } from "../../infrastructure/process/folder_picker.ts";
import { basename, join } from "@std/path";
import { ensureDir } from "@std/fs";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import {
  builtInToolConfig,
  isBuiltInTool,
} from "../../domain/repo/custom_tool.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import {
  isSwampBrief,
  renderBrief,
  swampifyPageUrl,
} from "../../domain/start/brief.ts";
import {
  canResume,
  effectiveTrustMode,
  findHarness,
  type HarnessDefinition,
  HARNESSES,
  ownAgentPrompt,
  pickBinaryPath,
  planHarnessLaunch,
} from "../../domain/start/harness.ts";
import {
  SWAMPIFY_KICKOFF_HARNESSES,
  SwampifyKickoff,
  type SwampifyKickoffWindow,
} from "../../domain/start/swampify_kickoff.ts";
import {
  type LaunchMethod,
  START_TASK_ID_PATTERN,
  StartSession,
  type TrustMode,
} from "../../domain/start/start_session.ts";
import type { StartSessionRepository } from "../../domain/start/start_session_repository.ts";
import {
  StartTask,
  type StartTaskKind,
} from "../../domain/start/start_task.ts";
import {
  failedLaunchDetail,
  type LaunchOutcome,
  type NoTerminalReason,
  type TerminalAttempt,
  type TerminalLauncher,
} from "../../domain/start/terminal_launcher.ts";
import {
  type AgentSessionFinder,
  isAgentSessionId,
} from "../../domain/start/agent_session.ts";
import {
  CodexSessionFinder,
  codexSessionsRoot,
} from "../../infrastructure/process/agent_sessions/codex_session_finder.ts";
import {
  parseWorkspaceName,
  suggestWorkspaceName,
} from "../../domain/workspace/workspace_name.ts";
import type {
  WorkspaceEntry,
  WorkspaceRegistryRepository,
} from "../../domain/workspace/workspace_registry.ts";
import {
  checkNewWorkspaceFolder,
  createNewWorkspace,
  defaultWorkspaceParent,
  defaultWorkspacePath,
  ensureRegistered,
  ensureWorkspace,
  importableFolder,
  importWorkspace,
  isImportedWorkspace,
  loadWorkspaceRegistry,
  newWorkspaceLocation,
  realPathOrSelf,
  workspacesRoot,
} from "../workspace/workspace_store.ts";
import { WorkspacePreferencesFileRepository } from "../../infrastructure/persistence/workspace_preferences_file_repository.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { atomicWriteTextFile } from "../../infrastructure/persistence/atomic_write.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import {
  briefPath,
  refuseSymlinks,
  StartSessionFileRepository,
  startWritePaths,
} from "../../infrastructure/persistence/start_session_file_repository.ts";
import {
  createSystemTerminalLauncher,
  lookupExecutable,
} from "../../infrastructure/process/terminal/terminal_launcher.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import { apiKeySourceName } from "../../infrastructure/persistence/api_key_source.ts";
import {
  authLogin,
  type AuthLoginDeps,
  type AuthLoginEvent,
  createAuthLoginDeps,
} from "../auth/login.ts";
import type { ClientIdentity } from "../../infrastructure/http/client_identity.ts";

export { expandHome } from "../workspace/workspace_store.ts";

export type SignedInState =
  | {
    readonly kind: "signed_in";
    readonly username?: string;
    readonly source: "file" | "api_key";
  }
  | { readonly kind: "not_signed_in" }
  | { readonly kind: "blocked"; readonly reason: string };

export type StartScreen =
  | "workspace"
  | "task"
  | "sign_in"
  | "blocked"
  | "agent"
  | "trust"
  | "launched"
  // Only the start server presents it, for a task it handed off.
  | "handed_off"
  | "home";

export interface StartSignals {
  readonly kubeconfig: boolean;
  readonly awsConfig: boolean;
  readonly gcloudAdc: boolean;
  readonly claudeTranscripts: boolean;
  readonly codexSessions: boolean;
}

/** Everything the start page renders from. Never carries a secret. */
export interface StartStatus {
  readonly workspacePath: string | null;
  readonly workspaceName: string | null;
  readonly signedIn: "signed_in" | "not_signed_in" | "blocked";
  readonly username?: string;
  readonly blockedReason?: string;
  readonly screen: StartScreen;
  readonly taskId?: string;
  readonly task?: {
    readonly text: string;
    readonly title: string;
    readonly createdAt: string;
    readonly kind: StartTaskKind;
    readonly briefFile?: string;
    readonly closedAt?: string;
  };
  readonly harness?: {
    readonly id: string;
    readonly displayName: string;
    readonly trustMode: TrustMode;
    readonly canResume: boolean;
  };
  readonly launch?: {
    readonly method: LaunchMethod;
    readonly command: string;
    readonly opened: boolean;
    readonly at: string;
    /** what was tried when no window opened */
    readonly tried?: readonly TerminalAttempt[];
    readonly reason?: NoTerminalReason;
  };
  /** what to paste into an agent swamp does not open; names only the brief */
  readonly ownAgentPrompt?: string;
  /** set by the start server: the page Back returns to from a launch step */
  readonly reachedFrom?: "kickoff" | "home";
  readonly contents?: StartContents;
  readonly enrolledTools?: readonly string[];
  readonly tools?: readonly string[];
  readonly alsoOpenElsewhere?: boolean;
  readonly tasks?: readonly StartTaskSummary[];
  /**
   * recorded in the workspace registry on this machine, never read from the
   * workspace; until set, every agent launch asks for confirmation
   */
  readonly trusted: boolean;
  readonly lastAgent?: string;
  readonly canPickFolder: boolean;
  readonly apiKeyFromEnv: boolean;
  readonly signals: StartSignals;
  readonly workProfile?: string;
  readonly swampify?: SwampifyProgress;
}

export interface StartContents {
  readonly models: number;
  readonly workflows: number;
  readonly modelList: readonly {
    readonly name: string;
    readonly type: string;
    /** methods the definition configures; empty when it sets none */
    readonly methods?: readonly string[];
    /** the workflow that runs it as a step, when one does */
    readonly stepOf?: string;
    readonly lastRun?: {
      readonly method: string;
      readonly status: string;
      readonly at: string;
    };
  }[];
  readonly workflowList: readonly string[];
  /** each listed workflow's required inputs, by workflow name */
  readonly workflowInputs?: Readonly<Record<string, readonly string[]>>;
}

const CONTENTS_LIMIT = 8;

export interface StartHarnessInfo {
  readonly id: string;
  readonly displayName: string;
  readonly binary: string;
  readonly binaryPath: string | null;
  readonly found: boolean;
  readonly trustMode: TrustMode;
  readonly launchable: boolean;
}

export interface StartWorkspaceSummary {
  readonly name: string;
  readonly path: string;
  readonly step: StartSession["step"] | null;
  readonly taskTitle: string | null;
  readonly harness: string | null;
  readonly harnessDisplayName: string | null;
  readonly tasks: readonly StartTaskSummary[];
  readonly enrolledTools: readonly string[];
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly running: boolean;
  readonly imported: boolean;
}

export interface StartRepoOps {
  isRepo(path: string): Promise<boolean>;
  init(path: string): Promise<void>;
  enrolledTools(path: string): Promise<string[]>;
  createdAt?(path: string): Promise<string | null>;
  setTools(path: string, tools: string[]): Promise<void>;
}

export interface StartDeps {
  readonly dataDir: string;
  readonly configDir: string;
  readonly os: string;
  readonly checkSignedIn: (live: boolean) => Promise<SignedInState>;
  readonly apiKeyFromEnv: () => boolean;
  readonly repo: StartRepoOps;
  readonly sessions: StartSessionRepository;
  readonly lookup: (name: string) => Promise<string[]>;
  readonly terminalLauncher: TerminalLauncher;
  readonly writeBrief: (
    workspacePath: string,
    briefFile: string,
    content: string,
  ) => Promise<void>;
  readonly signals: () => Promise<StartSignals>;
  /** the guided start flow's brief and features; off gives the earlier ones */
  readonly guidedFlow?: boolean;
  /**
   * makes an extension's type and skills available in a workspace before an
   * agent starts there; false when it could not, and the agent pulls instead
   */
  readonly prepareExtension?: (
    workspacePath: string,
    extension: string,
  ) => Promise<boolean>;
  /** swampify items and last-run summaries; without it neither is shown */
  readonly workspaceRows?: (
    workspacePath: string,
  ) => Promise<readonly SwampifyProgressRow[]>;
  /** the swamp runs in progress in a workspace */
  readonly activeRuns?: (
    workspacePath: string,
  ) => Promise<readonly WorkspaceActiveRun[]>;
  readonly signIn: (ctx: LibSwampContext) => AsyncIterable<AuthLoginEvent>;
  readonly now: () => Date;
  readonly randomUUID: () => string;
  readonly random: () => number;
  readonly isRunning: (workspacePath: string) => Promise<boolean>;
  readonly registry: WorkspaceRegistryRepository;
  readonly homeDir?: string;
  readonly configuredParent?: () => Promise<string | undefined>;
  readonly readBrief?: (
    workspacePath: string,
    briefFile: string,
  ) => Promise<string | null>;
  readonly folderPicker?: FolderPicker;
  /** finds the conversation a launch started, for agents that pick its id */
  readonly agentSessions?: AgentSessionFinder;
  /** the user's description of their work, shared by every workspace */
  readonly workProfile?: {
    load(): Promise<string | null>;
    save(text: string): Promise<void>;
  };
}

/**
 * every workspace write needs sign-in; `swamp start` is exempt from the auth
 * gate only so it can sign the user in
 */
async function requireSignedIn(
  deps: StartDeps,
  action = "before you continue",
): Promise<SignedInState> {
  const signedIn = await deps.checkSignedIn(true);
  if (signedIn.kind === "blocked") {
    throw new UserError(signedIn.reason, "blocked");
  }
  if (signedIn.kind !== "signed_in") {
    throw new UserError(`Sign in to Swamp Club ${action}.`, "not_signed_in");
  }
  return signedIn;
}

export function startWorkspacePath(dataDir: string, name: string): string {
  return defaultWorkspacePath(dataDir, name);
}

export async function resolveStartWorkspacePath(
  deps: StartDeps,
  name: string,
  location: StartWorkspaceLocationInput = {},
): Promise<string> {
  let parsed: string;
  let registered: string | undefined;
  try {
    parsed = parseWorkspaceName(name);
    // Only a lookup: opening the workspace registers it, after sign-in.
    registered = (await loadWorkspaceRegistry(deps, { readOnly: true }))
      .get(parsed)?.path;
  } catch (error) {
    throw asInvalidName(error);
  }
  if (registered !== undefined) return registered;
  return (await newWorkspaceLocation(deps, { name: parsed, ...location }))
    .path;
}

/** a brief or workspace path the prompt refuses leaves the page without one */
function promptFor(
  workspacePath: string,
  briefFile: string,
  kind: StartTaskKind,
  harness: HarnessDefinition,
): string | undefined {
  try {
    return ownAgentPrompt(
      briefPath(workspacePath, briefFile),
      kind,
      // Every harness enrols a built-in tool; the fallback is never reached.
      isBuiltInTool(harness.enrolTool)
        ? builtInToolConfig(harness.enrolTool).skillsDir
        : ".claude/skills",
    );
  } catch {
    return undefined;
  }
}

function deriveScreen(
  session: StartSession | null,
  signedIn: SignedInState,
): StartScreen {
  if (signedIn.kind === "blocked") return "blocked";
  if (signedIn.kind === "not_signed_in") return "sign_in";
  return session?.step ?? "task";
}

export function buildStartStatus(
  workspacePath: string,
  session: StartSession | null,
  signedIn: SignedInState,
  apiKeyFromEnv: boolean,
  signals: StartSignals,
  os: string = Deno.build.os,
  contents?: StartContents,
  enrolledTools?: readonly string[],
): StartStatus {
  const task = session?.task;
  const harness = session?.harness ? findHarness(session.harness) : undefined;
  const launch = session?.launch;
  const prompt = harness && task && session?.briefFile
    ? promptFor(workspacePath, session.briefFile, task.kind, harness)
    : undefined;
  return {
    workspacePath,
    workspaceName: basename(workspacePath),
    signedIn: signedIn.kind,
    ...(signedIn.kind === "signed_in" && signedIn.username
      ? { username: signedIn.username }
      : {}),
    ...(signedIn.kind === "blocked" ? { blockedReason: signedIn.reason } : {}),
    screen: deriveScreen(session, signedIn),
    ...(session ? { taskId: session.id } : {}),
    ...(session && task
      ? {
        task: {
          text: task.text,
          title: task.title(),
          createdAt: session.createdAt,
          kind: task.kind,
          ...(session.briefFile ? { briefFile: session.briefFile } : {}),
          ...(session.closedAt ? { closedAt: session.closedAt } : {}),
        },
      }
      : {}),
    ...(harness
      ? {
        harness: {
          id: harness.id,
          displayName: harness.displayName,
          trustMode: effectiveTrustMode(harness, os),
          canResume: canResume(harness),
        },
      }
      : {}),
    ...(launch
      ? {
        launch: {
          method: launch.method,
          command: launch.command,
          opened: launch.opened,
          at: launch.at,
          ...(launch.tried !== undefined ? { tried: launch.tried } : {}),
          ...(launch.reason !== undefined ? { reason: launch.reason } : {}),
        },
      }
      : {}),
    ...(prompt ? { ownAgentPrompt: prompt } : {}),
    ...(contents ? { contents } : {}),
    ...(enrolledTools ? { enrolledTools } : {}),
    ...(session?.harness ? { tools: session.tools } : {}),
    trusted: false,
    canPickFolder: false,
    apiKeyFromEnv,
    signals,
  };
}

export function buildUnboundStatus(
  signedIn: SignedInState,
  apiKeyFromEnv: boolean,
  signals: StartSignals,
): StartStatus {
  return {
    workspacePath: null,
    workspaceName: null,
    signedIn: signedIn.kind,
    ...(signedIn.kind === "signed_in" && signedIn.username
      ? { username: signedIn.username }
      : {}),
    ...(signedIn.kind === "blocked" ? { blockedReason: signedIn.reason } : {}),
    screen: signedIn.kind === "blocked"
      ? "blocked"
      : signedIn.kind === "not_signed_in"
      ? "sign_in"
      : "workspace",
    trusted: false,
    canPickFolder: false,
    apiKeyFromEnv,
    signals,
  };
}

async function unboundStatus(deps: StartDeps): Promise<StartStatus> {
  return {
    ...buildUnboundStatus(
      await deps.checkSignedIn(true),
      deps.apiKeyFromEnv(),
      await deps.signals(),
    ),
    canPickFolder: await canPickFolder(deps),
  };
}

/** Whether the folder chooser can be offered; a failed check means no. */
async function canPickFolder(deps: StartDeps): Promise<boolean> {
  try {
    return await deps.folderPicker?.available() ?? false;
  } catch {
    return false;
  }
}

async function loadTask(
  deps: StartDeps,
  workspacePath: string,
  id: string,
): Promise<StartSession> {
  const task = await deps.sessions.load(workspacePath, id);
  if (!task) {
    throw new UserError(
      "That task isn't in this workspace any more.",
      "task_missing",
    );
  }
  return task;
}

export interface StartTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly step: StartSession["step"];
  readonly harness: string | null;
  readonly harnessDisplayName: string | null;
  readonly createdAt: string;
  readonly launchedAt: string | null;
  readonly briefFile: string | null;
  readonly closedAt: string | null;
}

function summariseTask(session: StartSession): StartTaskSummary | null {
  const task = session.task;
  if (!task) return null;
  const harness = session.harness ? findHarness(session.harness) : undefined;
  return {
    id: session.id,
    title: task.title(),
    step: session.step,
    harness: harness?.id ?? null,
    harnessDisplayName: harness?.displayName ?? null,
    createdAt: session.createdAt,
    launchedAt: session.launch?.at ?? null,
    briefFile: session.briefFile ?? null,
    closedAt: session.closedAt ?? null,
  };
}

async function listTasks(
  deps: StartDeps,
  workspacePath: string,
): Promise<StartTaskSummary[]> {
  return (await deps.sessions.list(workspacePath))
    .map(summariseTask)
    .filter((t): t is StartTaskSummary => t !== null)
    .sort((a, b) =>
      Number(a.closedAt !== null) - Number(b.closedAt !== null) ||
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)
    );
}

async function listContents(workspacePath: string): Promise<StartContents> {
  let models: StartContents["modelList"][number][] = [];
  let modelCount = 0;
  let workflows: string[] = [];
  const workflowInputs: Record<string, string[]> = {};
  const stepOf = new Map<string, string>();
  try {
    const found = (await new YamlWorkflowRepository(workspacePath).findAll())
      .sort((a, b) => a.name.localeCompare(b.name));
    workflows = found.map((w) => w.name);
    for (const w of found.slice(0, CONTENTS_LIMIT)) {
      workflowInputs[w.name] = [...(w.inputs?.required ?? [])];
      for (const job of w.toData().jobs) {
        for (const step of job.steps) {
          const task = step.task as {
            modelIdOrName?: string;
            modelName?: string;
          };
          const behavior = task.modelIdOrName ?? task.modelName;
          if (behavior && !stepOf.has(behavior)) stepOf.set(behavior, w.name);
        }
      }
    }
  } catch {
    workflows = [];
  }
  try {
    // Only the workspace's own definitions are listed, so no auto-definition
    // directory (which is datastore-tier) is read.
    const found = (await new YamlDefinitionRepository(
      workspacePath,
      undefined,
      undefined,
      false,
    ).findAllGlobal())
      .sort((a, b) => a.definition.name.localeCompare(b.definition.name));
    modelCount = found.length;
    found.splice(CONTENTS_LIMIT);
    models = found.map(({ definition, type }) => {
      return {
        name: definition.name,
        type: type.toString(),
        methods: Object.keys(definition.methodData),
        ...(stepOf.has(definition.name)
          ? { stepOf: stepOf.get(definition.name) }
          : {}),
      };
    });
  } catch {
    models = [];
  }
  return {
    models: modelCount,
    workflows: workflows.length,
    modelList: models.slice(0, CONTENTS_LIMIT),
    workflowList: workflows.slice(0, CONTENTS_LIMIT),
    ...(Object.keys(workflowInputs).length > 0 ? { workflowInputs } : {}),
  };
}

async function statusOf(
  deps: StartDeps,
  workspacePath: string,
  session: StartSession | null,
  signedIn?: SignedInState,
): Promise<StartStatus> {
  const registry = await deps.registry.load();
  const trusted = registry?.isTrusted(workspacePath) ?? false;
  const listed = await listContents(workspacePath);
  // the query is a swamp command in the workspace, which can load its own
  // extension code, so it waits until the user trusts the workspace
  const rows = deps.workspaceRows && trusted && listed.models > 0
    ? await deps.workspaceRows(workspacePath)
    : [];
  const lastRuns = lastRunsByBehavior(rows);
  const contents: StartContents = lastRuns.size === 0 ? listed : {
    ...listed,
    modelList: listed.modelList.map((m) => {
      const last = lastRuns.get(m.name);
      return last ? { ...m, lastRun: last } : m;
    }),
  };
  const status = buildStartStatus(
    workspacePath,
    session,
    signedIn ?? await deps.checkSignedIn(true),
    deps.apiKeyFromEnv(),
    await deps.signals(),
    deps.os,
    contents,
    await deps.repo.enrolledTools(workspacePath),
  );
  const swampify = summariseSwampifyProgress(rows);
  const lastAgent = registry?.lastAgent();
  return {
    ...status,
    ...(await deps.isRunning(workspacePath) ? { alsoOpenElsewhere: true } : {}),
    tasks: await listTasks(deps, workspacePath),
    trusted,
    ...(lastAgent !== undefined ? { lastAgent } : {}),
    canPickFolder: await canPickFolder(deps),
    ...(await loadWorkProfile(deps)),
    ...(swampify ? { swampify } : {}),
  };
}

async function loadWorkProfile(
  deps: StartDeps,
): Promise<{ workProfile?: string }> {
  const text = await deps.workProfile?.load().catch(() => null);
  return text ? { workProfile: text } : {};
}

/** saves what the user said about their work; empty text removes it */
/**
 * What swamp is running in a workspace, for the page to name. The query is a
 * swamp command in the workspace, which can load its own extension code, so a
 * workspace not yet trusted reads as nothing running.
 */
export async function startActiveRuns(
  deps: StartDeps,
  workspacePath: string,
): Promise<readonly WorkspaceActiveRun[]> {
  if (deps.activeRuns === undefined) return [];
  const registry = await deps.registry.load();
  if (!(registry?.isTrusted(workspacePath) ?? false)) return [];
  return await deps.activeRuns(workspacePath);
}

export async function startSaveWorkProfile(
  deps: StartDeps,
  text: string,
): Promise<void> {
  await deps.workProfile?.save(normalizeWorkProfile(text));
}

/**
 * trust is recorded in the workspace registry, never taken from the workspace's
 * own files: an imported repo can carry a state.json claiming its task was
 * launched
 */
async function requireTrust(
  deps: StartDeps,
  workspacePath: string,
  confirmed: boolean,
): Promise<void> {
  if ((await deps.registry.load())?.isTrusted(workspacePath)) return;
  if (!confirmed) {
    throw new UserError(
      "Confirm you trust this folder before an agent opens in it.",
      "trust_required",
    );
  }
  await deps.registry.update((registry) => {
    registry.markTrusted(workspacePath, deps.now().toISOString());
  });
}

export type StartStatusEvent =
  | { kind: "completed"; data: StartStatus }
  | { kind: "error"; error: SwampError };

function errorEvent(error: unknown): { kind: "error"; error: SwampError } {
  if (error instanceof UserError) {
    return {
      kind: "error",
      error: { code: error.code ?? "user_error", message: error.message },
    };
  }
  throw error;
}

function taskCommand(
  deps: StartDeps,
  workspacePath: string,
  taskId: string,
  apply: (session: StartSession) => void | Promise<void>,
): AsyncIterable<StartStatusEvent> {
  return (async function* () {
    try {
      const session = await loadTask(deps, workspacePath, taskId);
      await apply(session);
      await deps.sessions.save(session);
      yield {
        kind: "completed",
        data: await statusOf(deps, workspacePath, session),
      };
    } catch (error) {
      yield errorEvent(error);
    }
  })();
}

export function startStatus(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspacePath: string | null; taskId?: string },
): AsyncIterable<StartStatusEvent> {
  const workspacePath = input.workspacePath;
  return (async function* () {
    try {
      if (workspacePath === null) {
        yield { kind: "completed" as const, data: await unboundStatus(deps) };
        return;
      }
      const session = input.taskId === undefined
        ? null
        : await loadTask(deps, workspacePath, input.taskId);
      yield {
        kind: "completed" as const,
        data: await statusOf(deps, workspacePath, session),
      };
    } catch (error) {
      yield errorEvent(error);
    }
  })();
}

export function startSaveTask(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    taskId?: string;
    text: string;
    kind?: StartTaskKind;
  },
): AsyncIterable<StartStatusEvent> {
  if (input.taskId !== undefined) {
    return taskCommand(deps, input.workspacePath, input.taskId, async (s) => {
      await requireSignedIn(deps);
      // An edit from the start page keeps the kind the task was made with.
      s.saveTask(
        StartTask.create(input.text, input.kind ?? s.task?.kind ?? "task"),
      );
    });
  }
  return (async function* () {
    try {
      await requireSignedIn(deps);
      const task = StartTask.create(input.text, input.kind);
      const session = StartSession.create(
        deps.randomUUID(),
        input.workspacePath,
        deps.now(),
      );
      session.saveTask(task);
      session.assignBriefFile(
        await deps.sessions.reserveBriefFile(
          input.workspacePath,
          session.createdAt,
          task.title(),
        ),
      );
      await deps.sessions.save(session);
      yield {
        kind: "completed",
        data: await statusOf(deps, input.workspacePath, session),
      };
    } catch (error) {
      yield errorEvent(error);
    }
  })();
}

export function startBack(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspacePath: string; taskId: string },
): AsyncIterable<StartStatusEvent> {
  return taskCommand(deps, input.workspacePath, input.taskId, (s) => s.back());
}

export function startChooseHarness(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    taskId: string;
    harness: string;
    tools?: readonly string[];
    /** handed to the user's own agent, so the harness need not be on PATH */
    ownAgent?: boolean;
  },
): AsyncIterable<StartStatusEvent> {
  return taskCommand(deps, input.workspacePath, input.taskId, async (s) => {
    await requireSignedIn(deps);
    const harness = await requireLaunchableHarness(
      deps,
      input.harness,
      input.ownAgent !== true,
    );
    const extras = (input.tools ?? []).map((id) => {
      const tool = findHarness(id);
      if (!tool) throw new UserError(`Unknown agent "${id}".`);
      return tool.id;
    });
    s.chooseHarness(harness.id, extras);
    await rememberAgent(deps, harness.id);
  });
}

async function requireLaunchableHarness(
  deps: StartDeps,
  id: string,
  onPath = true,
): Promise<HarnessDefinition> {
  const harness = findHarness(id);
  if (!harness) throw new UserError(`Unknown agent "${id}".`);
  if (!harness.launchable) {
    throw new UserError(
      `${harness.displayName} can't be started with a task yet. Pick another agent.`,
    );
  }
  if (onPath && !await resolveHarnessBinary(deps, harness.binary)) {
    throw new UserError(
      `${harness.displayName} (\`${harness.binary}\`) isn't on your PATH. Install it, or pick another agent.`,
    );
  }
  return harness;
}

async function rememberAgent(
  deps: StartDeps,
  harness: HarnessDefinition["id"],
): Promise<void> {
  // Adopt first: the first write of the registry must not skip the
  // workspaces already under the data dir.
  await loadWorkspaceRegistry(deps);
  await deps.registry.update((registry) => registry.rememberAgent(harness));
}

export interface StartSwampifyKickoffInput {
  readonly windowDays: SwampifyKickoffWindow;
  readonly exclude?: readonly string[];
  readonly harness: string;
  /** handed to the user's own agent, so the harness need not be on PATH */
  readonly ownAgent?: boolean;
  /** run beside the start page's own terminal, after consent given there */
  readonly inPage?: boolean;
}

export interface CheckedSwampifyKickoff {
  readonly task: StartTask;
  readonly harness: HarnessDefinition;
}

/** writes nothing, so a caller can refuse before creating a workspace */
export async function startCheckSwampifyKickoff(
  deps: StartDeps,
  input: StartSwampifyKickoffInput,
): Promise<CheckedSwampifyKickoff> {
  await requireSignedIn(deps);
  // Built here so an oversized text is refused before a workspace opens.
  const task = StartTask.create(
    SwampifyKickoff.create(
      {
        windowDays: input.windowDays,
        exclude: input.exclude ?? [],
        inPage: input.inPage === true,
      },
      deps.os,
    ).render(),
    "swampify",
  );
  if (
    !(SWAMPIFY_KICKOFF_HARNESSES as readonly string[]).includes(input.harness)
  ) {
    throw new UserError(
      "Start from your past sessions works with Claude Code or Codex.",
      "invalid_harness",
    );
  }
  const signals = await deps.signals();
  const hasHistory = input.harness === "claude"
    ? signals.claudeTranscripts
    : signals.codexSessions;
  if (!hasHistory) {
    throw new UserError(
      `No ${
        findHarness(input.harness)?.displayName ?? input.harness
      } history was found on this machine.`,
      "no_history",
    );
  }
  return {
    task,
    harness: await requireLaunchableHarness(
      deps,
      input.harness,
      input.ownAgent !== true,
    ),
  };
}

export function startSaveSwampifyKickoff(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: StartSwampifyKickoffInput & { readonly workspacePath: string },
): AsyncIterable<StartStatusEvent> {
  return (async function* () {
    try {
      const { task, harness } = await startCheckSwampifyKickoff(deps, input);
      const session = StartSession.create(
        deps.randomUUID(),
        input.workspacePath,
        deps.now(),
      );
      session.saveTask(task);
      session.chooseHarness(harness.id);
      session.assignBriefFile(
        await deps.sessions.reserveBriefFile(
          input.workspacePath,
          session.createdAt,
          task.title(),
        ),
      );
      // Before the save, so a failed registry write leaves no task behind.
      await rememberAgent(deps, harness.id);
      await deps.sessions.save(session);
      yield {
        kind: "completed",
        data: await statusOf(deps, input.workspacePath, session),
      };
    } catch (error) {
      yield errorEvent(error);
    }
  })();
}

export async function startListTasks(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspacePath: string },
): Promise<StartTaskSummary[]> {
  return await listTasks(deps, input.workspacePath);
}

export type StartPrepareEvent =
  | { kind: "signed_in_checked"; state: SignedInState }
  | { kind: "workspace_ready"; path: string; created: boolean }
  | { kind: "completed"; data: StartStatus }
  | { kind: "error"; error: SwampError };

function launchedEvent(
  outcome: LaunchOutcome,
  displayName: string,
): Extract<StartLaunchEvent, { kind: "launched" }> {
  if (!outcome.opened) {
    const logger = getLogger(["swamp", "start"]);
    const detail = failedLaunchDetail(outcome);
    // over SSH or to another machine, the copied command is the intended path
    if (outcome.reason === "ssh" || outcome.reason === "remote_browser") {
      logger.info`Couldn't open a terminal for ${displayName}. ${detail}`;
    } else {
      logger.warn`Couldn't open a terminal for ${displayName}. ${detail}`;
    }
  }
  return {
    kind: "launched",
    method: outcome.method,
    command: outcome.command,
    opened: outcome.opened,
    ...(outcome.tried !== undefined ? { tried: outcome.tried } : {}),
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
  };
}

/** a lookup that fails reads as none, so resume falls back to the agent's latest */
async function sessionToResume(
  deps: StartDeps,
  harness: HarnessDefinition,
  session: StartSession,
): Promise<string | undefined> {
  const launch = session.launch;
  if (launch === undefined) return undefined;
  if (isAgentSessionId(launch.sessionId)) return launch.sessionId;
  if (harness.sessionIds !== "found" || deps.agentSessions === undefined) {
    return undefined;
  }
  const since = new Date(launch.at);
  if (Number.isNaN(since.getTime())) return undefined;
  try {
    const found = await deps.agentSessions.find(
      harness.id,
      session.workspacePath,
      since,
    );
    return isAgentSessionId(found) ? found : undefined;
  } catch (error) {
    getLogger(["swamp", "start"])
      .warn`Couldn't look up the ${harness.displayName} conversation to resume: ${error}`;
    return undefined;
  }
}

/**
 * a failed save is only a warning: the agent is already running, and reporting
 * failure would invite a second agent on the same brief
 */
async function saveLaunch(
  deps: StartDeps,
  session: StartSession,
): Promise<void> {
  try {
    await deps.sessions.save(session);
  } catch (error) {
    getLogger(["swamp", "start"])
      .warn`The agent started, but its launch couldn't be recorded: ${error}`;
  }
}

async function migrateLegacyTasks(
  deps: StartDeps,
  workspacePath: string,
): Promise<void> {
  const { kept } = await deps.sessions.migrateLegacy(workspacePath);
  for (const path of kept) {
    getLogger(["swamp", "start"])
      .warn`Couldn't read an earlier task in ${workspacePath}; kept it as ${path}`;
  }
}

export interface StartWorkspaceLocationInput {
  readonly parent?: string;
  readonly relativeTo?: string;
}

/**
 * the caller holds the workspace's claim (creation lock and server record);
 * several `swamp start` processes may serve one workspace
 */
export function startOpenWorkspace(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspaceName: string } & StartWorkspaceLocationInput,
): AsyncIterable<StartPrepareEvent> {
  return openWorkspace(deps, input.workspaceName, undefined, input);
}

async function isImportedFolder(
  deps: StartDeps,
  path: string,
): Promise<boolean> {
  // Matched by real path: the launch may spell the folder differently
  // (/tmp vs /private/tmp) from how it was registered.
  const real = await realPathOrSelf(path);
  let entry: WorkspaceEntry | undefined;
  for (
    const e of (await loadWorkspaceRegistry(deps, { readOnly: true })).list()
  ) {
    if (e.path === path || await realPathOrSelf(e.path) === real) {
      entry = e;
      break;
    }
  }
  return isImportedWorkspace(deps.dataDir, entry ?? { path });
}

function asInvalidName(error: unknown): unknown {
  if (error instanceof UserError && error.code !== "registry_unreadable") {
    return new UserError(error.message, "invalid_name");
  }
  return error;
}

async function* openWorkspace(
  deps: StartDeps,
  workspaceName: string,
  checked?: SignedInState,
  location: StartWorkspaceLocationInput = {},
): AsyncIterable<StartPrepareEvent> {
  try {
    const signedIn = checked ?? await deps.checkSignedIn(true);
    if (signedIn.kind === "blocked") {
      throw new UserError(signedIn.reason, "blocked");
    }
    if (signedIn.kind !== "signed_in") {
      throw new UserError(
        "Sign in to Swamp Club before you open a workspace.",
        "not_signed_in",
      );
    }
    let name: string;
    let registered: string | undefined;
    try {
      name = parseWorkspaceName(workspaceName);
      // Only a lookup: opening the workspace registers it, after sign-in.
      registered = (await loadWorkspaceRegistry(deps, { readOnly: true }))
        .get(name)?.path;
    } catch (error) {
      throw asInvalidName(error);
    }
    const wanted = registered === undefined
      ? await newWorkspaceLocation(deps, { name, ...location })
      : null;
    let workspacePath: string;
    let created: boolean;
    if (registered !== undefined) {
      await refuseOtherFolder(deps, name, registered, location);
      workspacePath = registered;
      created = await ensureWorkspace(deps, name, workspacePath);
      // A name adopted from the data dir is only listed until now.
      await ensureRegistered(deps, name, workspacePath);
    } else if (wanted!.inDataDir) {
      workspacePath = wanted!.path;
      created = await ensureWorkspace(deps, name, workspacePath);
      await ensureRegistered(deps, name, workspacePath);
    } else {
      workspacePath = wanted!.path;
      await createNewWorkspace(deps, wanted!);
      created = true;
    }
    await migrateLegacyTasks(deps, workspacePath);
    yield { kind: "workspace_ready", path: workspacePath, created };
    const newest = (await listTasks(deps, workspacePath))[0];
    const session = newest
      ? await loadTask(deps, workspacePath, newest.id)
      : null;
    yield {
      kind: "completed",
      data: await statusOf(deps, workspacePath, session, signedIn),
    };
  } catch (error) {
    yield errorEvent(error);
  }
}

async function refuseOtherFolder(
  deps: StartDeps,
  name: string,
  registered: string,
  location: StartWorkspaceLocationInput,
): Promise<void> {
  if (!location.parent?.trim()) return;
  try {
    const wanted = await newWorkspaceLocation(deps, { name, ...location });
    if (
      await realPathOrSelf(wanted.path) === await realPathOrSelf(registered)
    ) {
      return;
    }
  } catch (error) {
    // A folder that can't be used still names a different place.
    if (!(error instanceof UserError)) throw error;
  }
  throw markErrorPaths(
    new UserError(
      `A workspace named "${name}" already exists at ${registered}. Choose another name.`,
      "name_taken",
    ),
    [registered],
  );
}

export async function* startPrepare(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspaceName?: string },
): AsyncIterable<StartPrepareEvent> {
  let signedIn: SignedInState;
  try {
    signedIn = await deps.checkSignedIn(true);
    yield { kind: "signed_in_checked", state: signedIn };
    if (input.workspaceName === undefined) {
      yield {
        kind: "completed",
        data: {
          ...buildUnboundStatus(
            signedIn,
            deps.apiKeyFromEnv(),
            await deps.signals(),
          ),
          canPickFolder: await canPickFolder(deps),
        },
      };
      return;
    }
  } catch (error) {
    yield errorEvent(error);
    return;
  }
  yield* openWorkspace(deps, input.workspaceName, signedIn);
}

async function mtimeOf(path: string): Promise<Date | null> {
  try {
    return (await Deno.stat(path)).mtime;
  } catch {
    return null;
  }
}

export async function startListWorkspaces(
  _ctx: LibSwampContext,
  deps: StartDeps,
  options: { readOnly?: boolean } = {},
): Promise<{
  workspaces: StartWorkspaceSummary[];
  suggestedName: string;
  defaultLocation: string;
}> {
  const defaultLocation = await defaultWorkspaceParent(deps);
  const registry = await loadWorkspaceRegistry(deps, options);
  // Folder names under the data dir and the default folder count as taken
  // too, so a suggestion never collides with a folder that isn't
  // registered.
  const taken = new Set(registry.list().map((e) => e.name));
  const root = workspacesRoot(deps.dataDir);
  for (const dir of new Set([root, defaultLocation])) {
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (entry.isDirectory) taken.add(entry.name);
      }
    } catch (error) {
      // The configured folder only feeds the suggestion: one that has
      // become unreadable or a file never hides the workspace list (a
      // create there reports the problem).
      if (dir !== root) continue;
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  const summaries = await Promise.all(
    registry.list().map((entry) =>
      // One workspace that can't be read (a damaged `.swamp.yaml` or
      // session file) is left out rather than hiding all the others.
      summarize(entry).catch(() => null)
    ),
  );
  async function summarize(
    entry: WorkspaceEntry,
  ): Promise<StartWorkspaceSummary | null> {
    const { name, path } = entry;
    // A registered folder that is gone or no longer a repo is left out.
    if (!await deps.repo.isRepo(path)) return null;
    const tasks = await listTasks(deps, path);
    const newest = tasks[0];
    const lastChange = tasks
      .map((t) => t.launchedAt ?? t.createdAt)
      .sort()
      .at(-1);
    const updated = lastChange ??
      (await mtimeOf(join(path, ".swamp.yaml")))?.toISOString() ?? null;
    const summary: StartWorkspaceSummary = {
      name,
      path,
      step: newest?.step ?? null,
      taskTitle: newest?.title ?? null,
      harness: newest?.harness ?? null,
      harnessDisplayName: newest?.harnessDisplayName ?? null,
      tasks,
      enrolledTools: await deps.repo.enrolledTools(path),
      createdAt: (await deps.repo.createdAt?.(path)) ?? null,
      updatedAt: updated,
      running: await deps.isRunning(path),
      imported: isImportedWorkspace(deps.dataDir, entry),
    };
    return summary;
  }
  const workspaces = summaries.filter((w): w is StartWorkspaceSummary =>
    w !== null
  );
  workspaces.sort((a, b) =>
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")
  );
  return {
    workspaces,
    suggestedName: suggestWorkspaceName(taken, deps.random),
    defaultLocation,
  };
}

export type StartLocationCheck =
  | {
    readonly ok: true;
    readonly path: string;
  }
  | {
    readonly ok: false;
    readonly field: "name" | "location";
    readonly code: string;
    readonly message: string;
    readonly path?: string;
  };

const NAME_PROBLEMS = new Set(["invalid_name", "name_taken"]);

export async function startCheckWorkspaceLocation(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { name: string; parent?: string },
): Promise<StartLocationCheck> {
  await requireSignedIn(deps, "before you create a workspace");
  let path: string | undefined;
  try {
    const location = await newWorkspaceLocation(deps, input);
    path = location.path;
    await checkNewWorkspaceFolder(
      deps,
      await loadWorkspaceRegistry(deps, { readOnly: true }),
      location,
      // Opening reuses a repo left under the data dir; the check agrees.
      { reuseRepo: location.inDataDir },
    );
    return { ok: true, path };
  } catch (error) {
    if (!(error instanceof UserError) || error.code === undefined) throw error;
    if (error.code === "registry_unreadable") throw error;
    return {
      ok: false,
      field: NAME_PROBLEMS.has(error.code) ? "name" : "location",
      code: error.code,
      message: error.message,
      ...(path !== undefined ? { path } : {}),
    };
  }
}

export const PICK_FOLDER_PROMPT = "Choose the swamp repo to import";

export const PICK_LOCATION_PROMPT = "Choose where to create the workspace";

export async function startPickFolder(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { purpose?: "import" | "location" } = {},
): Promise<{ path: string | null }> {
  const forLocation = input.purpose === "location";
  await requireSignedIn(
    deps,
    forLocation
      ? "before you create a workspace"
      : "before importing a workspace",
  );
  if (!await canPickFolder(deps)) {
    throw new UserError(
      "This machine can't show a folder chooser here. Type the folder's path instead.",
      "picker_unavailable",
    );
  }
  return {
    path: await deps.folderPicker!.pick(
      forLocation ? PICK_LOCATION_PROMPT : PICK_FOLDER_PROMPT,
    ),
  };
}

export type StartFolderCheck =
  | {
    readonly ok: true;
    readonly path: string;
    readonly registeredAs?: string;
  }
  | {
    readonly ok: false;
    readonly code: "not_found" | "not_a_repo";
    readonly message: string;
  };

export async function startCheckFolder(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { path: string },
): Promise<StartFolderCheck> {
  await requireSignedIn(deps, "before you import a workspace");
  let path: string;
  try {
    path = await importableFolder(deps, input.path);
  } catch (error) {
    if (
      error instanceof UserError &&
      (error.code === "not_found" || error.code === "not_a_repo")
    ) {
      // Short: the form shows the folder right above the message.
      return {
        ok: false,
        code: error.code,
        message: error.code === "not_found"
          ? "There's no folder at that path."
          : "This isn't a swamp folder.",
      };
    }
    throw error;
  }
  const real = await realPathOrSelf(path);
  const registry = await loadWorkspaceRegistry(deps, { readOnly: true });
  for (const entry of registry.list()) {
    if (await realPathOrSelf(entry.path) === real) {
      return { ok: true, path, registeredAs: entry.name };
    }
  }
  return { ok: true, path };
}

export async function startImportWorkspace(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { path: string; name?: string },
): Promise<{ name: string; path: string }> {
  await requireSignedIn(deps, "before you import a workspace");
  const { name, path } = await importWorkspace(deps, input);
  return { name, path };
}

async function resolveHarnessBinary(
  deps: StartDeps,
  binary: string,
): Promise<string | null> {
  return pickBinaryPath(await deps.lookup(binary), deps.os);
}

export async function startListHarnesses(
  _ctx: LibSwampContext,
  deps: StartDeps,
): Promise<StartHarnessInfo[]> {
  // Looked up concurrently; Promise.all keeps the table's order.
  return await Promise.all(HARNESSES.map(async (harness) => {
    const binaryPath = await resolveHarnessBinary(deps, harness.binary);
    return {
      id: harness.id,
      displayName: harness.displayName,
      binary: harness.binary,
      binaryPath,
      found: binaryPath !== null,
      trustMode: effectiveTrustMode(harness, deps.os),
      launchable: harness.launchable,
    };
  }));
}

/** The sign-in events the browser may see. Never the API key or email. */
export type StartSignInEvent =
  | {
    kind: "device_verification";
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
  }
  | { kind: "polling" }
  | { kind: "securing_session" }
  | { kind: "completed"; username: string }
  | { kind: "error"; message: string };

function projectSignInEvent(
  event: AuthLoginEvent,
): StartSignInEvent | null {
  switch (event.kind) {
    case "device_verification":
      return {
        kind: "device_verification",
        userCode: event.userCode,
        verificationUri: event.verificationUri,
        ...(event.verificationUriComplete
          ? { verificationUriComplete: event.verificationUriComplete }
          : {}),
      };
    case "polling":
      return { kind: "polling" };
    case "securing_session":
      return { kind: "securing_session" };
    case "completed":
      return { kind: "completed", username: event.data.username };
    case "error":
      return { kind: "error", message: event.error.message };
    default:
      return null;
  }
}

export async function* startSignIn(
  ctx: LibSwampContext,
  deps: StartDeps,
): AsyncIterable<StartSignInEvent> {
  if (deps.apiKeyFromEnv()) {
    yield {
      kind: "error",
      message:
        "You're signed in through an API key environment variable. Unset it to sign in here.",
    };
    return;
  }
  try {
    for await (const event of deps.signIn(ctx)) {
      const projected = projectSignInEvent(event);
      if (projected) yield projected;
    }
  } catch (error) {
    yield {
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export type StartLaunchEvent =
  | { kind: "checking" }
  | { kind: "enrolling"; tool: string }
  | { kind: "brief_written"; path: string }
  | { kind: "window_opening" }
  | {
    kind: "launched";
    method: LaunchMethod;
    command: string;
    opened: boolean;
    tried?: readonly TerminalAttempt[];
    reason?: NoTerminalReason;
  }
  | { kind: "completed"; data: StartStatus }
  | { kind: "error"; error: SwampError };

async function prepareHarness(
  deps: StartDeps,
  session: StartSession,
): Promise<{
  harness: NonNullable<ReturnType<typeof findHarness>>;
  binaryPath: string;
  signedIn: SignedInState;
}> {
  const signedIn = await requireSignedIn(deps, "before launching");
  const harness = session.harness ? findHarness(session.harness) : undefined;
  if (!harness) throw new UserError("Choose an agent first.");
  const binaryPath = await resolveHarnessBinary(deps, harness.binary);
  if (!binaryPath) {
    throw new UserError(
      `${harness.displayName} (\`${harness.binary}\`) is no longer on your PATH. Install it again, or start a new task with another agent.`,
    );
  }
  return { harness, binaryPath, signedIn };
}

/**
 * swamp's data and config folders, which every swamp command may write, and
 * the workspace's .agents folder, which Codex keeps read-only inside its
 * workspace but extension pull installs skills into
 */
async function sandboxWritableRoots(
  deps: StartDeps,
  harness: HarnessDefinition,
  workspacePath: string,
): Promise<string[]> {
  if (harness.takesWritableRoots !== true) return [];
  const roots: string[] = [];
  // Chosen over prompts: this lets the agent write other workspaces and the
  // runtime swamp runs unsandboxed (see design/surfaces/start.md, Security).
  for (const dir of [deps.dataDir, deps.configDir]) {
    // A folder the harness cannot find is ignored by it, so leave it out.
    if (await isDirectory(dir) && !roots.includes(dir)) roots.push(dir);
  }
  const agents = await ensureAgentsDir(workspacePath);
  if (agents !== null) roots.push(agents);
  return roots;
}

/**
 * null for a symlink or anything but a folder: a writable root follows links,
 * so a linked .agents would open its target to the agent
 */
async function ensureAgentsDir(workspacePath: string): Promise<string | null> {
  const path = join(workspacePath, ".agents");
  try {
    return (await Deno.lstat(path)).isDirectory ? path : null;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) return null;
  }
  try {
    // Not recursive, so a link created since the lstat makes this fail.
    await Deno.mkdir(path);
    return path;
  } catch {
    return null;
  }
}

/**
 * sets up the union of the workspace's tools and the session's; never removes a
 * tool
 */
async function enrol(
  deps: StartDeps,
  workspacePath: string,
  session: StartSession,
): Promise<void> {
  const enrolled = await deps.repo.enrolledTools(workspacePath);
  const wanted = session.tools.map((id) => findHarness(id)?.enrolTool ?? id);
  await deps.repo.setTools(workspacePath, [
    ...enrolled,
    ...wanted.filter((t) => !enrolled.includes(t)),
  ]);
}

/**
 * a file at the brief path that swamp did not write is someone's own and is
 * never overwritten
 */
async function assertBriefIsOurs(
  deps: StartDeps,
  workspacePath: string,
  briefFile: string,
): Promise<void> {
  const text = await (deps.readBrief ?? readBriefFile)(
    workspacePath,
    briefFile,
  );
  if (text !== null && !isSwampBrief(text)) {
    const path = briefPath(workspacePath, briefFile);
    throw markErrorPaths(
      new UserError(
        `This workspace already has a file at ${briefFile} (${path}), which Swamp didn't write and won't overwrite. Rename it, then launch again.`,
        "task_file_exists",
      ),
      [path],
    );
  }
}

async function readBriefFile(
  workspacePath: string,
  briefFile: string,
): Promise<string | null> {
  try {
    return await Deno.readTextFile(briefPath(workspacePath, briefFile));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/**
 * Where the browser that asked for a launch reached this server, so a
 * swampify brief can link to the Swampify page.
 */
export interface StartPageAddress {
  readonly origin: string;
  readonly workspaceName: string;
}

/**
 * Writes the task's brief and enrols its agent: the part a launch and a
 * hand-off share. Only a launch confirms trust, since only it opens an agent.
 */
async function* prepareBrief(
  deps: StartDeps,
  input: { workspacePath: string; page?: StartPageAddress },
  session: StartSession,
  harness: HarnessDefinition,
  confirmTrust: boolean,
): AsyncGenerator<StartLaunchEvent, string> {
  // A task migrated without a brief gets its path now.
  if (session.briefFile === undefined) {
    session.assignBriefFile(
      await deps.sessions.reserveBriefFile(
        input.workspacePath,
        session.createdAt,
        session.task!.title(),
      ),
    );
  }
  const briefFile = session.briefFile!;
  // Checked before anything is set up, so a refused launch changes nothing.
  await assertBriefIsOurs(deps, input.workspacePath, briefFile);
  if (confirmTrust) await requireTrust(deps, input.workspacePath, true);

  yield { kind: "enrolling", tool: session.tools.join(", ") };
  await enrol(deps, input.workspacePath, session);

  await deps.writeBrief(
    input.workspacePath,
    briefFile,
    renderBrief({
      task: session.task!,
      workspacePath: input.workspacePath,
      harnessDisplayName: harness.displayName,
      imported: await isImportedFolder(deps, input.workspacePath),
      swampifyPageUrl: input.page
        ? swampifyPageUrl(input.page.origin, input.page.workspaceName)
        : null,
      ...(deps.guidedFlow
        ? {
          guided: true,
          ...(await loadWorkProfile(deps).then((p) =>
            p.workProfile ? { aboutWork: p.workProfile } : {}
          )),
        }
        : {}),
    }),
  );
  yield {
    kind: "brief_written",
    path: briefPath(input.workspacePath, briefFile),
  };
  return briefFile;
}

/** every step is idempotent, so launching again runs the same path */
export async function* startLaunch(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    taskId: string;
    page?: StartPageAddress;
    /** saved by this server's in-page kick-off, never read from the task */
    inPage?: boolean;
  },
): AsyncIterable<StartLaunchEvent> {
  try {
    yield { kind: "checking" };
    const session = await loadTask(deps, input.workspacePath, input.taskId);
    session.assertCanLaunch();
    const { harness, binaryPath, signedIn } = await prepareHarness(
      deps,
      session,
    );
    const briefFile = yield* prepareBrief(deps, input, session, harness, true);

    yield { kind: "window_opening" };
    // A fresh id each attempt: an earlier window may already hold the last.
    const assigned = harness.sessionIds === "assigned"
      ? deps.randomUUID()
      : undefined;
    const sessionId = isAgentSessionId(assigned) ? assigned : undefined;
    // Taken before the window opens: the agent may start its session while
    // the launcher waits out its grace window, and resume looks from here.
    const launchedAt = deps.now();
    const outcome = await deps.terminalLauncher.open(
      planHarnessLaunch(
        harness,
        binaryPath,
        input.workspacePath,
        deps.os,
        "task",
        briefFile,
        session.task!.kind,
        sessionId,
        await sandboxWritableRoots(deps, harness, input.workspacePath),
        input.inPage === true && deps.terminalLauncher.inPage === true,
      ),
      input.workspacePath,
    );
    session.confirmTrustAndRecordLaunch(
      { ...outcome, ...(sessionId !== undefined ? { sessionId } : {}) },
      launchedAt,
    );
    await saveLaunch(deps, session);
    yield launchedEvent(outcome, harness.displayName);
    yield {
      kind: "completed",
      data: await statusOf(deps, input.workspacePath, session, signedIn),
    };
  } catch (error) {
    yield errorEvent(error);
  }
}

/**
 * Writes the brief for the user's own agent and opens nothing. No launch or
 * trust is recorded, and the agent need not be on PATH; the status carries
 * the prompt to paste.
 */
export async function* startHandOff(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspacePath: string; taskId: string; page?: StartPageAddress },
): AsyncIterable<StartLaunchEvent> {
  try {
    yield { kind: "checking" };
    const session = await loadTask(deps, input.workspacePath, input.taskId);
    session.assertCanLaunch();
    const signedIn = await requireSignedIn(deps, "before handing off a task");
    const harness = session.harness ? findHarness(session.harness) : undefined;
    if (!harness) throw new UserError("Choose an agent first.");
    const hadBrief = session.briefFile !== undefined;
    yield* prepareBrief(deps, input, session, harness, false);
    if (!hadBrief) await deps.sessions.save(session);
    yield {
      kind: "completed",
      data: await statusOf(deps, input.workspacePath, session, signedIn),
    };
  } catch (error) {
    yield errorEvent(error);
  }
}

/** saves a finished task with its agent chosen; yields only an error */
async function* saveTaskWithAgent(
  ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    text: string;
    kind: StartTaskKind;
    harness: string;
  },
  ownAgent: boolean,
  saved: (taskId: string) => void,
): AsyncGenerator<StartLaunchEvent & { kind: "error" }, boolean> {
  let taskId: string | undefined;
  const steps = [
    () =>
      startSaveTask(ctx, deps, {
        workspacePath: input.workspacePath,
        text: input.text,
        kind: input.kind,
      }),
    () =>
      startChooseHarness(ctx, deps, {
        workspacePath: input.workspacePath,
        taskId: taskId!,
        harness: input.harness,
        ownAgent,
      }),
  ];
  for (const step of steps) {
    for await (const event of step()) {
      if (event.kind === "error") {
        yield event;
        return false;
      }
      taskId = event.data.taskId;
    }
  }
  saved(taskId!);
  return true;
}

/**
 * Saves a task, picks its agent and launches it in one go, for a page that
 * hands over a finished task (the Swampify page) rather than walking start's
 * screens. Clicking launch there confirms trust, as start's Launch does.
 */
export async function* startLaunchTask(
  ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    text: string;
    kind: StartTaskKind;
    harness: string;
    page?: StartPageAddress;
  },
): AsyncIterable<StartLaunchEvent> {
  try {
    yield { kind: "checking" };
    await requireSignedIn(deps, "before launching");
    // Checked before the task is saved, so a missing agent leaves no task.
    const harness = findHarness(input.harness);
    if (!harness?.launchable) {
      throw new UserError(
        `${
          harness?.displayName ?? input.harness
        } can't be started with a task.`,
      );
    }
    if (!await resolveHarnessBinary(deps, harness.binary)) {
      throw new UserError(
        `${harness.displayName} (\`${harness.binary}\`) isn't on your PATH. Install it, or copy the brief to another agent.`,
      );
    }
  } catch (error) {
    yield errorEvent(error);
    return;
  }
  let taskId = "";
  if (
    !(yield* saveTaskWithAgent(ctx, deps, input, false, (id) => taskId = id))
  ) return;
  yield* startLaunch(ctx, deps, {
    workspacePath: input.workspacePath,
    taskId,
    ...(input.page ? { page: input.page } : {}),
  });
}

/**
 * Saves a task, picks its agent and writes its brief for the user's own
 * agent, for the Swampify page's Use my own agent. Opens nothing.
 */
export async function* startHandOffTask(
  ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    text: string;
    kind: StartTaskKind;
    harness: string;
    page?: StartPageAddress;
  },
): AsyncIterable<StartLaunchEvent> {
  try {
    yield { kind: "checking" };
    await requireSignedIn(deps, "before handing off a task");
    await requireLaunchableHarness(deps, input.harness, false);
  } catch (error) {
    yield errorEvent(error);
    return;
  }
  let taskId = "";
  if (
    !(yield* saveTaskWithAgent(ctx, deps, input, true, (id) => taskId = id))
  ) return;
  yield* startHandOff(ctx, deps, {
    workspacePath: input.workspacePath,
    taskId,
    ...(input.page ? { page: input.page } : {}),
  });
}

export async function* startResume(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspacePath: string; taskId: string; trustConfirmed?: boolean },
): AsyncIterable<StartLaunchEvent> {
  try {
    yield { kind: "checking" };
    const session = await loadTask(deps, input.workspacePath, input.taskId);
    if (session.step !== "launched") {
      throw new UserError("This task hasn't been launched yet.");
    }
    if (session.closed) {
      throw new UserError(
        "This task is closed. Reopen it first.",
        "task_closed",
      );
    }
    const { harness, binaryPath, signedIn } = await prepareHarness(
      deps,
      session,
    );
    await requireTrust(
      deps,
      input.workspacePath,
      input.trustConfirmed === true,
    );

    yield { kind: "enrolling", tool: session.tools.join(", ") };
    await enrol(deps, input.workspacePath, session);

    const sessionId = await sessionToResume(deps, harness, session);
    yield { kind: "window_opening" };
    const launchedAt = deps.now();
    const outcome = await deps.terminalLauncher.open(
      planHarnessLaunch(
        harness,
        binaryPath,
        input.workspacePath,
        deps.os,
        "resume",
        undefined,
        undefined,
        sessionId,
        await sandboxWritableRoots(deps, harness, input.workspacePath),
      ),
      input.workspacePath,
    );
    // A lookup that found nothing searches from the task's launch again next
    // time; moving `at` to now would hide the session that launch started.
    const keepAt = sessionId === undefined && harness.sessionIds === "found"
      ? session.launch?.at
      : undefined;
    session.confirmTrustAndRecordLaunch(
      {
        ...outcome,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(keepAt !== undefined ? { at: keepAt } : {}),
      },
      launchedAt,
    );
    await saveLaunch(deps, session);
    yield launchedEvent(outcome, harness.displayName);
    yield {
      kind: "completed",
      data: await statusOf(deps, input.workspacePath, session, signedIn),
    };
  } catch (error) {
    yield errorEvent(error);
  }
}

async function openTask(
  deps: StartDeps,
  workspacePath: string,
  taskId: string | undefined,
): Promise<StartSession | null> {
  return taskId === undefined
    ? null
    : await deps.sessions.load(workspacePath, taskId);
}

export function startAddTools(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspacePath: string; taskId?: string; tools: readonly string[] },
): AsyncIterable<StartStatusEvent> {
  return (async function* () {
    try {
      await requireSignedIn(deps);
      const wanted = input.tools.map((id) => {
        const tool = findHarness(id);
        if (!tool) throw new UserError(`Unknown agent "${id}".`);
        return tool.enrolTool;
      });
      const enrolled = await deps.repo.enrolledTools(input.workspacePath);
      const added = wanted.filter((t) => !enrolled.includes(t));
      if (added.length > 0) {
        await deps.repo.setTools(input.workspacePath, [
          ...enrolled,
          ...new Set(added),
        ]);
      }
      yield {
        kind: "completed",
        data: await statusOf(
          deps,
          input.workspacePath,
          await openTask(deps, input.workspacePath, input.taskId),
        ),
      };
    } catch (error) {
      yield errorEvent(error);
    }
  })();
}

export async function* startOpenAgent(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: {
    workspacePath: string;
    taskId?: string;
    harness: string;
    trustConfirmed?: boolean;
  },
): AsyncIterable<StartLaunchEvent> {
  try {
    yield { kind: "checking" };
    const signedIn = await requireSignedIn(deps, "before opening an agent");
    const harness = findHarness(input.harness);
    if (!harness) throw new UserError(`Unknown agent "${input.harness}".`);
    if (!harness.launchable) {
      throw new UserError(
        `${harness.displayName} can't be started from Swamp yet.`,
      );
    }
    const binaryPath = await resolveHarnessBinary(deps, harness.binary);
    if (!binaryPath) {
      throw new UserError(
        `${harness.displayName} (\`${harness.binary}\`) isn't on your PATH.`,
      );
    }
    await requireTrust(
      deps,
      input.workspacePath,
      input.trustConfirmed === true,
    );

    yield { kind: "enrolling", tool: harness.enrolTool };
    const enrolled = await deps.repo.enrolledTools(input.workspacePath);
    if (!enrolled.includes(harness.enrolTool)) {
      await deps.repo.setTools(input.workspacePath, [
        ...enrolled,
        harness.enrolTool,
      ]);
    }

    const usedHere = (await deps.sessions.list(input.workspacePath)).some((
      s,
    ) => s.harness === harness.id && s.launch !== undefined);

    yield { kind: "window_opening" };
    const outcome = await deps.terminalLauncher.open(
      planHarnessLaunch(
        harness,
        binaryPath,
        input.workspacePath,
        deps.os,
        usedHere && canResume(harness) ? "resume" : "open",
        undefined,
        undefined,
        undefined,
        await sandboxWritableRoots(deps, harness, input.workspacePath),
      ),
      input.workspacePath,
    );
    yield launchedEvent(outcome, harness.displayName);
    yield {
      kind: "completed",
      data: await statusOf(
        deps,
        input.workspacePath,
        await openTask(deps, input.workspacePath, input.taskId),
        signedIn,
      ),
    };
  } catch (error) {
    yield errorEvent(error);
  }
}

export interface StartTaskClosure {
  readonly taskId: string;
  readonly workspace: string;
  readonly workspacePath: string;
  readonly title: string;
  readonly closedAt: string | null;
}

export type StartTaskClosureEvent =
  | { kind: "completed"; data: StartTaskClosure }
  | { kind: "error"; error: SwampError };

export interface StartTaskClosureInput {
  readonly taskId: string;
  /** the start server's open workspace; the CLI leaves it out */
  readonly workspacePath?: string;
  readonly workspaceName?: string;
}

export function startCloseTask(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: StartTaskClosureInput,
): AsyncIterable<StartTaskClosureEvent> {
  return setTaskClosed(deps, input, (s) => s.close(deps.now()));
}

export function startReopenTask(
  _ctx: LibSwampContext,
  deps: StartDeps,
  input: StartTaskClosureInput,
): AsyncIterable<StartTaskClosureEvent> {
  return setTaskClosed(deps, input, (s) => s.reopen());
}

function setTaskClosed(
  deps: StartDeps,
  input: StartTaskClosureInput,
  apply: (session: StartSession) => void,
): AsyncIterable<StartTaskClosureEvent> {
  return (async function* () {
    try {
      if (!START_TASK_ID_PATTERN.test(input.taskId)) {
        throw new UserError(
          `${JSON.stringify(input.taskId)} isn't a task id. ` +
            "`swamp start status` lists each task's id.",
          "invalid_task_id",
        );
      }
      const { name, path } = await findTaskWorkspace(deps, input);
      // A task from before per-task records is listed but not loadable
      // until its workspace is converted, as opening it would do.
      await migrateLegacyTasks(deps, path);
      const session = await loadTask(deps, path, input.taskId);
      apply(session);
      await deps.sessions.save(session);
      yield {
        kind: "completed",
        data: {
          taskId: session.id,
          workspace: name,
          workspacePath: path,
          title: session.task?.title() ?? "",
          closedAt: session.closedAt ?? null,
        },
      };
    } catch (error) {
      yield errorEvent(error);
    }
  })();
}

async function findTaskWorkspace(
  deps: StartDeps,
  input: StartTaskClosureInput,
): Promise<{ name: string; path: string }> {
  const entries = (await loadWorkspaceRegistry(deps, { readOnly: true }))
    .list();
  if (input.workspacePath !== undefined) {
    const path = input.workspacePath;
    return {
      name: entries.find((e) => e.path === path)?.name ?? basename(path),
      path,
    };
  }
  const wanted = input.workspaceName === undefined
    ? undefined
    : parseWorkspaceName(input.workspaceName);
  const candidates = wanted === undefined
    ? entries
    : entries.filter((e) => e.name === wanted);
  if (wanted !== undefined && candidates.length === 0) {
    throw new UserError(
      `No workspace named "${wanted}". \`swamp start status\` lists them.`,
      "workspace_missing",
    );
  }
  const holders = (await Promise.all(
    candidates.map(async (entry) => {
      try {
        // A registered folder that is gone, not a repo or unreadable is
        // skipped, as the workspace list does.
        if (!await deps.repo.isRepo(entry.path)) return null;
        const tasks = await deps.sessions.list(entry.path);
        return tasks.some((t) => t.id === input.taskId) ? entry : null;
      } catch {
        return null;
      }
    }),
  )).filter((e): e is NonNullable<typeof e> => e !== null);
  if (holders.length === 0) {
    throw new UserError(
      `No task ${input.taskId} in ${
        wanted === undefined ? "your workspaces" : wanted
      }. \`swamp start status\` lists each task's id.`,
      "task_missing",
    );
  }
  if (holders.length > 1) {
    throw new UserError(
      `Task ${input.taskId} is in more than one workspace (${
        holders.map((h) => h.name).join(", ")
      }). Pick one with --workspace.`,
      "task_ambiguous",
    );
  }
  return { name: holders[0].name, path: holders[0].path };
}

export interface StartInspection {
  readonly signedIn: "signed_in" | "not_signed_in" | "blocked" | "unknown";
  readonly username?: string;
  readonly blockedReason?: string;
  readonly workspaces: StartWorkspaceSummary[];
  readonly agents: StartHarnessInfo[];
}

export async function startInspect(
  ctx: LibSwampContext,
  deps: StartDeps,
  input: { workspaceName?: string },
): Promise<StartInspection> {
  let signedIn: StartInspection["signedIn"];
  let account: { username?: string; blockedReason?: string } = {};
  try {
    const state = await deps.checkSignedIn(false);
    signedIn = state.kind;
    if (state.kind === "signed_in" && state.username) {
      account = { username: state.username };
    } else if (state.kind === "blocked") {
      account = { blockedReason: state.reason };
    }
  } catch {
    signedIn = "unknown";
  }
  const { workspaces } = await startListWorkspaces(ctx, deps, {
    readOnly: true,
  });
  const wanted = input.workspaceName === undefined
    ? workspaces
    : workspaces.filter((w) =>
      w.name === parseWorkspaceName(input.workspaceName!)
    );
  return {
    signedIn,
    ...account,
    workspaces: wanted,
    agents: await startListHarnesses(ctx, deps),
  };
}

function memoizedAvailability(picker: FolderPicker): FolderPicker {
  let available: Promise<boolean> | undefined;
  return {
    available: () => available ??= picker.available(),
    pick: (prompt) => picker.pick(prompt),
  };
}

const NO_SIGNALS: StartSignals = {
  kubeconfig: false,
  awsConfig: false,
  gcloudAdc: false,
  claudeTranscripts: false,
  codexSessions: false,
};

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/**
 * Whether Claude Code transcripts and Codex sessions are on this machine, at
 * the roots `@swamp/agent-sessions` reads; nothing inside is read.
 */
export async function transcriptSignals(
  home: string,
  env: (name: string) => string | undefined,
): Promise<Pick<StartSignals, "claudeTranscripts" | "codexSessions">> {
  // An empty override means unset, as the extension reads it.
  const claudeConfig = env("CLAUDE_CONFIG_DIR") || undefined;
  const claudeRoot = claudeConfig !== undefined
    ? join(claudeConfig, "projects")
    : home !== ""
    ? join(home, ".claude", "projects")
    : undefined;
  const codexRoot = codexSessionsRoot(home, env);
  return {
    claudeTranscripts: claudeRoot !== undefined &&
      await isDirectory(claudeRoot),
    codexSessions: codexRoot !== undefined && await isDirectory(codexRoot),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

export function createStartDeps(options: {
  version: string;
  checkSignedIn: (live: boolean) => Promise<SignedInState>;
  serverUrl: string;
  identity?: ClientIdentity;
  lookup?: (name: string) => Promise<string[]>;
  homeDir?: string;
  isRunning: (workspacePath: string) => Promise<boolean>;
  /** the page is served to other machines, so nothing opens on this screen */
  remoteBrowser?: boolean;
  /** replaces the system terminal, e.g. with one embedded in the page */
  terminalLauncher?: TerminalLauncher;
  guidedFlow?: boolean;
  prepareExtension?: (
    workspacePath: string,
    extension: string,
  ) => Promise<boolean>;
  workspaceRows?: (
    workspacePath: string,
  ) => Promise<readonly SwampifyProgressRow[]>;
  activeRuns?: (
    workspacePath: string,
  ) => Promise<readonly WorkspaceActiveRun[]>;
}): StartDeps {
  const service = new RepoService(options.version);
  const markers = new RepoMarkerRepository();
  const home = options.homeDir ?? Deno.env.get("HOME") ??
    Deno.env.get("USERPROFILE") ?? "";
  const loginDeps: AuthLoginDeps = {
    ...createAuthLoginDeps(options.identity),
    // The page opens the verification URL itself.
    openBrowser: () => Promise.resolve(true),
  };
  return {
    dataDir: getSwampDataDir(),
    configDir: getSwampConfigDir(),
    os: Deno.build.os,
    checkSignedIn: options.checkSignedIn,
    apiKeyFromEnv: () => apiKeySourceName() !== undefined,
    repo: {
      isRepo: (path) => exists(join(path, ".swamp.yaml")),
      init: async (path) => {
        await service.init(RepoPath.create(path), { tools: [] });
      },
      enrolledTools: async (path) =>
        (await markers.read(RepoPath.create(path)))?.tools ?? [],
      createdAt: async (path) =>
        (await markers.read(RepoPath.create(path)))?.initializedAt ?? null,
      setTools: async (path, tools) => {
        await service.upgrade(RepoPath.create(path), {
          tools,
          lockfilePath: null,
        });
      },
    },
    sessions: new StartSessionFileRepository(),
    workProfile: {
      load: async () => {
        try {
          return normalizeWorkProfile(
            await Deno.readTextFile(
              join(getSwampConfigDir(), WORK_PROFILE_FILE),
            ),
          ) || null;
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) return null;
          throw error;
        }
      },
      save: async (text) => {
        const path = join(getSwampConfigDir(), WORK_PROFILE_FILE);
        if (text === "") {
          await Deno.remove(path).catch(() => {});
          return;
        }
        await ensureDir(getSwampConfigDir());
        await atomicWriteTextFile(path, text + "\n", { mode: 0o600 });
      },
    },
    lookup: options.lookup ?? lookupExecutable,
    ...(options.workspaceRows ? { workspaceRows: options.workspaceRows } : {}),
    ...(options.activeRuns ? { activeRuns: options.activeRuns } : {}),
    ...(options.guidedFlow ? { guidedFlow: true } : {}),
    ...(options.prepareExtension
      ? { prepareExtension: options.prepareExtension }
      : {}),
    terminalLauncher: options.terminalLauncher ??
      createSystemTerminalLauncher({
        remoteBrowser: options.remoteBrowser,
      }),
    folderPicker: memoizedAvailability(
      createSystemFolderPicker({ remoteBrowser: options.remoteBrowser }),
    ),
    // Written to a temporary file and renamed into place, so a symlink
    // planted at the brief's path is replaced, never followed; a symlinked
    // `tasks/` folder is refused.
    writeBrief: async (workspacePath, briefFile, content) => {
      await refuseSymlinks(startWritePaths(workspacePath));
      await ensureDir(join(workspacePath, "tasks"));
      await atomicWriteTextFile(
        briefPath(workspacePath, briefFile),
        content,
        { mode: 0o600 },
      );
    },
    // With no home folder there is nothing to look for; a relative path
    // would read the current directory instead.
    signals: async () => ({
      ...(home === "" ? NO_SIGNALS : {
        kubeconfig: await exists(join(home, ".kube", "config")),
        awsConfig: await exists(join(home, ".aws", "config")) ||
          await exists(join(home, ".aws", "credentials")),
        gcloudAdc: await exists(
          join(
            home,
            ".config",
            "gcloud",
            "application_default_credentials.json",
          ),
        ),
      }),
      ...await transcriptSignals(home, (name) => Deno.env.get(name)),
    }),
    agentSessions: new CodexSessionFinder({
      sessionsRoot: codexSessionsRoot(home, (name) => Deno.env.get(name)),
      now: () => new Date(),
    }),
    signIn: (ctx) =>
      authLogin(ctx, loginDeps, {
        serverUrl: options.serverUrl,
        useBrowserFlow: true,
      }),
    now: () => new Date(),
    randomUUID: () => crypto.randomUUID(),
    random: () => Math.random(),
    isRunning: options.isRunning,
    registry: new WorkspaceRegistryFileRepository(),
    configuredParent: async () =>
      (await new WorkspacePreferencesFileRepository().read()).dir,
    ...(home ? { homeDir: home } : {}),
  };
}
