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

import { lazy, type ReactNode, Suspense, useCallback, useEffect } from "react";
import { SwampProvider, useSwamp } from "./client/SwampProvider.tsx";
import { useAuditStream } from "./client/useAuditStream.ts";
import { auditEnabled } from "./client/audit_state.ts";
import { useHealthStream } from "./client/useHealthStream.ts";
import { useRequest } from "./client/useRequest.ts";
import { serverVersionFrom } from "./client/server_version.ts";
import { useApps } from "./apps/useApps.ts";
import { AppsArea } from "./apps/AppsArea.tsx";
import { appPagePath, isAppsPath } from "./apps/apps_routes.ts";
import { ManageApps } from "./views/ManageApps.tsx";
import { useApprovals } from "./client/useApprovals.ts";
import { pendingApprovals } from "./client/approvals.ts";
import { PAGE_WORKSPACE } from "./client/workspace_path.ts";
import { WorkspaceUnavailable } from "./views/WorkspaceUnavailable.tsx";
import { rendersHostConsole } from "./client/console_route.ts";
import { HostConsole } from "./views/host_console/HostConsole.tsx";
import {
  AppShellSkeleton,
  connectingLabel,
} from "./components/AppShellSkeleton.tsx";
import { Sidebar, type View } from "./components/Sidebar.tsx";
import { MobileTopbar } from "./components/MobileTopbar.tsx";
import { useShellChrome } from "./hooks/useShellChrome.ts";
import { useRouter } from "./hooks/useRouter.ts";
import { TimeRangeProvider } from "./client/time_range.ts";
import {
  RunActivityProvider,
  useDocumentVisible,
} from "./client/run_activity.ts";
import { TimeRangePicker } from "./components/TimeRangePicker.tsx";
import { Login } from "./views/Login.tsx";
import { Overview } from "./views/Overview.tsx";
import { Workflows } from "./views/Workflows.tsx";
import { WorkflowDetail } from "./views/WorkflowDetail.tsx";
import { Executions } from "./views/Executions.tsx";
import { Models } from "./views/Models.tsx";
import { ModelDetail } from "./views/ModelDetail.tsx";
import { System } from "./views/System.tsx";
import { Workers } from "./views/Workers.tsx";
import { Schedules } from "./views/Schedules.tsx";
import { Webhooks } from "./views/Webhooks.tsx";
import { Approvals } from "./views/Approvals.tsx";
import { Data } from "./views/Data.tsx";
import { Vaults } from "./views/Vaults.tsx";
import { Extensions } from "./views/Extensions.tsx";
import { Activity } from "./views/Activity.tsx";
import { RunDetail } from "./views/RunDetail.tsx";
import { DataDetail } from "./views/DataDetail.tsx";
import { ScheduleDetail } from "./views/ScheduleDetail.tsx";
import { WebhookDetail } from "./views/WebhookDetail.tsx";
import {
  SchedulesLocalState,
  WebhooksLocalState,
} from "./views/ServeOnlyStates.tsx";
import type { CopyFn } from "./views/AuditStates.tsx";
import { copyText } from "./components/clipboard.ts";
import { buildPath, isStartPath } from "./routes.ts";
import { AgentSessions } from "./views/AgentSessions.tsx";
import { useAgentSessionsVisible } from "./client/useAgentSessions.ts";
import { Swampify } from "./views/Swampify.tsx";
import { useSwampifyVisible } from "./client/useSwampify.ts";
import "./styles/shell.css";

// Views whose content is runs over time, which the dashboard-wide time
// range scopes; the shell shows the picker above them.
const TIMED_VIEWS: ReadonlySet<View> = new Set<View>([
  "overview",
  "workflows",
  "executions",
  "schedules",
  "webhooks",
  "approvals",
  "models",
]);
// Details whose content follows the time range. A run page doesn't: it is
// one run, and its recent-runs strip deliberately ignores the range.
const TIMED_DETAILS = new Set(["workflow", "model", "schedule", "webhook"]);

// Only `swamp start` serves the start page, so it loads as its own chunk.
const Start = lazy(() =>
  import("./views/start/Start.tsx").then((m) => ({ default: m.Start }))
);

export function App() {
  // The `swamp start` page talks only to its own loopback server, so it
  // must never mount the serve provider, its auth probe or its socket.
  if (isStartPath(location.pathname)) {
    return (
      <Suspense fallback={<div className="loading">Loading...</div>}>
        <Start />
      </Suspense>
    );
  }
  return (
    <SwampProvider>
      <AppShell area={isAppsPath(location.pathname) ? "apps" : "dashboard"} />
    </SwampProvider>
  );
}

