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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSwamp } from "../../client/SwampProvider.tsx";
import { useRequest } from "../../client/useRequest.ts";
import { serverVersionFrom } from "../../client/server_version.ts";
import {
  type ConsoleViews,
  consoleViewsOf,
  type ConsoleWhose,
  type ConsoleWorkspace,
  creatorLabel,
  needsAttention,
  NO_CONSOLE_VIEWS,
  parseConsoleWorkspaceDetail,
  parseConsoleWorkspaceList,
} from "../../client/host_console_workspaces.ts";
import { parseHostWorkspaceList } from "../../client/host_workspace_list.ts";
import { hostRecordOfPayload } from "../../client/host_record.ts";
import {
  followWorkspaceLog,
  type HeldLogTail,
  logFollowKey,
  type LogTail,
  logTailFor,
} from "../../client/host_console_log.ts";
import {
  type ConsoleReader,
  type PageVisibility,
  type RootListView,
  startConsoleListReader,
} from "../../client/root_workspace_reader.ts";
import {
  ACTION_REQUEST,
  type ActionEvent,
  type ActionStep,
  type ActionSteps,
  type CreateEvent,
  type CreateStep,
  IDLE,
  newCreateStep,
  newWorkspaceProblem,
  nextActionStep,
  nextCreateStep,
  type SettleTarget,
  settleWatch,
  type WorkspaceAction,
} from "../../client/workspace_actions.ts";
import {
  type ActionMessage,
  followAction,
  type FollowedActions,
  observeList,
  withAccepted,
  withMessages,
} from "../../client/workspace_progress.ts";
import { browserTimers } from "../../client/serve_socket.ts";
import {
  type HostRead,
  type HostStripReader,
  startHostStripReader,
} from "../../client/host_strip_read.ts";
import { copyText } from "../../components/clipboard.ts";
import { MobileTopbar } from "../../components/MobileTopbar.tsx";
import { Sidebar } from "../../components/Sidebar.tsx";
import type { ConsoleView } from "../../client/console_route.ts";
import { useAttentionTitle } from "../../hooks/useAttentionTitle.ts";
import { useConsoleRoute } from "../../hooks/useConsoleRoute.ts";
import { useShellChrome } from "../../hooks/useShellChrome.ts";
import { AccessPage } from "./AccessView.tsx";
import { ActionMessages } from "./ActionMessages.tsx";
import { ActivityPage } from "./ActivityView.tsx";
import { NewWorkspaceDialog } from "./NewWorkspaceDialog.tsx";
import { ReposInWorkspaces } from "./ReposInWorkspaces.tsx";
import { HostPage } from "./HostView.tsx";
import { WorkspacesPage } from "./WorkspacesPage.tsx";
import "../../styles/activity.css";
import "../../styles/host_console.css";

const pageVisibility: PageVisibility = {
  visible: () => document.visibilityState === "visible",
  subscribe(onChange) {
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  },
};

/** payload and list are the last that could be read, kept through a failed read */
type ListRead = { readonly kind: "loading" } | {
  readonly kind: "read";
  readonly failed: boolean;
  readonly payload: unknown;
  readonly list: ConsoleWorkspace[] | null;
};

function nextRead(previous: ListRead, payload: unknown): ListRead {
  const list = payload === null ? null : parseConsoleWorkspaceList(payload);
  if (list === null) {
    return previous.kind === "read"
      ? { ...previous, failed: true }
      : { kind: "read", failed: true, payload: null, list: null };
  }
  return { kind: "read", failed: false, payload, list };
}

/**
 * Asks workspace.get for the creator of a workspace created here. A reply for
 * an earlier selection is dropped; a refused or failed get shows no creator.
 */
