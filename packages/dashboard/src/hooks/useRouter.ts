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

import { useCallback, useSyncExternalStore } from "react";
import type { View } from "../types.ts";
import {
  buildPath,
  type DetailView,
  legacyRedirectPath,
  parseRoute,
  type RouteState,
  viewForDetail,
} from "../routes.ts";
import { browserHistory } from "../components/dom_types.ts";
import { currentBackTarget, pushInApp } from "./back_target.ts";

// `location` is absent outside a browser (deno test renders components that
// import this module); start at the overview there.
function currentPathname(): string {
  return globalThis.location?.pathname ?? "/";
}

/**
 * The route the address bar shows. A link with an old segment for the
 * behaviors view (`/dashboard/models/...`) is rewritten in place to its
 * canonical `/dashboard/behaviors/...` path, keeping query and hash.
 */
function currentRoute(): RouteState {
  const location = globalThis.location;
  const redirect = location ? legacyRedirectPath(location.pathname) : null;
  if (location && redirect !== null) {
    browserHistory()?.replaceState(
      null,
      "",
      redirect + location.search + location.hash,
    );
  }
  return parseRoute(currentPathname());
}

let currentState: RouteState = currentRoute();
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): RouteState {
  return currentState;
}

function pushState(next: RouteState) {
  const path = buildPath(next);
  if (path !== buildPath(currentState)) pushInApp(path);
  currentState = next;
  notify();
}

function onPopState() {
  currentState = currentRoute();
  notify();
}

globalThis.addEventListener?.("popstate", onPopState);

/**
 * Navigates in-app to a route. Links use this directly so a view deep in the
 * tree can link anywhere without having router callbacks passed down to it.
 */
export function navigateTo(next: RouteState): void {
  pushState(next);
}

export interface Router {
  view: View;
  detail: DetailView;
  navigate: (view: View) => void;
  openModel: (modelName: string) => void;
  openWorkflow: (workflowName: string) => void;
  openRun: (workflowName: string, runId?: string) => void;
  openApp: (appName: string, path?: string) => void;
  closeDetail: () => void;
  /**
   * Back/Escape: an item page opened in-app returns to where it was opened; a
   * deep-linked one goes to its model or run; any other detail closes to its
   * list view.
   */
  goUp: () => void;
}

export function useRouter(): Router {
  const state = useSyncExternalStore(subscribe, getSnapshot);

  const navigate = useCallback((view: View) => {
    pushState({ view, detail: null });
  }, []);

  const openModel = useCallback((modelName: string) => {
    pushState({ view: "models", detail: { kind: "model", modelName } });
  }, []);

  const openWorkflow = useCallback((workflowName: string) => {
    pushState({
      view: "workflows",
      detail: { kind: "workflow", workflowName },
    });
  }, []);

  const openApp = useCallback((appName: string, path = "/") => {
    pushState({ view: "apps", detail: { kind: "app", appName, path } });
  }, []);

  const openRun = useCallback(
    (workflowName: string, runId?: string) => {
      pushState({
        view: "workflows",
        detail: { kind: "run", workflowName, runId },
      });
    },
    [],
  );

  const closeDetail = useCallback(() => {
    pushState({ view: state.view, detail: null });
  }, [state.view]);

  const goUp = useCallback(() => {
    const target = currentBackTarget(state.detail);
    if (target.history) {
      browserHistory()?.back();
      return;
    }
    const parent = target.parent;
    pushState(
      parent
        ? { view: viewForDetail(parent), detail: parent }
        : { view: state.view, detail: null },
    );
  }, [state.view, state.detail]);

  return {
    view: state.view,
    detail: state.detail,
    navigate,
    openModel,
    openWorkflow,
    openRun,
    openApp,
    closeDetail,
    goUp,
  };
}
