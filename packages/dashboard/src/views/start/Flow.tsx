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

import { shellWord } from "./shell_word.ts";
import { type ComponentType, useEffect, useRef, useState } from "react";
import {
  ErrorBox,
  errorMessage,
  type ScreenProps,
  useAction,
  useLaunch,
} from "./parts.tsx";
import { sortWorkspaces, taskCreatedLabel } from "./helpers.ts";
import {
  BehaviorSearchPanel,
  CopyCommand,
  rerunCommand,
} from "./BehaviorSearch.tsx";
import type { SearchReply, SearchResult } from "./behavior_search.ts";
import { matchProblem } from "./problem_match.ts";
import type {
  HarnessList,
  StartHarness,
  StartStatus,
  WorkspaceList,
  WorkspaceSummary,
} from "./types.ts";

type Chips = ComponentType<
  ScreenProps & { disabled?: boolean; confirmSwitch?: boolean }
>;

/** problems a new user can start from, each answerable with a read-only run */
const STARTER_PROBLEMS = [
  "I never know what's using my disk space",
  "I don't know which TLS certificates expire soon",
  "I can't tell if my website has broken links",
  "I can't see which pods are failing in staging",
  "I don't know which AWS resources have no cost-center tag",
] as const;

const SUGGEST_TASK =
  "Suggest three problems from my work that swamp could solve, based on what I said about my work. Start each one read-only.";

function useWorkspaces(client: ScreenProps["client"]) {
  const [list, setList] = useState<WorkspaceList | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    client.request<WorkspaceList>("start.workspaces.list")
      .then((reply) => {
        if (!active) return;
        setList({
          workspaces: Array.isArray(reply?.workspaces)
            ? sortWorkspaces(reply.workspaces)
            : [],
          suggestedName: reply?.suggestedName ?? "",
          defaultLocation: reply?.defaultLocation ?? "",
        });
      })
      .catch((err) => {
        if (active) setError(errorMessage(err, "Couldn't list workspaces."));
      });
    return () => {
      active = false;
    };
  }, [client]);
  return { list, error };
}

function useAgents(client: ScreenProps["client"]) {
  const [agents, setAgents] = useState<StartHarness[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    client.request<HarnessList>("start.harness.list")
      .then((reply) => {
        if (!active) return;
        const all = Array.isArray(reply?.harnesses) ? reply.harnesses : [];
        setAgents(all.filter((h) => h.found && h.launchable !== false));
      })
      .catch((err) => {
        if (active) setError(errorMessage(err, "Couldn't look for agents."));
      });
    return () => {
      active = false;
    };
  }, [client]);
  return { agents, error };
}

const RECENT_COUNT = 5;

// the behavior a search or match asked to see, shown once on the next home
let highlightNext: string | null = null;

/** opens a workspace on its home, where what is built there is listed */
async function openOnHome(
  client: ScreenProps["client"],
  workspace: string,
  behavior?: string,
): Promise<StartStatus> {
  highlightNext = behavior ?? null;
  await client.request<StartStatus>("start.workspace.choose", {
    name: workspace,
  });
  return await client.request<StartStatus>("start.tasks.show");
}

/** behaviors in every workspace, behind a toggle so nothing is read until asked */
function CrossSearch(
  { client, workspaces, disabled, onOpen }: {
    client: ScreenProps["client"];
    workspaces: readonly string[];
    disabled: boolean;
    onOpen: (workspace: string, behavior?: string) => void;
  },
) {
  const [open, setOpen] = useState(false);
  if (workspaces.length === 0) return null;
  return (
    <div className="flow-cross-search">
      <button
        type="button"
        className="start-link"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open
          ? "Hide behavior search"
          : `Search behaviors in all ${workspaces.length} workspaces`}
      </button>
      {open && (
        <BehaviorSearchPanel
          client={client}
          workspaces={workspaces}
          disabled={disabled}
          onOpen={onOpen}
          plain
        />
      )}
    </div>
  );
}