function useSelectedCreator(
  selected: string | null,
  whose: ConsoleWhose | null,
): string | null {
  const { request } = useSwamp();
  const [answer, setAnswer] = useState<
    { name: string; creator: string | null } | null
  >(null);
  useEffect(() => {
    setAnswer(null);
    if (selected === null || whose !== "host") return;
    let current = true;
    request("workspace.get", { name: selected }).then(
      (payload) => {
        if (!current) return;
        const detail = parseConsoleWorkspaceDetail(payload);
        setAnswer({
          name: selected,
          creator: detail?.creator == null
            ? null
            : creatorLabel(detail.creator, detail.creatorName),
        });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [selected, whose, request]);
  return answer !== null && answer.name === selected ? answer.creator : null;
}

/** keys on the name and whether it is listed, never the workspace object each list read builds afresh */
function useWorkspaceLog(
  selected: string | null,
  listed: boolean,
): [LogTail, () => void] {
  const { follow } = useSwamp();
  const [attempt, setAttempt] = useState(0);
  const [held, setHeld] = useState<HeldLogTail | null>(null);
  const key = logFollowKey(selected, listed, attempt);
  useEffect(() => {
    if (key === null || selected === null) return;
    return followWorkspaceLog(
      follow,
      selected,
      (tail) => setHeld({ key, tail }),
    );
  }, [key, selected, follow]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return [logTailFor(held, key), retry];
}

/** reads host.get while the Workspaces view is open, once on opening and on each tick */
function useHostStrip(
  request: (type: string) => Promise<unknown>,
  active: boolean,
): [HostRead, { readonly current: HostStripReader | null }] {
  const [read, setRead] = useState<HostRead>({ kind: "loading" });
  const readerRef = useRef<HostStripReader | null>(null);
  useEffect(() => {
    if (!active) return;
    const reader = startHostStripReader({
      read: () => request("host.get"),
      timers: browserTimers,
      onRead: setRead,
    });
    readerRef.current = reader;
    reader.tick();
    return () => {
      readerRef.current = null;
      reader.stop();
    };
  }, [request, active]);
  return [read, readerRef];
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== ""
    ? error.message
    : "The request failed.";
}

/** reads every second until the list shows the target settled */
function hurryFor(
  reader: ConsoleReader | null,
  target: SettleTarget,
  before: readonly ConsoleWorkspace[] | null,
): void {
  const watch = settleWatch(target, before);
  reader?.hurry(target.name, (payload) => {
    const list = parseConsoleWorkspaceList(payload);
    return list !== null && watch(list);
  });
}

interface ActionProgress {
  readonly followed: FollowedActions;
  readonly messages: readonly ActionMessage[];
  /** an action the host accepted, with the list as it was when it was sent */
  readonly accept: (
    target: { readonly action: WorkspaceAction; readonly name: string },
    before: readonly ConsoleWorkspace[] | null,
  ) => void;
  readonly observe: (list: readonly ConsoleWorkspace[]) => void;
  readonly dismiss: (message: ActionMessage) => void;
}

/** follows this page's own actions to their end; onDeleted hears of each workspace one removed */
function useActionProgress(onDeleted: (name: string) => void): ActionProgress {
  const [followed, setFollowed] = useState<FollowedActions>({});
  const [messages, setMessages] = useState<readonly ActionMessage[]>([]);
  const current = useRef(followed);
  const move = useCallback((next: FollowedActions) => {
    current.current = next;
    setFollowed(next);
  }, []);
  const accept = useCallback<ActionProgress["accept"]>((target, before) => {
    move(followAction(current.current, target, before, Date.now()));
    setMessages((was) => was.filter((m) => m.name !== target.name));
  }, [move]);
  const observe = useCallback((list: readonly ConsoleWorkspace[]) => {
    if (Object.keys(current.current).length === 0) return;
    const progress = observeList(current.current, list, Date.now());
    move(progress.followed);
    setMessages((was) => withMessages(was, progress.messages));
    progress.deleted.forEach(onDeleted);
  }, [move, onDeleted]);
  const dismiss = useCallback((message: ActionMessage) => {
    setMessages((was) => was.filter((m) => m !== message));
  }, []);
  return { followed, messages, accept, observe, dismiss };
}

/** each workspace keeps its own step, so a request still out or refused survives a change of selection */
function useWorkspaceAction(
  request: (
    type: string,
    payload?: Record<string, unknown>,
  ) => Promise<unknown>,
  reader: { readonly current: ConsoleReader | null },
  list: { readonly current: readonly ConsoleWorkspace[] | null },
  onAccepted: ActionProgress["accept"],
): [ActionSteps, (name: string, event: ActionEvent) => void] {
  const [steps, setSteps] = useState<ActionSteps>({});
  const current = useRef(steps);
  current.current = steps;
  const onEvent = useCallback((name: string, event: ActionEvent) => {
    const move = (to: ActionEvent): [ActionStep, ActionStep] => {
      const was = current.current[name] ?? IDLE;
      const next = nextActionStep(was, to, name);
      const rest = { ...current.current };
      if (next.kind === "idle") delete rest[name];
      else rest[name] = next;
      current.current = rest;
      setSteps(rest);
      return [was, next];
    };
    const [was, next] = move(event);
    if (next.kind !== "sending" || was.kind === "sending") return;
    const before = list.current;
    request(ACTION_REQUEST[next.action], { name }).then(
      () => {
        const target = { action: next.action, name };
        move({ type: "done" });
        onAccepted(target, before);
        hurryFor(reader.current, target, before);
      },
      (error) => move({ type: "failed", message: messageOf(error) }),
    );
  }, [request, reader, list, onAccepted]);
  return [steps, onEvent];
}

/** the host's address from host.get while the dialog is open; null until read, or when the host has none */
function useHostAddress(open: boolean): string | null {
  const { request } = useSwamp();
  const [address, setAddress] = useState<string | null>(null);
  useEffect(() => {
    setAddress(null);
    if (!open) return;
    let current = true;
    request("host.get").then(
      (payload) => {
        if (!current) return;
        const record = hostRecordOfPayload(payload);
        setAddress(record?.kind === "found" ? record.address : null);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [open, request]);
  return address;
}

/** the New workspace dialog's flow; null while it is closed */
function useNewWorkspace(
  request: (
    type: string,
    payload?: Record<string, unknown>,
  ) => Promise<unknown>,
  reader: { readonly current: ConsoleReader | null },
  onDone: (name: string) => void,
): [CreateStep | null, (event: CreateEvent) => void, (open: boolean) => void] {
  const [step, setStep] = useState<CreateStep | null>(null);
  const current = useRef(step);
  current.current = step;
  const move = useCallback((event: CreateEvent) => {
    const was = current.current;
    if (was === null) return;
    const next = nextCreateStep(was, event);
    current.current = next;
    setStep(next);
    if (next.kind === "creating" && was.kind !== "creating") {
      request("workspace.create", { name: next.name }).then(
        () => move({ type: "created" }),
        (error) => move({ type: "failed", message: messageOf(error) }),
      );
    } else if (next.kind === "starting" && was.kind !== "starting") {
      hurryFor(reader.current, {
        action: "create",
        name: next.name,
        start: false,
      }, null);
      request("workspace.resume", { name: next.name }).then(
        () => move({ type: "started" }),
        (error) => move({ type: "failed", message: messageOf(error) }),
      );
    } else if (next.kind === "done" && was.kind !== "done") {
      hurryFor(reader.current, {
        action: "create",
        name: next.name,
        start: next.start,
      }, null);
      current.current = null;
      setStep(null);
      onDone(next.name);
    }
  }, [request, reader, onDone]);
  const setOpen = useCallback((open: boolean) => {
    current.current = open ? newCreateStep() : null;
    setStep(current.current);
  }, []);
  return [step, move, setOpen];
}

/** the same object while the answer is the same, so the route is not worked out again */
function useConsoleViews(read: ListRead): ConsoleViews | null {
  const known = consoleViewsOf(read);
  const activity = known?.activity;
  const access = known?.access;
  return useMemo(
    () =>
      activity === undefined || access === undefined
        ? null
        : { activity, access },
    [activity, access],
  );
}

export function HostConsole({ onLogout }: { onLogout: () => void }) {
  const { request, authMode, local, hostRoot } = useSwamp();
  const [read, setRead] = useState<ListRead>({ kind: "loading" });
  const views = useConsoleViews(read);
  const { route, select, go } = useConsoleRoute(views);
  const selected = route.kind === "workspaces" ? route.selected : null;
  const leaveDetail = useCallback(() => select(null), [select]);
  const chrome = useShellChrome({
    hasDetail: selected !== null,
    onLeaveDetail: leaveDetail,
  });
  // HostConsole remounts per connection, so this asks once per connection.
  const serverVersion = serverVersionFrom(useRequest("server.version").data);
  const [hostRead, hostReaderRef] = useHostStrip(
    request,
    route.kind === "workspaces",
  );

  const openRef = useRef({ selected, select });
  openRef.current = { selected, select };
  const onDeleted = useCallback((name: string) => {
    if (openRef.current.selected === name) openRef.current.select(null);
  }, []);
  const { followed, messages, accept, observe, dismiss } = useActionProgress(
    onDeleted,
  );

  const readerRef = useRef<ConsoleReader | null>(null);
  useEffect(() => {
    const reader = startConsoleListReader({
      read: () => request("workspace.list"),
      timers: browserTimers,
      visibility: pageVisibility,
      onReply: (payload) => {
        setRead((previous) => nextRead(previous, payload));
        const list = payload === null
          ? null
          : parseConsoleWorkspaceList(payload);
        if (list !== null) observe(list);
        hostReaderRef.current?.tick();
      },
    });
    readerRef.current = reader;
    return () => {
      readerRef.current = null;
      reader.stop();
    };
  }, [request, hostReaderRef, observe]);

  const readList = read.kind === "loading" ? undefined : read.list;
  const listRef = useRef<readonly ConsoleWorkspace[] | null>(null);
  listRef.current = readList ?? null;
  const list = useMemo(
    () => readList && withAccepted(readList, followed),
    [readList, followed],
  );
  useAttentionTitle(list?.filter(needsAttention).length ?? 0);
  const unreadable = read.kind === "read" && read.failed;
  const hostList = useMemo<RootListView>(
    () =>
      read.kind === "loading" ? { kind: "loading", rootConsole: true } : {
        kind: "listed",
        workspaces: read.payload === null
          ? null
          : parseHostWorkspaceList(read.payload),
        rootConsole: true,
      },
    [read],
  );

  // a failed read keeps the last known whose, so the creator is not fetched again
  const whose = list?.find((w) => w.name === selected)?.whose ?? null;
  const creator = useSelectedCreator(selected, whose);
  const listed = selected !== null &&
    (list?.some((w) => w.name === selected) ?? false);
  const [log, onLogRetry] = useWorkspaceLog(selected, listed);

  const onSelect = useCallback((name: string | null) => {
    chrome.closeDrawer();
    select(name);
  }, [select, chrome.closeDrawer]);
  const onNavigate = useCallback((view: ConsoleView) => {
    chrome.closeDrawer();
    go(view);
  }, [go, chrome.closeDrawer]);
  const [actionSteps, onAction] = useWorkspaceAction(
    request,
    readerRef,
    listRef,
    accept,
  );
  const [createStep, onCreate, setCreating] = useNewWorkspace(
    request,
    readerRef,
    onSelect,
  );
  const hostAddress = useHostAddress(createStep !== null);

  return (
    <div className={chrome.appClass}>
      <Sidebar
        variant="console"
        activeView={route.kind === "host" ||
            route.kind === "activity" || route.kind === "access"
          ? route.kind
          : "workspaces"}
        onNavigate={onNavigate}
        hostList={hostList}
        views={views ?? NO_CONSOLE_VIEWS}
        serverVersion={serverVersion}
        local={local}
        hostRoot={hostRoot}
        authMode={authMode}
        onLogout={onLogout}
        collapsed={chrome.collapsed}
        onToggleCollapsed={chrome.toggleCollapsed}
        drawerOpen={chrome.drawerOpen}
        onCloseDrawer={chrome.closeDrawer}
      />
      <div className="sidebar-backdrop" onClick={chrome.closeDrawer} />
      <main className="main">
        <MobileTopbar
          drawerOpen={chrome.drawerOpen}
          onOpen={chrome.openDrawer}
          buttonRef={chrome.menuButtonRef}
        />
        {route.kind === "pending"
          ? <div className="loading">Loading</div>
          : route.kind === "activity"
          ? <ActivityPage request={request} />
          : route.kind === "access"
          ? <AccessPage request={request} copy={copyText} />
          : route.kind === "host"
          ? (
            <HostPage
              request={request}
              serverVersion={serverVersion}
              authMode={authMode}
              copy={copyText}
              activity={views?.activity ?? null}
              onNavigate={onNavigate}
            />
          )
          : route.kind === "repoView"
          ? (
            <ReposInWorkspaces
              title={route.title}
              rest={route.rest}
              workspaces={list ?? null}
            />
          )
          : (
            <WorkspacesPage
              list={list}
              unreadable={unreadable}
              selected={selected}
              selectedCreator={creator}
              authMode={authMode}
              host={hostRead}
              onSelect={onSelect}
              copy={copyText}
              actionSteps={actionSteps}
              onAction={onAction}
              onNewWorkspace={() => setCreating(true)}
              log={log}
              onLogRetry={onLogRetry}
            />
          )}
        <ActionMessages
          messages={messages}
          selected={selected}
          onDismiss={dismiss}
          onSelect={onSelect}
        />
        {createStep !== null && (
          <NewWorkspaceDialog
            step={createStep}
            problem={createStep.kind === "editing"
              ? newWorkspaceProblem(createStep.name, list ?? null)
              : null}
            hostAddress={hostAddress}
            authMode={authMode}
            onEvent={onCreate}
            onClose={() => setCreating(false)}
          />
        )}
      </main>
    </div>
  );
}
