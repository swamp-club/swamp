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

import { type MouseEvent, useEffect, useRef, useState } from "react";
import type { HealthSnapshot } from "../client/useHealthStream.ts";
import type { View } from "../types.ts";
import { buildPath, isPlainLeftClick } from "../routes.ts";
import { BEHAVIORS_LABEL } from "../lib/behavior_labels.ts";
import { formatCompactCount, formatDuration } from "../lib/format.ts";
import { Logo } from "./Logo.tsx";
import { useBrandName } from "../theme/useCustomTheme.ts";
import { NavIcon } from "./nav_icons.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { ThemePicker } from "../theme/ThemePicker.tsx";
import {
  SingleWorkspaceSwitcher,
  WorkspaceSwitcher,
} from "./WorkspaceSwitcher.tsx";
import { HostWorkspaceSwitcher } from "./HostWorkspaceSwitcher.tsx";
import { operationsOff, showsLogout } from "./sidebar_state.ts";
import type { AuthMode } from "../client/connection.ts";
import {
  logoutConfirmed,
  type LogoutEvent,
  type LogoutStep,
  nextLogoutStep,
} from "./logout_confirm.ts";
import { PAGE_WORKSPACE } from "../client/workspace_path.ts";
import { type ConsoleView, consoleViewPath } from "../client/console_route.ts";
import type { ConsoleViews } from "../client/host_console_workspaces.ts";
import type { RootListView } from "../client/root_workspace_reader.ts";
import { APPS_BASE } from "../apps/apps_routes.ts";
import {
  type ServerVersion,
  serverVersionTitle,
} from "../client/server_version.ts";

export type { View };

export const SIDEBAR_ID = "dashboard-sidebar";

interface NavItemProps {
  label: string;
  view: View;
  active: boolean;
  onClick: (view: View) => void;
  badge?: number;
  /** What the badge counts, read after it: "3 pending". */
  badgeLabel?: string;
  /**
   * Fades the item and tags it with a short hint ("Off") while keeping it
   * clickable; `off.description` is its accessible description.
   */
  off?: { hint: string; description: string };
}

function NavItem(
  { label, view, active, onClick, badge, badgeLabel, off }: NavItemProps,
) {
  const describedBy = off ? `nav-${view}-off` : undefined;
  return (
    <a
      href={buildPath({ view, detail: null })}
      className={`nav-item sidebar-nav-item${active ? " active" : ""}${
        off ? " nav-item-off" : ""
      }`}
      aria-current={active ? "page" : undefined}
      aria-describedby={describedBy}
      title={off?.description}
      data-tooltip={off ? `${label} — ${off.description}` : undefined}
      onClick={(e) => {
        if (!isPlainLeftClick(e)) return;
        e.preventDefault();
        onClick(view);
      }}
    >
      {active && <span className="sidebar-nav-indicator" />}
      <NavIcon name={view} className="sidebar-nav-icon" />
      <span className="nav-label">{label}</span>
      {off && (
        <>
          <span className="nav-off" aria-hidden="true">
            {off.hint}
          </span>
          <span id={describedBy} className="visually-hidden">
            {off.description}
          </span>
        </>
      )}
      {badge !== undefined && badge > 0 && (
        <span className="nav-badge" aria-hidden="true">
          {formatCompactCount(badge)}
        </span>
      )}
      {badge !== undefined && badge > 0 && (
        <span className="visually-hidden">
          {`, ${formatCompactCount(badge)}${
            badgeLabel ? ` ${badgeLabel}` : ""
          }`}
        </span>
      )}
    </a>
  );
}

interface RailTooltip {
  label: string;
  top: number;
  left: number;
}

/**
 * Reads the hovered nav item's visually hidden label. The tooltip is
 * position: fixed because the nav scrolls, which would clip anything drawn
 * past its 64px edge.
 */
function tooltipFor(e: MouseEvent<HTMLElement>): RailTooltip | null {
  const item = (e.target as HTMLElement).closest<HTMLElement>(
    ".nav-item, .sidebar-logout",
  );
  const label = item?.dataset.tooltip ??
    item?.querySelector(".nav-label")?.textContent;
  if (!item || !label) return null;
  const rect = item.getBoundingClientRect();
  return { label, top: rect.top + rect.height / 2, left: rect.right + 10 };
}

/** Where the Logout confirm sits when it flies out beside the rail. */
interface FlyoutAnchor {
  left: number;
  bottom: number;
}

