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

import { isAppPath } from "./bridge.ts";

/** The parts of a click event a link reads; DOM and React events both fit. */
export interface ClickLike {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
}

/** A click the app handles; any other is the browser's (a new tab, a new window). */
export function isPlainLeftClick(event: ClickLike): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey &&
    !event.shiftKey && !event.altKey && !event.defaultPrevented;
}

/** What a link needs from the session: the page URL, when the host sent one, and navigate. */
export interface AppLinkSource {
  readonly pageUrl?: string | null;
  navigate(path: string): void;
}

export interface AppLinkProps {
  /** The view's dashboard address; absent when the host sent no page URL or the path is refused. */
  readonly href?: string;
  onClick(event: ClickLike): void;
}

// the dashboard routes on the pathname alone, so a query or fragment is lost on reload
function isLinkPath(path: string): boolean {
  return isAppPath(path) && !/[?#]/.test(path);
}

/** The dashboard address of a view inside the app, or undefined if it has none. */
export function appLinkHref(
  pageUrl: string | null | undefined,
  path: string,
): string | undefined {
  if (!pageUrl || !isLinkPath(path)) return undefined;
  return path === "/" ? pageUrl : `${pageUrl}${path}`;
}

/** Props for an in-app link: a plain left click moves in place, every other click opens the dashboard page. */
export function appLink(source: AppLinkSource, path: string): AppLinkProps {
  const valid = isLinkPath(path);
  const href = appLinkHref(source.pageUrl, path);
  return {
    ...(href === undefined ? {} : { href }),
    onClick(event) {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      if (!valid) {
        console.warn(
          `appLink: ${path} is not a path inside the app (it must start with /, with no . or .. segments, query or fragment).`,
        );
        return;
      }
      source.navigate(path);
    },
  };
}