/** A local dashboard page opened without its token (a pasted link, say). */
function LocalTokenMissing() {
  return (
    <div className="login-container">
      <div className="login-card" role="status">
        <p>
          This dashboard is only available from <code>swamp start</code> or{" "}
          <code>swamp dashboard</code>. Open it from the link they print.
        </p>
      </div>
    </div>
  );
}

/**
 * A local dashboard page whose token the hub refused, as another run of it
 * does. The hub refuses before saying which command serves it, so the
 * notice names both.
 */
function LocalPageRestarted() {
  return (
    <div className="login-container">
      <div className="login-card" role="status">
        <p>
          The <code>swamp start</code> or <code>swamp dashboard</code>{" "}
          serving this page restarted, so this link no longer works. Open the
          new link it printed.
        </p>
      </div>
    </div>
  );
}

/** `/apps` shares the dashboard's sign-in, connection and broker, not its chrome. */
function AppShell({ area }: { area: "apps" | "dashboard" }) {
  const {
    connected,
    connectionGeneration,
    token,
    authMode,
    sessionReady,
    logout,
    local,
    hostRoot,
    hostConsole,
    workspaceAbsence,
  } = useSwamp();

  // The local hub refuses a page without its token; a host says when a
  // workspace is not there or not running. Either replaces the sign-in.
  if (workspaceAbsence?.kind === "refused") {
    return workspaceAbsence.tokenOffered
      ? <LocalPageRestarted />
      : <LocalTokenMissing />;
  }
  if (workspaceAbsence !== null && PAGE_WORKSPACE !== null) {
    return (
      <WorkspaceUnavailable
        workspace={PAGE_WORKSPACE}
        absence={workspaceAbsence}
      />
    );
  }

  if (authMode === null || !sessionReady) {
    return <AppShellSkeleton label="Connecting" />;
  }

  if (authMode !== "none" && token === null) {
    return <Login />;
  }

  if (!connected) {
    return <AppShellSkeleton label={connectingLabel(local)} />;
  }

  if (area === "apps") {
    return <AppsArea key={connectionGeneration} onLogout={logout} />;
  }

  if (
    rendersHostConsole({
      area,
      hostRoot,
      hostConsole,
      pageWorkspace: PAGE_WORKSPACE,
    })
  ) {
    return <HostConsole key={connectionGeneration} onLogout={logout} />;
  }

  return (
    <TimeRangeProvider>
      <Dashboard key={connectionGeneration} onLogout={logout} />
    </TimeRangeProvider>
  );
}

