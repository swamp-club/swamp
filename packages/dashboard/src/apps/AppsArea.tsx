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

import { useCallback, useEffect, useState } from "react";
import { useSwamp } from "../client/SwampProvider.tsx";
import { showsLogout } from "../components/sidebar_state.ts";
import { useHealthStream } from "../client/useHealthStream.ts";
import { useDocumentVisible } from "../client/run_activity.ts";
import { EmptyState } from "../components/EmptyState.tsx";
import { Logo } from "../components/Logo.tsx";
import { ThemeToggle } from "../components/ThemeToggle.tsx";
import { ThemePicker } from "../theme/ThemePicker.tsx";
import { AppFrame } from "./AppFrame.tsx";
import { LeaveDialog } from "./LeaveDialog.tsx";
import { holdUnload, LeaveGuard } from "./leave_guard.ts";
import { useApps } from "./useApps.ts";
import {
  appPagePath,
  APPS_BASE,
  appsSegments,
  dashboardReturnPath,
  resolveAppPage,
} from "./apps_routes.ts";
import type { AppEntry } from "./app_types.ts";
import { isPlainLeftClick } from "../routes.ts";

/** A move the host held back while the open app had unsaved changes. */
interface HeldMove {
  leave(): void;
  stay(): void;
}

function useGuardedPathname() {
  const [guard] = useState(() => new LeaveGuard(history));
  const [pathname, setPathname] = useState(location.pathname);
  const [unsaved, setUnsavedState] = useState(false);
  const [held, setHeld] = useState<HeldMove | null>(null);
  useEffect(() => {
    const onPop = () => {
      const decision = guard.popped();
      if (decision === "follow") setPathname(location.pathname);
      else if (decision === "ask") {
        setHeld({ leave: () => guard.leave(), stay: () => guard.stay() });
      }
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [guard]);
  useEffect(() => {
    if (!unsaved) return;
    addEventListener("beforeunload", holdUnload);
    return () => removeEventListener("beforeunload", holdUnload);
  }, [unsaved]);
  const move = useCallback((to: string, replace: boolean) => {
    if (to === location.pathname) return;
    guard.move(to, replace);
    setPathname(to);
  }, [guard]);
  /** The host's own links ask first while the app has unsaved changes. */
  const go = useCallback((to: string) => {
    if (!guard.unsaved) {
      move(to, false);
      return;
    }
    setHeld({ leave: () => move(to, false), stay: () => {} });
  }, [guard, move]);
  const setUnsaved = useCallback((next: boolean) => {
    guard.setUnsaved(next);
    setUnsavedState(next);
  }, [guard]);
  const answer = (leave: boolean) => {
    if (held === null) return;
    setHeld(null);
    if (leave) held.leave();
    else held.stay();
  };
  // the app chose its own moves, so they are never asked about
  return { pathname, go, appMove: move, setUnsaved, held, answer };
}

/** The signed-in viewer's apps, outside the dashboard's chrome. */
export function AppsArea({ onLogout }: { onLogout: () => void }) {
  const { local, authMode } = useSwamp();
  const { pathname, go, appMove, setUnsaved, held, answer } =
    useGuardedPathname();
  const segments = appsSegments(pathname);
  const appOpen = segments.length > 0;
  const apps = useApps(appOpen);
  const { health } = useHealthStream(useDocumentVisible());
  const dashboardHref = dashboardReturnPath(document.referrer, location.origin);
  const page = appOpen
    ? resolveAppPage(segments, apps.launchable.map((app) => app.name))
    : null;
  const current = page === null
    ? undefined
    : apps.launchable.find((app) => app.name === page.name);

  useEffect(() => {
    document.title = current ? `${current.title} · swamp` : "Apps · swamp";
  }, [current]);

  const link = (to: string) => (e: React.MouseEvent) => {
    if (!isPlainLeftClick(e)) return;
    e.preventDefault();
    go(to);
  };

  return (
    <div className="apps-area">
      <header className="apps-header">
        <a href={APPS_BASE} className="apps-home" onClick={link(APPS_BASE)}>
          <Logo size="sm" />
          <span>Apps</span>
        </a>
        {current && <span className="apps-current">{current.title}</span>}
        <nav className="apps-header-links">
          <a href={dashboardHref}>Dashboard</a>
          <ThemePicker placement="header" />
          <ThemeToggle placement="header" />
          {showsLogout(local, authMode) && (
            <button type="button" className="link-button" onClick={onLogout}>
              Log out
            </button>
          )}
        </nav>
      </header>
      <main className="apps-main">
        {!appOpen
          ? (
            <AppsIndex
              apps={apps.launchable}
              loaded={apps.loaded}
              onOpen={(name) => go(appPagePath(name))}
            />
          )
          : !apps.loaded
          ? <div className="app-frame-loading">Loading...</div>
          : page === null
          ? (
            <EmptyState title="This app isn't available">
              It isn't enabled, or you don't have access to it.
            </EmptyState>
          )
          : (
            <AppFrame
              key={page.name}
              name={page.name}
              path={page.path}
              health={health}
              onNavigate={(path, replace) =>
                appMove(appPagePath(page.name, path), replace)}
              onUnsavedChange={setUnsaved}
            />
          )}
      </main>
      {held !== null && (
        <LeaveDialog
          title={current?.title ?? "This app"}
          onStay={() => answer(false)}
          onLeave={() => answer(true)}
        />
      )}
    </div>
  );
}

function AppsIndex(
  { apps, loaded, onOpen }: {
    apps: readonly AppEntry[];
    loaded: boolean;
    onOpen: (name: string) => void;
  },
) {
  if (!loaded) return <div className="app-frame-loading">Loading...</div>;
  if (apps.length === 0) {
    return (
      <EmptyState title="No apps yet">
        There are no apps enabled that you have access to.
      </EmptyState>
    );
  }
  return (
    <ul className="apps-grid">
      {apps.map((app) => (
        <li key={app.name}>
          <a
            href={appPagePath(app.name)}
            className="apps-card"
            onClick={(e) => {
              if (!isPlainLeftClick(e)) return;
              e.preventDefault();
              onOpen(app.name);
            }}
          >
            <strong>{app.title}</strong>
            <small>{app.name}</small>
          </a>
        </li>
      ))}
    </ul>
  );
}
