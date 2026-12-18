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
  ACTIVITY_WINDOW_MS,
  parseActivityPage,
  WORKSPACE_LIFECYCLE_ACTIONS,
} from "./host_console_activity.ts";
import type { AuditEvent } from "./useAuditStream.ts";

export const RECENT_REQUEST_COUNT = 5;
/** audit.query's own largest page */
export const DENIAL_PAGE_SIZE = 1000;
// a refusal's denial is written before the request's own response event
const DENIAL_LEAD_MS = 5000;

/** not_completed: it failed, and the denials read cannot tell a refusal from another failure */
export type RecentRequestResult =
  | { readonly kind: "allowed" }
  | { readonly kind: "refused"; readonly reason: string | null }
  | { readonly kind: "failed" }
  | { readonly kind: "not_completed" };

export interface RecentRequest {
  readonly id: string;
  readonly timestamp: string;
  readonly request: string;
  readonly workspace: string;
  readonly result: RecentRequestResult;
}

export interface RecentRequests {
  /** newest first */
  readonly requests: readonly RecentRequest[];
  readonly since: string;
}

type Request = (
  type: string,
  payload?: Record<string, unknown>,
) => Promise<unknown>;

/** fixed text keyed on the denial's code: no string from the audit log becomes a reason */
export function refusalReason(denial: AuditEvent): string | null {
  switch (denial.detail) {
    case "unauthorized": {
      const decision = denial.decision ?? {};
      if (decision.effect === "deny" && typeof decision.grantId === "string") {
        return "A grant denies it";
      }
      return denial.action === "admin" || denial.action === "write"
        ? `Needs ${denial.action} on this workspace`
        : "No grant allows it";
    }
    case "operator_workspace":
      return "Only a root admin may change a repo the host's user registered";
    case "no_principal":
      return "Not signed in";
    case "access_not_configured":
      return "The root had no access policy loaded";
    default:
      return null;
  }
}

// request ids are chosen by the client, so the denial must also fall in the request's own window
function isDenialOf(denial: AuditEvent, row: AuditEvent): boolean {
  const at = Date.parse(denial.timestamp);
  const end = Date.parse(row.timestamp);
  return denial.outcome === "denied" &&
    denial.resourceKind === "workspace" &&
    denial.requestId === row.requestId &&
    denial.principalId === row.principalId &&
    at <= end && at >= end - DENIAL_LEAD_MS;
}

interface Denials {
  readonly events: readonly AuditEvent[];
  /** every denial at or after this time was read; -Infinity when all were */
  readonly readFrom: number;
}

function covered(row: AuditEvent, denials: Denials): boolean {
  return denials.readFrom < Date.parse(row.timestamp) - DENIAL_LEAD_MS;
}

function resultOf(
  row: AuditEvent,
  denials: Denials | null,
): RecentRequestResult {
  if (row.outcome === "success") return { kind: "allowed" };
  if (denials === null) return { kind: "not_completed" };
  const denial = denials.events.find((d) => isDenialOf(d, row));
  if (denial !== undefined) {
    return { kind: "refused", reason: refusalReason(denial) };
  }
  return covered(row, denials) ? { kind: "failed" } : { kind: "not_completed" };
}

async function readDenials(
  request: Request,
  failed: readonly AuditEvent[],
): Promise<Denials | null> {
  let first = Infinity;
  let last = -Infinity;
  for (const row of failed) {
    const at = Date.parse(row.timestamp);
    if (Number.isNaN(at)) return null;
    first = Math.min(first, at);
    last = Math.max(last, at);
  }
  try {
    const page = parseActivityPage(
      await request("audit.query", {
        actions: ["write", "admin"],
        category: "access",
        outcome: "denied",
        since: new Date(first - DENIAL_LEAD_MS).toISOString(),
        until: new Date(last).toISOString(),
        limit: DENIAL_PAGE_SIZE,
        newest: true,
      }),
    );
    // a root that stopped reading early does not say where, so no row is known covered
    const readFrom = page.truncated
      ? Infinity
      : page.cursor === undefined
      ? -Infinity
      : Date.parse(page.events[0]?.timestamp ?? "");
    return {
      events: page.events,
      readFrom: Number.isNaN(readFrom) ? Infinity : readFrom,
    };
  } catch {
    // the rows still read; only the reason is missing
    return null;
  }
}

/** the newest lifecycle requests on the root, each joined to the denial that refused it */
export async function readRecentRequests(
  request: Request,
  now: number,
): Promise<RecentRequests> {
  const since = new Date(now - ACTIVITY_WINDOW_MS).toISOString();
  const page = parseActivityPage(
    await request("audit.query", {
      actions: [...WORKSPACE_LIFECYCLE_ACTIONS],
      since,
      limit: RECENT_REQUEST_COUNT,
      newest: true,
    }),
  );
  const rows = [...page.events].reverse().slice(0, RECENT_REQUEST_COUNT);
  const failed = rows.filter((e) => e.outcome !== "success");
  const denials = failed.length === 0
    ? null
    : await readDenials(request, failed);
  return {
    requests: rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      request: row.action,
      workspace: typeof row.resourceName === "string" ? row.resourceName : "",
      result: resultOf(row, denials),
    })),
    since,
  };
}