/**
 * Lines the flyout's bottom edge up with the Logout button so it grows
 * upward from the foot of the rail, kept at least 8px inside the window.
 * It starts past the rail's edge so it never covers the rail's controls.
 */
function flyoutAnchorFor(button: HTMLElement): FlyoutAnchor {
  const rect = button.getBoundingClientRect();
  const rail = button.closest(".sidebar")?.getBoundingClientRect() ?? rect;
  return {
    left: rail.right + 8,
    bottom: Math.max(8, globalThis.innerHeight - rect.bottom),
  };
}

export type { ConsoleView };

interface SidebarChromeProps {
  /** The serve's `server.version` reply, or null when it gave none. */
  serverVersion?: ServerVersion | null;
  /**
   * True on the local dashboard: no serve behind it, so schedules and
   * webhooks are off and there is no login to leave.
   */
  local?: boolean;
  /** The page's serve is a host's root; from its `/auth/info`. */
  hostRoot?: boolean;
  authMode?: AuthMode | null;
  onLogout: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  drawerOpen: boolean;
  onCloseDrawer: () => void;
  /**
   * Test-only: render with the Logout confirm already open. App never
   * passes it, and the rail-toggle effect closes the confirm on mount, so
   * it shapes only a static render.
   */
  initialLogoutStep?: LogoutStep;
  /** Where the theme choice is kept; the browser's storage unless a test passes its own. */
  themeStorage?: () => Storage;
  /** The page's workspace; read from the URL unless a test passes its own. */
  workspace?: string | null;
}

interface RepoNavProps {
  activeView: View;
  onNavigate: (view: View) => void;
  approvalCount: number;
  /**
   * True when the viewer can read at least one agent session. The Agent
   * sessions item shows only then; see the comment on the item.
   */
  agentSessionsVisible?: boolean;
  /** True when the viewer can read a Swampify candidate set; hidden like Agent sessions. */
  swampifyVisible?: boolean;
  /** False once serve said it runs without an audit log. */
  auditEnabled?: boolean;
  /** How many apps the viewer can open, under `/apps`. */
  appCount?: number;
  /** True for a manager, or a reviewer who sees the catalog read-only. */
  canReviewApps?: boolean;
  /** Apps waiting for approval; only a manager or reviewer is told. */
  pendingAppCount?: number;
  local?: boolean;
}

interface RepoSidebarProps extends SidebarChromeProps, RepoNavProps {
  variant?: "repo";
  health: HealthSnapshot | null;
}

interface ConsoleSidebarProps extends SidebarChromeProps {
  variant: "console";
  activeView: ConsoleView;
  onNavigate: (view: ConsoleView) => void;
  /** the console's own read of the root's list, so the switcher reads nothing itself */
  hostList: RootListView;
  /** the views the root says this caller may open */
  views: ConsoleViews;
}

type SidebarProps = RepoSidebarProps | ConsoleSidebarProps;

/** The switcher's name for a plain serve whose repo is not a registered workspace. */
export const DEFAULT_WORKSPACE_NAME = "default";

export const PLAIN_SERVE_NOTE =
  "This serve runs one workspace. Run swamp serve host to serve several.";

/**
 * Which list the switcher reads: the local hub's, a serve host's root, or
 * only the page's own. Only its own until `/auth/info` answers, so a local
 * page never asks a root; none on the local hub's start page.
 */
export function workspaceSwitcherKind(
  { workspace, local, hostRoot, authMode }: {
    workspace: string | null;
    local: boolean;
    hostRoot: boolean;
    authMode: AuthMode | null;
  },
): "local" | "host" | "single" | null {
  if (authMode === null) return "single";
  if (local) return workspace === null ? null : "local";
  return workspace !== null || hostRoot ? "host" : "single";
}