/** every behavior in every workspace, read once for the problem screen */
function useAllBehaviors(client: ScreenProps["client"], enabled: boolean) {
  const [results, setResults] = useState<readonly SearchResult[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    client.request<SearchReply>("start.behaviors.search", { query: "" })
      .then((reply) => {
        if (active && Array.isArray(reply?.results)) setResults(reply.results);
      })
      // only a hint: without it the screen works as before
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, enabled]);
  return results;
}

/** behaviors that may already solve the problem being described */
export function AlreadyHave(
  { text, results, here, disabled, onOpen }: {
    text: string;
    results: readonly SearchResult[];
    /** the workspace open now, whose behaviors need no opening */
    here: string | null;
    disabled: boolean;
    onOpen: (workspace: string, behavior?: string) => void;
  },
) {
  const matches = matchProblem(text, results);
  if (matches.length === 0) return null;
  return (
    <div className="flow-already" role="status">
      <b>You may already have this</b>
      <ul>
        {matches.map(({ result }) => {
          const command = rerunCommand(result);
          return (
            <li key={`${result.workspace.name}/${result.id}`}>
              <span className="flow-already-name">
                <code>{result.name}</code> {result.workspace.name === here
                  ? "in this workspace"
                  : `in ${result.workspace.name}`}
              </span>
              {result.description && (
                <span className="flow-already-desc">
                  {result.description}
                </span>
              )}
              {command && <CopyCommand command={command} />}
              {result.workspace.name !== here && (
                <button
                  type="button"
                  className="start-link"
                  disabled={disabled}
                  onClick={() => onOpen(result.workspace.name, result.name)}
                >
                  See it in its workspace
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ago(iso: string | null | undefined, now: Date): string {
  if (!iso) return "";
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(iso).toLocaleDateString();
}

/** the end of a long path, which is the part that tells folders apart */
function shortPath(path: string): string {
  const home = path.match(/^\/(Users|home)\/[^/]+/);
  const shown = home ? "~" + path.slice(home[0].length) : path;
  return shown.length > 48 ? "…" + shown.slice(-47) : shown;
}

/** Where should your automations live? Pick, create or bring a repo. */
export function FlowWorkspaceScreen(
  props: ScreenProps & { Chips: Chips },
) {
  const { status, client, onStatus, Chips } = props;
  const { list, error: listError } = useWorkspaces(client);
  const { busy, error, run } = useAction(onStatus);
  const [how, setHow] = useState<"create" | "import" | null>(null);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [picking, setPicking] = useState(false);
  const [filter, setFilter] = useState("");
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (list && !name) setName(list.suggestedName || "my-swamp");
  }, [list, name]);

  if (list === null && !listError) {
    return (
      <div className="login-card start-card flow-card">
        <p className="start-lead">Loading your workspaces…</p>
      </div>
    );
  }
  // Nothing registered yet: a new user goes straight to their task, and the
  // workspace is made when they launch.
  if (list !== null && list.workspaces.length === 0 && how === null) {
    return (
      <FlowTaskScreen
        {...props}
        newWorkspace={{
          name: name || list.suggestedName || "my-swamp",
          setName,
          useExisting: () => setHow("import"),
        }}
      />
    );
  }

  const workspaces = [...(list?.workspaces ?? [])].sort((a, b) =>
    (b.updatedAt ?? b.createdAt ?? "").localeCompare(
      a.updatedAt ?? a.createdAt ?? "",
    )
  );
  const query = filter.trim().toLowerCase();
  const matching = query
    ? workspaces.filter((ws) =>
      ws.name.toLowerCase().includes(query) ||
      ws.path.toLowerCase().includes(query) ||
      (ws.taskTitle ?? "").toLowerCase().includes(query)
    )
    : workspaces;
  const shown = query || showAll ? matching : matching.slice(0, RECENT_COUNT);
  const now = new Date();
  const none = list !== null && workspaces.length === 0;
  const formOpen = how ?? (none ? "create" : null);

  // home when the workspace has a task or something built, else its problem
  const open = (ws: WorkspaceSummary) =>
    void run(() => openOnHome(client, ws.name));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (formOpen === "create" && name.trim()) {
      void run(() =>
        client.request<StartStatus>("start.workspace.choose", {
          name: name.trim(),
        })
      );
    } else if (formOpen === "import" && path.trim()) {
      void run(() =>
        client.request<StartStatus>("start.workspace.import", {
          path: path.trim(),
        })
      );
    }
  };
  const browse = async () => {
    setPicking(true);
    try {
      const reply = await client.request<{ path: string | null }>(
        "start.folder.pick",
        { purpose: "import" },
      );
      if (reply?.path) setPath(reply.path);
    } catch {
      // the field still takes a typed path
    } finally {
      setPicking(false);
    }
  };

  return (
    <div className="login-card start-card flow-card">
      <Chips
        status={status}
        client={client}
        onStatus={onStatus}
        disabled={busy}
      />
      <h2 tabIndex={-1}>
        {none ? "Where should your automations live?" : "Pick a workspace"}
      </h2>
      {none && (
        <p className="start-lead">
          A workspace is a swamp repo: your behaviors, workflows and the results
          of every run.
        </p>
      )}
      <ErrorBox message={error ?? listError} />
      {none && (
        <p className="start-hint">
          <button
            type="button"
            className="start-link"
            onClick={() => setHow(null)}
          >
            ← Start fresh instead
          </button>
        </p>
      )}

      <div className="flow-actions-grid">
        <button
          type="button"
          className="flow-action"
          aria-pressed={formOpen === "create"}
          onClick={() => setHow(formOpen === "create" ? null : "create")}
        >
          <b>+ New workspace</b>
          <span>
            Swamp makes a fresh folder for it
          </span>
        </button>
        <button
          type="button"
          className="flow-action"
          aria-pressed={formOpen === "import"}
          onClick={() => setHow(formOpen === "import" ? null : "import")}
        >
          <b>Use an existing repo</b>
          <span>A swamp repo you already have, where it is</span>
        </button>
      </div>

      {formOpen && (
        <form className="flow-inline-form" onSubmit={submit}>
          {formOpen === "create"
            ? (
              <>
                <span className="flow-inline-label">Name</span>
                <input
                  className="start-input"
                  aria-label="Workspace name"
                  value={name}
                  autoFocus
                  maxLength={64}
                  onChange={(e) => setName(e.target.value)}
                />
              </>
            )
            : (
              <>
                <span className="flow-inline-label">Folder</span>
                <input
                  className="start-input"
                  aria-label="Folder"
                  value={path}
                  autoFocus
                  placeholder="~/code/infra"
                  onChange={(e) => setPath(e.target.value)}
                />
                {status.canPickFolder && (
                  <button
                    type="button"
                    className="start-secondary"
                    disabled={picking}
                    onClick={() => void browse()}
                  >
                    {picking ? "Choosing…" : "Browse…"}
                  </button>
                )}
              </>
            )}
          <button
            type="submit"
            className="start-primary"
            disabled={busy ||
              (formOpen === "create" ? !name.trim() : !path.trim())}
          >
            {busy ? "Setting up…" : formOpen === "create" ? "Create" : "Add"}
          </button>
        </form>
      )}

      {workspaces.length > 0 && (
        <>
          <CrossSearch
            client={client}
            workspaces={workspaces.map((w) => w.name)}
            disabled={busy}
            onOpen={(name, behavior) =>
              void run(() => openOnHome(client, name, behavior))}
          />
          <div className="flow-list-head">
            <h3 className="flow-subhead">
              {query
                ? `${matching.length} matching`
                : showAll
                ? `All workspaces (${workspaces.length})`
                : "Recent"}
            </h3>
            {workspaces.length > RECENT_COUNT && (
              <input
                className="flow-filter"
                type="search"
                aria-label="Find a workspace"
                placeholder={`Find among ${workspaces.length} workspaces`}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            )}
          </div>
          <ul className="flow-ws-list">
            {shown.map((ws) => (
              <li key={ws.name}>
                <button
                  type="button"
                  className="flow-ws-row"
                  disabled={busy}
                  onClick={() => open(ws)}
                  title={ws.path}
                >
                  <span className="flow-ws-name">{ws.name}</span>
                  <span className="flow-ws-detail">
                    {ws.taskTitle
                      ? taskTitle({ title: ws.taskTitle })
                      : ws.imported
                      ? shortPath(ws.path)
                      : "No tasks yet"}
                  </span>
                  <span className="flow-ws-when">
                    {ago(ws.updatedAt ?? ws.createdAt, now)}
                  </span>
                </button>
              </li>
            ))}
            {shown.length === 0 && (
              <li className="start-hint">No workspace matches "{filter}".</li>
            )}
          </ul>
          {!query && workspaces.length > RECENT_COUNT && (
            <button
              type="button"
              className="start-link flow-showall"
              onClick={() => setShowAll(!showAll)}
            >
              {showAll
                ? "Show recent only"
                : `Show all ${workspaces.length} workspaces`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

const SWAMPIFY_MACHINERY = ["@swamp/agent-sessions", "@swamp/agent-runner"];
const KICKOFF_TITLE = "Swampify kick-off: start from your past sessions";

/** the kick-off's title is a contract with the skill, not something to show */
function taskTitle(t: { title: string }): string {
  return t.title === KICKOFF_TITLE
    ? "Find what you keep asking your agent to do"
    : t.title;
}

/** A workspace you came back to: its tasks, newest first. */
export function FlowHomeScreen(
  props: ScreenProps & { Chips: Chips },
) {
  const { status, client, onStatus, Chips } = props;
  const { busy, error, run } = useAction(onStatus);
  const resume = useLaunch(client, onStatus, "start.resume");
  const launcher = useLaunch(client, onStatus, "start.launch");
  const { list: workspaceList } = useWorkspaces(client);
  const [highlight] = useState(() => {
    const name = highlightNext;
    highlightNext = null;
    return name;
  });
  // the swampify machinery and a workflow's own steps are not what you built
  const builtBehaviors = (status.contents?.modelList ?? []).filter((b) =>
    !b.stepOf &&
    !SWAMPIFY_MACHINERY.some((prefix) => b.type.startsWith(prefix))
  );
  const found = builtBehaviors.find((b) => b.name === highlight);
  const foundMethod = found?.lastRun?.method ?? found?.methods?.[0];
  const foundCommand = found && foundMethod
    ? {
      shown: `swamp behavior run ${found.name} ${foundMethod}`,
      copied: `swamp behavior run ${shellWord(found.name)} ${
        shellWord(foundMethod)
      } --repo-dir ${shellWord(status.workspacePath ?? "")}`,
    }
    : null;
  const comparisons = status.swampify?.comparisons ?? [];
  const savingOf = (kind: string, name: string) => {
    const c = comparisons.find((x) =>
      x.target.kind === kind && x.target.name === name
    );
    if (!c || c.breakEven.low === null) return null;
    return `pays back after ${c.breakEven.low} ${
      c.breakEven.low === 1 ? "run" : "runs"
    }`;
  };
  const offer = status.swampify?.offer;
  const builtIds = new Set(comparisons.map((c) => c.optionId));
  const toPick = offer && offer.state !== "declined"
    ? offer.options.filter((o) =>
      !builtIds.has(o.id) && o.id !== offer.pickedOptionId
    )
    : [];
  const buildNext = (name: string) =>
    void run(async () => {
      await client.request<StartStatus>("start.new_task");
      await client.request<StartStatus>("start.task.save", {
        text:
          `Build "${name}", one of the things Swampify found in my past sessions. Use the swampify skill to pick it from the offer in this workspace, then build it.`,
      });
      if (status.harness) {
        await client.request<StartStatus>("start.harness.choose", {
          id: status.harness.id,
        });
      }
      await launcher.launch(true);
      return await client.request<StartStatus>("start.status");
    });

  const agent = status.harness?.displayName ?? "your agent";
  const tasks = (status.tasks ?? []).filter((t) => !t.closedAt);
  const now = new Date();
  const selected = status.taskId;
  const selectedTitle = tasks.find((t) => t.id === selected)?.title ??
    status.task?.title;

  return (
    <div className="login-card start-card flow-card">
      <Chips
        status={status}
        client={client}
        onStatus={onStatus}
        disabled={busy}
      />
      <h2 tabIndex={-1}>{status.workspaceName}</h2>
      <p className="start-lead">
        {tasks.length > 0
          ? "Reopen a task, or start a new one."
          : "What's built here runs again without an agent. Start a task to build more."}
      </p>
      {(builtBehaviors.length +
            (status.contents?.workflowList?.length ?? 0)) > 0 && (
        <div className="flow-built">
          <h3 className="flow-subhead">Built here</h3>
          <div className="flow-chips">
            {builtBehaviors.map((b) => (
              <span
                key={b.name}
                className={`flow-chip flow-built-chip${
                  b.name === highlight ? " is-found" : ""
                }`}
              >
                {b.name} <span>behavior</span>
                {savingOf("behavior", b.name) && (
                  <span className="flow-saving">
                    · {savingOf("behavior", b.name)}
                  </span>
                )}
              </span>
            ))}
            {(status.contents?.workflowList ?? []).map((w) => (
              <span key={w} className="flow-chip flow-built-chip">
                {w} <span>workflow</span>
                {savingOf("workflow", w) && (
                  <span className="flow-saving">
                    · {savingOf("workflow", w)}
                  </span>
                )}
              </span>
            ))}
          </div>
          {found && foundCommand && (
            <p className="flow-found">
              <span>
                <b>{found.name}</b>, the one you were looking for, runs with:
              </span>
              <CopyCommand command={foundCommand} />
            </p>
          )}
          <p className="start-hint">
            Each one runs again without the agent. See every run on the
            dashboard.
          </p>
        </div>
      )}
      {toPick.length > 0 && (
        <div className="flow-built">
          <h3 className="flow-subhead">
            More you keep asking your agent to do
          </h3>
          <div className="flow-options">
            {toPick.map((o) => (
              <div key={o.id} className="flow-option flow-found">
                <b>{o.name}</b>
                <span>
                  {o.occurrences > 0 && `${o.occurrences} times · `}becomes a
                  {" "}
                  {o.becomes}
                </span>
                <button
                  type="button"
                  className="start-secondary"
                  disabled={busy || launcher.running}
                  onClick={() =>
                    buildNext(o.name)}
                >
                  Build this
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      <CrossSearch
        client={client}
        workspaces={(workspaceList?.workspaces ?? []).map((w) => w.name)}
        disabled={busy}
        onOpen={(name, behavior) =>
          void run(() => openOnHome(client, name, behavior))}
      />
      <h3 className="flow-subhead">Tasks</h3>
      <ErrorBox message={error ?? resume.error ?? launcher.error} />
      {tasks.length === 0
        ? <p className="start-lead">No open tasks in this workspace yet.</p>
        : (
          <div className="flow-options">
            {tasks.map((t) => (
              <button
                key={t.id}
                type="button"
                className="flow-option"
                aria-pressed={t.id === selected}
                disabled={busy || resume.running}
                onClick={() =>
                  void run(() =>
                    client.request<StartStatus>("start.task.open", { id: t.id })
                  )}
              >
                <b>{taskTitle(t)}</b>
                <span>
                  {taskCreatedLabel(t.createdAt, now)}
                  {t.harnessDisplayName ? ` · ${t.harnessDisplayName}` : ""}
                </span>
              </button>
            ))}
          </div>
        )}
      <div className="start-actions">
        <span className="start-actions-left flow-links">
          <button
            type="button"
            className="start-link"
            onClick={() =>
              void run(() =>
                client.request<StartStatus>("start.workspace.leave")
              )}
          >
            All workspaces
          </button>
        </span>
        <button
          type="button"
          className="start-secondary"
          disabled={busy || resume.running}
          onClick={() =>
            void run(() => client.request<StartStatus>("start.new_task"))}
        >
          New task
        </button>
        {selectedTitle && status.harness && (
          <button
            type="button"
            className="start-primary"
            disabled={busy || resume.running}
            onClick={() => void resume.launch(true)}
          >
            {resume.running ? "Reopening…" : `Reopen in ${agent}`}
          </button>
        )}
      </div>
    </div>
  );
}

/** Describe a problem, then Launch: one screen. */
export function FlowTaskScreen(
  props: ScreenProps & {
    Chips: Chips;
    /** a new user's first task: the workspace is made at launch */
    newWorkspace?: {
      name: string;
      setName: (name: string) => void;
      useExisting: () => void;
    };
  },
) {
  const { status, client, onStatus, Chips, newWorkspace } = props;
  const [text, setText] = useState(status.task?.text ?? "");
  const [about, setAbout] = useState(status.workProfile ?? "");
  const [aboutOpen, setAboutOpen] = useState(false);
  const { agents, error: agentError } = useAgents(client);
  const [agent, setAgent] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const launcher = useLaunch(client, onStatus, "start.launch");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const aboutRef = useRef<HTMLTextAreaElement>(null);

  const [lookBack, setLookBack] = useState(false);
  // a first run has no other workspaces to have built anything in
  const known = useAllBehaviors(client, newWorkspace === undefined);
  const [windowDays, setWindowDays] = useState<number | "all">(30);
  const firstRun = newWorkspace !== undefined;
  useEffect(() => {
    if (!firstRun) return;
    document.body.classList.add("flow-first-run");
    return () => document.body.classList.remove("flow-first-run");
  }, [firstRun]);

  useEffect(() => {
    if (agent !== null || !agents || agents.length === 0) return;
    const preferred = status.harness?.id ?? status.lastAgent;
    setAgent(agents.find((a) => a.id === preferred)?.id ?? agents[0].id);
  }, [agents, agent, status.harness, status.lastAgent]);

  const chosen = agents?.find((a) => a.id === agent);
  const busy = saving || launcher.running;
  const signals = status.signals;
  const historyAgents = (agents ?? []).filter((a) =>
    (a.id === "claude" && signals?.claudeTranscripts) ||
    (a.id === "codex" && signals?.codexSessions)
  );
  const lookWith = historyAgents.find((a) => a.id === agent) ??
    historyAgents[0];
  // the chosen agent's history cannot be read (OpenCode, Cursor, or no
  // sessions of its own): say so, and switch only when the user asks
  const lookElsewhere = chosen !== undefined && lookWith !== undefined &&
    lookWith.id !== chosen.id;

  const startLooking = async () => {
    if (!lookWith) return;
    const name = (newWorkspace?.name ?? status.workspaceName ?? "").trim();
    if (!name) {
      setError("Name your workspace.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await client.request<StartStatus>("start.swampify.kickoff", {
        name,
        windowDays,
        harness: lookWith.id,
        inPage: true,
      });
    } catch (err) {
      setError(errorMessage(err, "Couldn't get ready to look."));
      setSaving(false);
      return;
    }
    setSaving(false);
    await launcher.launch(true);
  };

  if (lookBack && lookWith) {
    return (
      <div className="login-card start-card flow-card">
        <Chips
          status={status}
          client={client}
          onStatus={onStatus}
          disabled={busy}
        />
        <h2 tabIndex={-1}>Find what you keep asking your agent to do</h2>
        <p className="start-lead">
          {lookWith.displayName}{" "}
          reads what you've asked it to do, finds the things that repeat, and
          offers up to five that Swamp could take over. You pick one, and it
          builds it here in{" "}
          <code>{newWorkspace?.name ?? status.workspaceName}</code>.
        </p>
        <ErrorBox message={error ?? launcher.error} />
        <div className="look-disclose">
          <h3>Before it starts</h3>
          <dl>
            <dt>What it reads</dt>
            <dd>
              Your {lookWith.displayName}{" "}
              sessions on this machine from the window below: your prompts, the
              agent's replies and the tools it ran.
            </dd>
            <dt>How</dt>
            <dd>
              First a scan with no AI model counts what repeats. Then readers on
              a cheaper model{lookWith.id === "claude" ? " (Sonnet)" : ""}{" "}
              open up to three example sessions for each of the top ten, so the
              agent can describe them. That reading uses tokens; the agent says
              roughly how many as it starts.
            </dd>
            <dt>What's kept</dt>
            <dd>
              Counts, token costs, and up to five short, redacted excerpts for
              each thing, plus a prompt-free record of each session. Never full
              transcripts.
            </dd>
            <dt>Where it goes</dt>
            <dd>
              This workspace's data stays on this machine unless you sync it to
              a datastore or serve it.
            </dd>
          </dl>
          <label className="look-window">
            Look back over{" "}
            <select
              value={String(windowDays)}
              onChange={(e) =>
                setWindowDays(
                  e.target.value === "all" ? "all" : Number(e.target.value),
                )}
            >
              <option value="7">the last 7 days</option>
              <option value="30">the last 30 days</option>
              <option value="90">the last 90 days</option>
              <option value="all">all history</option>
            </select>
          </label>
        </div>
        <div className="start-actions">
          <span className="start-actions-left flow-links">
            <button
              type="button"
              className="start-link"
              onClick={() => setLookBack(false)}
            >
              Back to describing a problem
            </button>
          </span>
          <button
            type="button"
            className="start-primary"
            disabled={busy}
            onClick={() => void startLooking()}
          >
            {busy ? "Starting…" : `Look with ${lookWith.displayName}`}
          </button>
        </div>
      </div>
    );
  }
  const savedAbout = (status.workProfile ?? "").trim();

  const launch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim() || !chosen) return;
    setSaving(true);
    setError(null);
    try {
      if (newWorkspace) {
        if (!newWorkspace.name.trim()) throw new Error("Name your workspace.");
        await client.request<StartStatus>("start.workspace.choose", {
          name: newWorkspace.name.trim(),
        });
      }
      if (about.trim() !== savedAbout) {
        await client.request("start.profile.save", { text: about });
      }
      if (text !== status.task?.text || status.taskId === undefined) {
        await client.request<StartStatus>("start.task.save", { text });
      }
      await client.request<StartStatus>("start.harness.choose", {
        id: chosen.id,
      });
    } catch (err) {
      setError(errorMessage(err, "Couldn't get your task ready."));
      setSaving(false);
      return;
    }
    setSaving(false);
    await launcher.launch(true);
  };

  return (
    <form className="login-card start-card flow-card" onSubmit={launch}>
      <Chips
        status={status}
        client={client}
        onStatus={onStatus}
        disabled={busy}
        confirmSwitch={text.trim() !== "" && text !== (status.task?.text ?? "")}
      />
      <h2 tabIndex={-1}>Describe the problem you want Swamp to solve</h2>
      {newWorkspace
        ? (
          <>
            <p className="flow-new-lead">
              Workspace
              <input
                className="flow-name-inline"
                aria-label="Workspace name"
                value={newWorkspace.name}
                maxLength={64}
                onChange={(e) => newWorkspace.setName(e.target.value)}
              />
              <span aria-hidden="true">·</span>
              <button
                type="button"
                className="start-link"
                onClick={newWorkspace.useExisting}
              >
                Use a swamp repo I already have
              </button>
            </p>
          </>
        )
        : null}
      <HowItWorks
        workspace={newWorkspace?.name ?? status.workspaceName ?? ""}
      />
      <ErrorBox message={error ?? launcher.error ?? agentError} />
      <textarea
        ref={textRef}
        className="start-textarea flow-task"
        aria-label="Your task"
        value={text}
        rows={3}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        placeholder="Describe a problem, e.g. I never know which of my TLS certificates are about to expire"
      />
      <AlreadyHave
        text={text}
        results={known}
        here={status.workspaceName ?? null}
        disabled={busy}
        onOpen={(name, behavior) =>
          void openOnHome(client, name, behavior)
            .then(onStatus)
            .catch((err) =>
              setError(errorMessage(err, "Couldn't open that workspace."))
            )}
      />
      {lookWith && (
        <div className="look-card">
          <div>
            <b>Not sure? Find what you keep asking your agent to do</b>
            <span>
              {lookElsewhere
                ? `This reads Claude Code and Codex sessions, not ${chosen.displayName} yet. ${lookWith.displayName} has sessions on this machine, and it does the looking.`
                : `${lookWith.displayName} has sessions on this machine. It looks for what you ask it again and again, and offers what Swamp could take over.`}
            </span>
          </div>
          <button
            type="button"
            className="start-secondary"
            disabled={busy}
            onClick={() => {
              if (lookElsewhere) setAgent(lookWith.id);
              setLookBack(true);
            }}
          >
            {lookElsewhere
              ? `Look with ${lookWith.displayName} instead…`
              : "Look through my sessions…"}
          </button>
        </div>
      )}
      <div className="flow-chips-label">Or start from one of these</div>
      <div className="flow-chips">
        <button
          type="button"
          className="flow-chip flow-chip-accent"
          onClick={() => {
            setText(SUGGEST_TASK);
            setAboutOpen(true);
            setTimeout(() => aboutRef.current?.focus(), 0);
          }}
        >
          Suggest problems from my work
        </button>
        {STARTER_PROBLEMS.map((problem) => (
          <button
            key={problem}
            type="button"
            className="flow-chip"
            onClick={() => {
              setText(problem);
              textRef.current?.focus();
            }}
          >
            {problem}
          </button>
        ))}
      </div>

      <div className="flow-about">
        <button
          type="button"
          className="flow-about-toggle"
          aria-expanded={aboutOpen}
          onClick={() => setAboutOpen(!aboutOpen)}
        >
          <span>{aboutOpen ? "▾" : "▸"}</span>
          About your work
          <span className="flow-about-note">
            {savedAbout
              ? "· your agent uses what you told us"
              : "· optional, helps your agent suggest what to build"}
          </span>
        </button>
        {aboutOpen && (
          <textarea
            ref={aboutRef}
            className="start-textarea flow-about-text"
            aria-label="About your work"
            value={about}
            rows={3}
            maxLength={4000}
            onChange={(e) => setAbout(e.target.value)}
            placeholder="What you do and the systems you work with, e.g. platform engineer, Kubernetes on AWS, Terraform, on call every few weeks. Kept on this machine and added to each task's brief."
          />
        )}
      </div>

      <div className="flow-launch-bar">
        <div className="flow-launch-agents">
          {agents === null
            ? <span className="start-hint">Looking for agents…</span>
            : agents.length === 0
            ? (
              <span className="start-hint">
                No agent found. Install Claude Code, Codex or Cursor, then
                reload.
              </span>
            )
            : (
              <div
                className="flow-chips"
                role="radiogroup"
                aria-label="Agent"
              >
                {agents.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    role="radio"
                    aria-checked={a.id === agent}
                    className="flow-chip flow-agent"
                    onClick={() => setAgent(a.id)}
                  >
                    {a.displayName}
                  </button>
                ))}
              </div>
            )}
          <span className="flow-launch-note">
            Opens in this workspace's folder. The first run only reads.
          </span>
        </div>
        <button
          type="submit"
          className="start-primary"
          disabled={busy || !text.trim() || !chosen}
        >
          {busy ? "Launching…" : `Launch ${chosen?.displayName ?? "agent"}`}
        </button>
      </div>
    </form>
  );
}

/** What swamp does for you, before you are asked to type anything. */
function HowItWorks({ workspace }: { workspace: string }) {
  const [why, setWhy] = useState(false);
  return (
    <div className="how">
      <ol className="how-steps">
        <li>
          <b>Describe a problem</b>
          <span>
            Something you need to check, find out or keep an eye on, in your own
            words.
          </span>
        </li>
        <li>
          <b>An agent builds it</b>
          <span>
            As a behavior: a small automation saved in{" "}
            {workspace ? <code>{workspace}</code> : "your repo"}{" "}
            that you can read and review.
          </span>
        </li>
        <li>
          <b>You decide who runs it</b>
          <span>
            An agent can run it again for far fewer tokens than solving it from
            scratch, or you can run it yourself with no agent at all. Every
            result is kept.
          </span>
        </li>
      </ol>
      <p className="how-tip">
        <b>Start with a question about your systems,</b>{" "}
        like what's using your disk or which certificates expire soon. The first
        run only reads, so nothing changes.{" "}
        <button
          type="button"
          className="start-link"
          aria-expanded={why}
          onClick={() => setWhy(!why)}
        >
          Why not just ask an agent each time?
        </button>
      </p>
      {why && (
        <p className="how-why">
          An agent solving the problem from scratch each time costs tokens and
          can take a different route every time. Swamp keeps what it built, so
          the same steps run every time: by an agent, by you, or on a schedule.
          Credentials stay in a vault, and every run is recorded, so you can see
          what it did and when.
        </p>
      )}
    </div>
  );
}
