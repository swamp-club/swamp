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

import { RequestError } from "../../client/stream.ts";
import { behaviorNoun } from "../../lib/behavior_labels.ts";

/** a copy of the reply limits in core's `src/serve/start/start_behavior_search.ts` */
export const SEARCH_QUERY_MAX = 1024;

/** a copy of `CrossWorkspaceSkipReason` in core's libswamp */
export type SearchSkipReason =
  | "missing"
  | "not_a_repo"
  | "managed_config"
  | "unreadable"
  | "too_large"
  | "timed_out";

/** a copy of `StartBehaviorSearchResult` in core's `start_behavior_search.ts` */
export interface SearchResult {
  readonly workspace: { readonly name: string; readonly folder: string };
  readonly trusted: boolean;
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly typeVersion?: string;
  readonly description?: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly methods?: readonly string[];
  /** the methods the definition configures, names only */
  readonly methodOverrides: readonly string[];
}

/** a copy of `StartBehaviorSearchReply` in core's `start_behavior_search.ts` */
export interface SearchReply {
  readonly query: string;
  readonly results: readonly SearchResult[];
  readonly total: number;
  readonly scanned: readonly {
    readonly workspace: string;
    readonly brokenFiles: number;
    readonly matched: number;
  }[];
  readonly skipped: readonly {
    readonly workspace: string;
    readonly reason: SearchSkipReason;
    readonly limit?: { readonly name: string; readonly value: number };
  }[];
}

export interface SearchPayload {
  query: string;
  workspaces?: string[];
}

/** An empty pick searches every registered workspace. */
export function searchPayload(query: string, workspace: string): SearchPayload {
  const trimmed = query.trim();
  return workspace === ""
    ? { query: trimmed }
    : { query: trimmed, workspaces: [workspace] };
}

export interface ResultGroup {
  workspace: string;
  folder: string;
  trusted: boolean;
  results: SearchResult[];
}

/** Workspaces in the order the server first returns them. */
export function groupByWorkspace(
  results: readonly SearchResult[],
): ResultGroup[] {
  const groups = new Map<string, ResultGroup>();
  for (const result of results) {
    const name = result.workspace.name;
    let group = groups.get(name);
    if (group === undefined) {
      group = {
        workspace: name,
        folder: result.workspace.folder,
        trusted: result.trusted,
        results: [],
      };
      groups.set(name, group);
    }
    group.results.push(result);
  }
  return [...groups.values()];
}

// Kept word for word with the CLI's cross-workspace search footer.
const SKIP_REASON_TEXT = {
  missing: "folder not found",
  not_a_repo: "not a swamp repo",
  managed_config: "uses a managed datastore config (not searched yet)",
  unreadable: "folder could not be read",
  too_large: "over a scan limit",
  timed_out: "scan timed out",
} satisfies Record<SearchSkipReason, string>;

export function skipReasonText(skip: SearchReply["skipped"][number]): string {
  if (skip.reason === "too_large" && skip.limit !== undefined) {
    return `over the ${skip.limit.name} scan limit (${skip.limit.value})`;
  }
  return SKIP_REASON_TEXT[skip.reason] ?? "skipped";
}

export function skippedLines(reply: SearchReply): string[] {
  return reply.skipped.map((s) => `${s.workspace}: ${skipReasonText(s)}`);
}

export function brokenFileLines(reply: SearchReply): string[] {
  return reply.scanned.filter((s) => s.brokenFiles > 0).map((s) =>
    `${s.workspace}: ${s.brokenFiles}`
  );
}

export function truncationLine(reply: SearchReply): string | null {
  const shown = reply.results.length;
  if (reply.total <= shown) return null;
  return `Showing the first ${shown} results. ${
    reply.total - shown
  } more were left out: narrow the search.`;
}

export function resultCountLine(reply: SearchReply): string {
  const workspaces = reply.scanned.filter((s) => s.matched > 0).length;
  return `${reply.total} ${behaviorNoun(reply.total)} in ${workspaces} ${
    workspaces === 1 ? "workspace" : "workspaces"
  }`;
}

/** A newer search on the socket replaced this one: not an error to show. */
export function isCancelledSearch(error: unknown): boolean {
  return error instanceof RequestError && error.code === "cancelled";
}

/**
 * `start.workspace.choose` creates a workspace it can't find, so a result
 * opens only a workspace the screen still lists.
 */
export function canOpenWorkspace(
  name: string,
  registered: readonly string[],
): boolean {
  return registered.includes(name);
}

/** The tabs belong to the workspace list, never to first run or a form over it. */
export function showSearchTabs(
  view: {
    listLoaded: boolean;
    workspaces: number;
    firstRun: boolean;
    formOpen: boolean;
    pastOpen: boolean;
  },
): boolean {
  return view.listLoaded && view.workspaces > 0 && !view.firstRun &&
    !view.formOpen && !view.pastOpen;
}

/** Only the newest request's reply is used, and none while detached. */
export class LatestRequest {
  #current = 0;
  #attached = true;

  next(): number {
    return ++this.#current;
  }

  isLatest(token: number): boolean {
    return this.#attached && token === this.#current;
  }

  // Effects attach on setup and detach on cleanup: StrictMode runs a cleanup
  // and a second setup on one instance, so detaching must not be final.
  attach(): void {
    this.#attached = true;
  }

  detach(): void {
    this.#attached = false;
  }
}
