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

import type { AuditQueryResponse } from "../../serve/protocol.ts";

type AuditEventRecord = Record<string, unknown>;

/** where the history starts: the newest page, or the page after an explicit cursor */
export type FollowStart = { readonly newest: true } | {
  readonly cursor: string;
};

export interface FollowSubscription {
  readonly events: AsyncIterable<AuditEventRecord>;
  close(): void;
}

export interface FollowRenderer {
  history(events: readonly AuditEventRecord[]): void;
  truncated(): void;
  olderServe(): void;
  live(event: AuditEventRecord): void;
}

export interface FollowAuditLogOptions {
  /** resolves once serve has acknowledged the subscription */
  readonly openSubscription: () => Promise<FollowSubscription>;
  readonly query: (start: FollowStart) => Promise<AuditQueryResponse>;
  readonly render: FollowRenderer;
  readonly signal: AbortSignal;
  readonly cursor?: string;
}

/**
 * a serve that predates newest ignores it and its cursor is the page's last event, not its first;
 * a one-event page cannot tell the two apart, so it counts as current
 */
function pagesForward({ events, cursor }: AuditQueryResponse): boolean {
  return events.length > 1 && cursor !== undefined &&
    cursor === events.at(-1)?.id;
}

/**
 * subscribes before it reads, so an event written after the read is still
 * streamed; an event in both is printed once. An abort at any point ends it
 * quietly, as Ctrl+C on the stream always has.
 */
export async function followAuditLog(
  options: FollowAuditLogOptions,
): Promise<void> {
  const { render, signal } = options;
  let subscription: FollowSubscription;
  try {
    subscription = await options.openSubscription();
  } catch (error) {
    if (signal.aborted) return;
    throw error;
  }
  try {
    const start: FollowStart = options.cursor === undefined
      ? { newest: true }
      : { cursor: options.cursor };
    let reply: AuditQueryResponse;
    try {
      reply = await options.query(start);
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    render.history(reply.events);
    if (reply.truncated) render.truncated();
    if ("newest" in start && pagesForward(reply)) render.olderServe();
    const shown = new Set(
      reply.events.map((event) => event.id).filter((id) =>
        typeof id === "string"
      ),
    );
    for await (const event of subscription.events) {
      if (typeof event.id === "string" && shown.has(event.id)) continue;
      render.live(event);
    }
  } finally {
    subscription.close();
  }
}