export function Sidebar(props: SidebarProps) {
  const {
    serverVersion = null,
    local = false,
    hostRoot = false,
    authMode = null,
    onLogout,
    collapsed,
    onToggleCollapsed,
    drawerOpen,
    onCloseDrawer,
    initialLogoutStep = "idle",
    themeStorage,
    workspace = PAGE_WORKSPACE,
  } = props;
  const health = props.variant === "console" ? null : props.health;
  const brand = useBrandName();
  const [tooltip, setTooltip] = useState<RailTooltip | null>(null);
  const [logoutStep, setLogoutStep] = useState<LogoutStep>(initialLogoutStep);
  const [flyout, setFlyout] = useState<FlyoutAnchor | null>(null);
  const switcher = workspaceSwitcherKind({
    workspace,
    local,
    hostRoot,
    authMode,
  });
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const keepButtonRef = useRef<HTMLButtonElement>(null);
  const logoutButtonRef = useRef<HTMLButtonElement>(null);

  // Set when Keep closes the confirm, so focus goes back to Logout rather
  // than falling to the page when Keep unmounts. A click elsewhere leaves
  // focus where that click put it.
  const refocusLogout = useRef(false);

  const sendLogout = (event: LogoutEvent) => {
    if (logoutConfirmed(logoutStep, event)) onLogout();
    if (event === "keep") refocusLogout.current = true;
    setLogoutStep((step) => nextLogoutStep(step, event));
  };

  // Drop a tooltip measured before the rail was toggled, and a confirm
  // whose flyout would be left beside a rail that moved.
  useEffect(() => {
    setTooltip(null);
    setLogoutStep((step) => nextLogoutStep(step, "dismiss"));
  }, [collapsed]);

  // Land on Keep when the confirm opens, so Enter backs out rather than
  // logging out. The inline confirm grows the footer past the fold of a
  // short sidebar, so bring all of it, Log out included, into view first.
  // The flyout is fixed beside the rail and needs no scroll.
  useEffect(() => {
    if (logoutStep !== "confirming") {
      if (refocusLogout.current) logoutButtonRef.current?.focus();
      refocusLogout.current = false;
      return;
    }
    const confirm = confirmRef.current;
    if (confirm && getComputedStyle(confirm).position !== "fixed") {
      footerRef.current?.scrollIntoView({ block: "end" });
    }
    keepButtonRef.current?.focus({ preventScroll: true });
  }, [logoutStep]);

  // A click anywhere outside the footer (the flyout is inside it) backs out.
  useEffect(() => {
    if (logoutStep !== "confirming") return;
    const onMouseDown = (e: globalThis.MouseEvent) => {
      if (!footerRef.current?.contains(e.target as Node)) {
        setLogoutStep((step) => nextLogoutStep(step, "dismiss"));
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [logoutStep]);

  // Move focus into the drawer when it opens so keyboard users land in it.
  useEffect(() => {
    if (drawerOpen) closeButtonRef.current?.focus();
  }, [drawerOpen]);

  return (
    <nav
      id={SIDEBAR_ID}
      className="sidebar sidebar-frame"
      aria-label="Main navigation"
      onMouseOver={collapsed ? (e) => setTooltip(tooltipFor(e)) : undefined}
      onMouseLeave={() => setTooltip(null)}
      onScroll={() => {
        setTooltip(null);
        // The flyout is drawn fixed, so it follows its button as the rail
        // scrolls. Closing it instead would also close one opened just as a
        // scroll (trackpad momentum) was still settling.
        if (logoutStep === "confirming" && logoutButtonRef.current) {
          setFlyout(flyoutAnchorFor(logoutButtonRef.current));
        }
      }}
    >
      <div className="sidebar-header">
        <Logo size="md" />
        <span className="sidebar-brand-text">{brand}</span>
        <button
          type="button"
          className="sidebar-icon-button sidebar-collapse-toggle"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          aria-controls={SIDEBAR_ID}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d={collapsed ? "M6 3l5 5-5 5" : "M10 3L5 8l5 5"} />
          </svg>
        </button>
        <button
          type="button"
          ref={closeButtonRef}
          className="sidebar-icon-button sidebar-close"
          onClick={onCloseDrawer}
          aria-label="Close navigation"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          >
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>

      {!collapsed && switcher === "local" && workspace !== null && (
        <WorkspaceSwitcher current={workspace} />
      )}
      {!collapsed && switcher === "single" && (
        <SingleWorkspaceSwitcher
          name={workspace ?? serverVersion?.workspaceName ??
            DEFAULT_WORKSPACE_NAME}
          note={authMode === null ? undefined : PLAIN_SERVE_NOTE}
        />
      )}
      {!collapsed && switcher === "host" && (
        <HostWorkspaceSwitcher
          current={workspace}
          listed={props.variant === "console" ? props.hostList : undefined}
        />
      )}

      {props.variant === "console"
        ? (
          <ConsoleNav
            activeView={props.activeView}
            onNavigate={props.onNavigate}
            views={props.views}
          />
        )
        : <RepoNav {...props} local={local} />}

      <ThemePicker />
      <ThemeToggle storage={themeStorage} />

      <div
        ref={footerRef}
        className="sidebar-footer"
      >
        {health && (
          <>
            <div className="sidebar-health">
              <span
                className={`sidebar-health-dot ${
                  health.ready ? "is-ready" : "is-degraded"
                }`}
              />
              <span className="sidebar-health-text">
                {health.ready ? "Instance healthy" : "Degraded"}
              </span>
            </div>
            <div className="sidebar-health-text sidebar-health-meta">
              <span className="sidebar-meta-label">instance:</span>{" "}
              {health.instanceId.slice(0, 8)}
            </div>
            <div className="sidebar-health-text sidebar-health-meta sidebar-meta-line">
              <span className="sidebar-meta-label">up:</span>{" "}
              {formatDuration(health.uptimeMs)}
            </div>
          </>
        )}
        {serverVersion && (
          <div
            className="sidebar-health-text sidebar-health-meta sidebar-meta-line sidebar-version"
            title={serverVersionTitle(
              serverVersion,
              health?.uptimeMs ?? null,
            )}
          >
            <span className="sidebar-meta-label">version:</span>{" "}
            {serverVersion.shortVersion}
          </div>
        )}
        {/* The local dashboard has no login to leave. */}
        {showsLogout(local, authMode) && (
          <button
            ref={logoutButtonRef}
            type="button"
            className={`sidebar-logout${
              logoutStep === "confirming" ? " confirming" : ""
            }`}
            onClick={(e) => {
              setTooltip(null);
              setFlyout(flyoutAnchorFor(e.currentTarget));
              sendLogout("ask");
            }}
            aria-label="Logout"
            aria-expanded={logoutStep === "confirming"}
            title="Logout"
            data-tooltip={logoutStep === "idle" ? "Logout" : undefined}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="sidebar-logout-icon"
            >
              {/* A power symbol: an arrow here read as "expand sidebar". */}
              <path d="M4.5 4.5a5 5 0 1 0 7 0M8 2v6" />
            </svg>
            <span className="sidebar-logout-text">Logout</span>
          </button>
        )}
        {showsLogout(local, authMode) && logoutStep === "confirming" && (
          <div
            ref={confirmRef}
            className="sidebar-logout-confirm"
            role="group"
            aria-label="Confirm logout"
            style={flyout ?? undefined}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              // Back out of the confirm only; the page's Escape (close the
              // drawer, leave a detail view) must not run.
              e.preventDefault();
              e.stopPropagation();
              sendLogout("keep");
            }}
          >
            <span className="sidebar-logout-confirm-prompt">
              Log out of the dashboard?
            </span>
            <button
              ref={keepButtonRef}
              type="button"
              className="sidebar-logout-keep"
              onClick={() => sendLogout("keep")}
            >
              Keep
            </button>
            <button
              type="button"
              className="sidebar-logout-confirm-button"
              onClick={() => sendLogout("confirm")}
            >
              Log out
            </button>
          </div>
        )}
      </div>
      {collapsed && tooltip && (
        <div
          className="rail-tooltip"
          role="presentation"
          style={{ top: tooltip.top, left: tooltip.left }}
        >
          {tooltip.label}
        </div>
      )}
    </nav>
  );
}

function RepoNav({
  activeView,
  appCount = 0,
  canReviewApps = false,
  pendingAppCount = 0,
  onNavigate,
  approvalCount,
  agentSessionsVisible = false,
  swampifyVisible = false,
  auditEnabled = true,
  local = false,
}: RepoNavProps) {
  const off = operationsOff({ auditEnabled, local });
  return (
    <>
      <div className="sidebar-section">
        <SectionLabel text="Overview" />
        <NavItem
          label="Dashboard"
          view="overview"
          active={activeView === "overview"}
          onClick={onNavigate}
        />
      </div>

      <div className="sidebar-section">
        <SectionLabel text="Automation" />
        <NavItem
          label="Workflows"
          view="workflows"
          active={activeView === "workflows"}
          onClick={onNavigate}
        />
        <NavItem
          label="Executions"
          view="executions"
          active={activeView === "executions"}
          onClick={onNavigate}
        />
        <NavItem
          label={BEHAVIORS_LABEL}
          view="models"
          active={activeView === "models"}
          onClick={onNavigate}
        />
      </div>

      <div className="sidebar-section">
        <SectionLabel text="Operations" />
        <NavItem
          label="Schedules"
          view="schedules"
          active={activeView === "schedules"}
          onClick={onNavigate}
          off={off.schedules}
        />
        <NavItem
          label="Webhooks"
          view="webhooks"
          active={activeView === "webhooks"}
          onClick={onNavigate}
          off={off.webhooks}
        />
        <NavItem
          label="Approvals & Signals"
          view="approvals"
          active={activeView === "approvals"}
          onClick={onNavigate}
          badge={approvalCount > 0 ? approvalCount : undefined}
          badgeLabel="pending"
        />
        <NavItem
          label="Activity"
          view="activity"
          active={activeView === "activity"}
          onClick={onNavigate}
          off={off.activity}
        />
        {
          // Hidden, not "Off": this deliberately departs from the faded
          // items operationsOff() gives (swamp-club#4155). A Preview page
          // shows only when the viewer can read session data; with none,
          // there is nothing to turn on here. Hiding is not access control:
          // the route still answers a direct URL, and every request it
          // sends is read-gated by serve.
          agentSessionsVisible && (
            <NavItem
              label="Agent sessions"
              view="agent-sessions"
              active={activeView === "agent-sessions"}
              onClick={onNavigate}
            />
          )
        }
        {swampifyVisible && (
          <NavItem
            label="Swampify"
            view="swampify"
            active={activeView === "swampify"}
            onClick={onNavigate}
          />
        )}
      </div>

      {(appCount > 0 || canReviewApps) && (
        <div className="sidebar-section">
          <SectionLabel text="Apps" />
          {appCount > 0 && (
            <a href={APPS_BASE} className="nav-item sidebar-apps-link">
              <span className="nav-label">Open apps</span>
            </a>
          )}
          {canReviewApps && (
            <NavItem
              label="Manage apps"
              view="apps"
              active={activeView === "apps"}
              onClick={onNavigate}
              badge={pendingAppCount > 0 ? pendingAppCount : undefined}
              badgeLabel="pending"
            />
          )}
        </div>
      )}

      <div className="sidebar-section">
        <SectionLabel text="System" />
        <NavItem
          label="Data"
          view="data"
          active={activeView === "data"}
          onClick={onNavigate}
        />
        <NavItem
          label="Vaults"
          view="vaults"
          active={activeView === "vaults"}
          onClick={onNavigate}
        />
        <NavItem
          label="Extensions"
          view="extensions"
          active={activeView === "extensions"}
          onClick={onNavigate}
        />
        <NavItem
          label="Workers"
          view="workers"
          active={activeView === "workers"}
          onClick={onNavigate}
        />
        <NavItem
          label="System"
          view="system"
          active={activeView === "system"}
          onClick={onNavigate}
        />
      </div>
    </>
  );
}

function ConsoleNav(
  { activeView, onNavigate, views }: {
    activeView: ConsoleView;
    onNavigate: (view: ConsoleView) => void;
    views: ConsoleViews;
  },
) {
  const entries: readonly {
    view: ConsoleView;
    icon: string;
    label: string;
  }[] = [
    { view: "workspaces", icon: "workspaces", label: "Workspaces" },
    ...(views.activity
      ? [{ view: "activity" as const, icon: "activity", label: "Activity" }]
      : []),
    ...(views.access
      ? [{ view: "access" as const, icon: "access", label: "Access" }]
      : []),
    { view: "host", icon: "system", label: "Host" },
  ];
  return (
    <div className="sidebar-section">
      <SectionLabel text="Host" />
      {entries.map(({ view, icon, label }) => {
        const active = activeView === view;
        return (
          <a
            key={view}
            href={consoleViewPath(view)}
            className={`nav-item sidebar-nav-item${active ? " active" : ""}`}
            aria-current={active ? "page" : undefined}
            onClick={(e) => {
              if (!isPlainLeftClick(e)) return;
              e.preventDefault();
              onNavigate(view);
            }}
          >
            {active && <span className="sidebar-nav-indicator" />}
            <NavIcon name={icon} className="sidebar-nav-icon" />
            <span className="nav-label">{label}</span>
          </a>
        );
      })}
    </div>
  );
}

function SectionLabel({ text }: { text: string }) {
  return <div className="sidebar-section-label">{text}</div>;
}
