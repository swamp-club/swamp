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

import { browserHistory } from "../components/dom_types.ts";
import { type DetailView, parentOf } from "../routes.ts";

const IN_APP = "inApp";
const SCROLL_TOP = "scrollTop";

function mainScroller(): { scrollTop: number } | null {
  return (globalThis as {
    document?: { querySelector(sel: string): { scrollTop: number } | null };
  }).document?.querySelector(".main") ?? null;
}

function stateRecord(state: unknown): Record<string, unknown> {
  return typeof state === "object" && state !== null
    ? state as Record<string, unknown>
    : {};
}

/** Every in-app navigation pushes through here, so Back can tell where the reader came from. */
export function pushInApp(path: string): void {
  const history = browserHistory();
  if (!history) return;
  const scroller = mainScroller();
  const href = globalThis.location?.href;
  // the page being left keeps its scroll, for a list that renders after an async read
  if (scroller && href) {
    history.replaceState(
      { ...stateRecord(history.state), [SCROLL_TOP]: scroller.scrollTop },
      "",
      href,
    );
  }
  history.pushState({ [IN_APP]: true }, "", path);
}

/** Puts back, once, the scroll this history entry had when the reader left it. */
export function restoreSavedScroll(): void {
  const history = browserHistory();
  const saved = savedScrollTop(history?.state);
  const scroller = mainScroller();
  const href = globalThis.location?.href;
  if (!history || saved === null || !scroller || !href) return;
  scroller.scrollTop = saved;
  // a later reload of the same entry, such as a filter change, keeps its own scroll
  history.replaceState(withoutScroll(history.state), "", href);
}

export function withoutScroll(state: unknown): Record<string, unknown> {
  const { [SCROLL_TOP]: _dropped, ...rest } = stateRecord(state);
  return rest;
}

export function savedScrollTop(state: unknown): number | null {
  const value = stateRecord(state)[SCROLL_TOP];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function cameInApp(state: unknown): boolean {
  return stateRecord(state)[IN_APP] === true;
}

export interface BackTarget {
  /** step back through browser history, restoring the page the reader left */
  readonly history: boolean;
  readonly label: string;
  readonly parent: DetailView;
}

/**
 * An item page reached in-app goes back to where it was opened; one visited
 * directly offers its owner instead, named so the reader knows where it goes.
 * A behavior page is opened from runs as well as its list, so in-app it too
 * goes back to where it was opened.
 */
export function backTarget(detail: DetailView, inApp: boolean): BackTarget {
  const parent = parentOf(detail);
  if (inApp && (parent || detail?.kind === "model")) {
    return { history: true, label: "Back", parent };
  }
  switch (parent?.kind) {
    case "model":
      return { history: false, label: `Go to ${parent.modelName}`, parent };
    case "run":
      return { history: false, label: "Go to run", parent };
    default:
      return { history: false, label: "Back", parent };
  }
}

export function currentBackTarget(detail: DetailView): BackTarget {
  return backTarget(detail, cameInApp(browserHistory()?.state));
}
