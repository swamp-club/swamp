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

import type { AuditEvent } from "./useAuditStream.ts";

/** the requests that create, stop, start or remove a workspace */
export const WORKSPACE_LIFECYCLE_ACTIONS = [
  "workspace.create",
  "workspace.suspend",
  "workspace.resume",
  "workspace.delete",
] as const;

/** the workspace requests that change something; list and get are read on every poll, so they are left out */
export const WORKSPACE_ACTIVITY_ACTIONS = [
  ...WORKSPACE_LIFECYCLE_ACTIONS,
  "workspace.sign-in",
] as const;

/** how a sign-in to the root, or with a workspace's code, ended */
export const SIGN_IN_ACTIVITY_ACTIONS = [
  "auth.exchange.completed",
  "auth.exchange.denied",
  "auth.login.completed",
  "auth.login.denied",
  "auth.login.expired",
  "auth.sign_in_code.redeemed",
  "auth.sign_in_code.refused",
] as const;

export const ACTIVITY_ACTIONS: readonly string[] = [
  ...WORKSPACE_ACTIVITY_ACTIONS,
  ...SIGN_IN_ACTIVITY_ACTIONS,
];

export const ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** audit.query's own largest page */
export const ACTIVITY_PAGE_SIZE = 1000;
/** each page loads the whole window on the root, so the read stops here */
export const ACTIVITY_EVENT_CAP = 2000;

export interface ConsoleActivity {
  /** newest first */
  readonly events: readonly AuditEvent[];
  /** how many events the window holds, which is more than events past the cap */
  readonly total: number;
  /** the root read only part of the window, so total is a lower bound */
  readonly truncated: boolean;
  readonly since: string;
}

type Request = (
  type: string,
  payload?: Record<string, unknown>,
) => Promise<unknown>;

interface Page {
  readonly events: AuditEvent[];
  readonly cursor: string | undefined;
  readonly total: number | undefined;
  readonly truncated: boolean;
}

function isEvent(value: unknown): value is AuditEvent {
  if (typeof value !== "object" || value === null) return false;
  const { id, timestamp, action } = value as Record<string, unknown>;
  return typeof id === "string" && typeof timestamp === "string" &&
    typeof action === "string";
}

/** an entry it cannot read is dropped; a reply without events reads as an empty page */
export function parseActivityPage(payload: unknown): Page {
  const reply = (payload ?? {}) as Record<string, unknown>;
  const events = Array.isArray(reply.events)
    ? reply.events.filter(isEvent)
    : [];
  return {
    events,
    cursor: typeof reply.cursor === "string" && reply.cursor !== ""
      ? reply.cursor
      : undefined,
    total: typeof reply.total === "number" ? reply.total : undefined,
    truncated: reply.truncated === true,
  };
}

/** newest pages read back from the end of the window, so past the cap the newest events are kept */
export async function readConsoleActivity(
  request: Request,
  now: number,
): Promise<ConsoleActivity> {
  const since = new Date(now - ACTIVITY_WINDOW_MS).toISOString();
  const events: AuditEvent[] = [];
  let total = 0;
  let truncated = false;
  let cursor: string | undefined;
  do {
    const page = parseActivityPage(
      await request("audit.query", {
        actions: [...ACTIVITY_ACTIONS],
        since,
        limit: ACTIVITY_PAGE_SIZE,
        newest: true,
        ...(cursor === undefined ? {} : { cursor }),
      }),
    );
    for (let i = page.events.length - 1; i >= 0; i--) {
      events.push(page.events[i]);
    }
    total = page.total ?? events.length;
    truncated ||= page.truncated;
    cursor = page.cursor;
    // only readable events count toward the cap, so pages with none would never reach it
    if (page.events.length === 0) break;
  } while (cursor !== undefined && events.length < ACTIVITY_EVENT_CAP);
  const kept = events.slice(0, ACTIVITY_EVENT_CAP);
  return {
    events: kept,
    total: Math.max(total, kept.length),
    truncated,
    since,
  };
}
