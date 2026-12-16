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

import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  MOBILE_MEDIA_QUERY,
  parseCollapsed,
  resolveEscape,
  SIDEBAR_COLLAPSED_KEY,
} from "../components/sidebar_state.ts";

export interface ShellChrome {
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  collapsed: boolean;
  toggleCollapsed: () => void;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  appClass: string;
}

/**
 * The sidebar's drawer and collapse state, and Escape: it closes the mobile
 * drawer first, then leaves the open detail.
 */
export function useShellChrome(
  { hasDetail, onLeaveDetail }: {
    hasDetail: boolean;
    onLeaveDetail: () => void;
  },
): ShellChrome {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);

  const toggleCollapsed = useCallback(() => {
    const next = !collapsed;
    writeCollapsed(next);
    setCollapsed(next);
  }, [collapsed]);

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const openDrawer = useCallback(() => setDrawerOpen(true), []);

  // Return focus to the menu button when the drawer closes, but only while
  // the mobile layout is showing it.
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const wasDrawerOpen = useRef(false);
  useEffect(() => {
    if (
      wasDrawerOpen.current && !drawerOpen &&
      globalThis.matchMedia(MOBILE_MEDIA_QUERY).matches
    ) {
      menuButtonRef.current?.focus();
    }
    wasDrawerOpen.current = drawerOpen;
  }, [drawerOpen]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const isMobile = globalThis.matchMedia(MOBILE_MEDIA_QUERY).matches;
      const action = resolveEscape(drawerOpen && isMobile, hasDetail);
      if (action === "close-drawer") {
        e.preventDefault();
        setDrawerOpen(false);
      } else if (action === "leave-detail") {
        e.preventDefault();
        onLeaveDetail();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [drawerOpen, hasDetail, onLeaveDetail]);

  const appClass = `app${drawerOpen ? " drawer-open" : ""}${
    collapsed ? " sidebar-collapsed" : ""
  }`;

  return {
    drawerOpen,
    openDrawer,
    closeDrawer,
    collapsed,
    toggleCollapsed,
    menuButtonRef,
    appClass,
  };
}

function readCollapsed(): boolean {
  try {
    return parseCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY));
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(value));
  } catch {
    // Storage blocked: the preference lasts for this page load only.
  }
}