function Dashboard({ onLogout }: { onLogout: () => void }) {
  const { local, hostRoot, authMode } = useSwamp();
  const {
    view,
    detail,
    navigate,
    openModel,
    openWorkflow,
    openRun,
    closeDetail,
    goUp,
  } = useRouter();
  // A hidden tab closes the stream: no snapshots, no re-renders.
  const { health, denied: healthDenied } = useHealthStream(
    useDocumentVisible(),
  );
  const auditStream = useAuditStream();
  const apps = useApps(false);
  // Dashboard remounts per connection, so this asks once per connection; a
  // refusal leaves it null and shows nothing.
  const serverVersion = serverVersionFrom(useRequest("server.version").data);

  // a dashboard link to an app lands on /apps
  useEffect(() => {
    if (detail?.kind === "app") {
      location.replace(appPagePath(detail.appName, detail.path));
    }
  }, [detail]);

  const approvals = useApprovals();
  const agentSessionsVisible = useAgentSessionsVisible();
  const swampifyVisible = useSwampifyVisible(view === "swampify");
  // Only gates that can still be decided: expired ones are not pending.
  const approvalCount = pendingApprovals(approvals.data).length;

  // Deep-linked items step up to their model or run on Escape; other
  // details close to their list view as before.
  const {
    drawerOpen,
    openDrawer,
    closeDrawer,
    collapsed,
    toggleCollapsed,
    menuButtonRef,
    appClass,
  } = useShellChrome({ hasDetail: detail !== null, onLeaveDetail: goUp });

  const navigateAndClose = useCallback((next: View) => {
    closeDrawer();
    navigate(next);
  }, [navigate, closeDrawer]);

  const showTimeRange = detail
    ? TIMED_DETAILS.has(detail.kind)
    : TIMED_VIEWS.has(view);

  const shell = (
    <div className={appClass}>
      <Sidebar
        activeView={view}
        onNavigate={navigateAndClose}
        health={health}
        serverVersion={serverVersion}
        approvalCount={approvalCount}
        agentSessionsVisible={agentSessionsVisible}
        swampifyVisible={swampifyVisible}
        auditEnabled={auditEnabled(auditStream.status)}
        appCount={apps.launchable.length}
        canReviewApps={apps.canReview}
        pendingAppCount={apps.pendingCount}
        local={local}
        hostRoot={hostRoot}
        authMode={authMode}
        onLogout={onLogout}
        collapsed={collapsed}
        onToggleCollapsed={toggleCollapsed}
        drawerOpen={drawerOpen}
        onCloseDrawer={closeDrawer}
      />
      <div className="sidebar-backdrop" onClick={closeDrawer} />
      <main className="main">
        <MobileTopbar
          drawerOpen={drawerOpen}
          onOpen={openDrawer}
          buttonRef={menuButtonRef}
        />
        {showTimeRange && (
          <div className="shell-topbar">
            <TimeRangePicker />
          </div>
        )}
        {detail?.kind === "data" || detail?.kind === "report" ||
            detail?.kind === "runReport"
          ? (
            <DataDetail
              key={buildPath({ view, detail })}
              detail={detail}
              onBack={goUp}
            />
          )
          : detail?.kind === "run"
          ? (
            <RunDetail
              workflowName={detail.workflowName}
              runId={detail.runId}
              health={health}
              onBack={closeDetail}
            />
          )
          : detail?.kind === "workflow"
          ? (
            <WorkflowDetail
              workflowName={detail.workflowName}
              onBack={closeDetail}
              onOpenRun={openRun}
            />
          )
          : local && (detail?.kind === "schedule" || view === "schedules")
          ? <LocalOffPage title="Schedules" state={SchedulesLocalState} />
          : local && (detail?.kind === "webhook" || view === "webhooks")
          ? <LocalOffPage title="Webhooks" state={WebhooksLocalState} />
          : detail?.kind === "schedule"
          ? (
            <ScheduleDetail
              key={detail.workflowName}
              workflowName={detail.workflowName}
              health={health}
              denied={healthDenied}
              onBack={closeDetail}
            />
          )
          : detail?.kind === "webhook"
          ? (
            <WebhookDetail
              key={detail.route}
              route={detail.route}
              health={health}
              denied={healthDenied}
              onBack={closeDetail}
            />
          )
          : detail?.kind === "model"
          ? (
            <ModelDetail
              modelName={detail.modelName}
              onBack={goUp}
            />
          )
          : (
            <>
              {view === "overview" && (
                <Overview
                  health={health}
                  healthDenied={healthDenied}
                  onOpenRun={openRun}
                  approvalsRequest={approvals}
                />
              )}
              {view === "workflows" && (
                <Workflows health={health} onOpenWorkflow={openWorkflow} />
              )}
              {view === "executions" && (
                <Executions health={health} onOpenRun={openRun} />
              )}
              {view === "models" && <Models onOpenModel={openModel} />}
              {view === "schedules" && (
                <Schedules health={health} denied={healthDenied} />
              )}
              {view === "webhooks" && (
                <Webhooks health={health} denied={healthDenied} />
              )}
              {view === "approvals" && (
                <Approvals
                  health={health}
                  approvalsRequest={approvals}
                />
              )}
              {view === "activity" && <Activity auditStream={auditStream} />}
              {view === "swampify" && (
                <Swampify
                  optionId={detail?.kind === "swampifyOption"
                    ? detail.optionId
                    : null}
                />
              )}
              {view === "agent-sessions" && <AgentSessions />}
              {view === "apps" && <ManageApps onChanged={apps.refresh} />}
              {view === "data" && <Data />}
              {view === "vaults" && <Vaults />}
              {view === "extensions" && <Extensions />}
              {view === "workers" && <Workers health={health} />}
              {view === "system" && (
                <System
                  health={health}
                  denied={healthDenied}
                  serverVersion={serverVersion}
                />
              )}
            </>
          )}
      </main>
    </div>
  );
  // Run summaries in every view re-read on run activity and on coming back
  // into view, not on a clock (swamp-club#3444).
  return (
    <RunActivityProvider activeRuns={health?.activeRuns}>
      {shell}
    </RunActivityProvider>
  );
}

/**
 * A page the local dashboard can't serve (no `swamp serve` behind it): its
 * title and what turning it on would give, like Activity's audit-off page.
 */
function LocalOffPage(
  { title, state: State }: {
    title: string;
    state: (props: { copy: CopyFn }) => ReactNode;
  },
) {
  return (
    <>
      <div className="page-header">
        <h1>{title}</h1>
      </div>
      <State copy={copyText} />
    </>
  );
}
