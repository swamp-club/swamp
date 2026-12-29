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

import type {
  CrossWorkspaceBehaviorResult,
  CrossWorkspaceSearchData,
  CrossWorkspaceSkipReason,
} from "../../libswamp/workspace/cross_workspace_search.ts";

// bounds the frame for an empty query over a large registry
export const START_SEARCH_RESULT_LIMIT = 500;
export const START_SEARCH_QUERY_MAX = 1024;
export const START_SEARCH_WORKSPACES_MAX = 256;

export interface StartBehaviorSearchResult {
  readonly workspace: { readonly name: string; readonly folder: string };
  readonly trusted: boolean;
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly typeVersion?: string;
  readonly description?: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly methods?: readonly string[];
  /** the methods the definition configures, names only, never arguments */
  readonly methodOverrides: readonly string[];
}

export interface StartBehaviorSearchReply {
  readonly query: string;
  readonly results: readonly StartBehaviorSearchResult[];
  /** results before the cap */
  readonly total: number;
  readonly scanned: readonly {
    readonly workspace: string;
    readonly brokenFiles: number;
    readonly matched: number;
  }[];
  readonly skipped: readonly {
    readonly workspace: string;
    readonly reason: CrossWorkspaceSkipReason;
    readonly limit?: { readonly name: string; readonly value: number };
  }[];
}

function toResult(
  result: CrossWorkspaceBehaviorResult,
): StartBehaviorSearchResult {
  return {
    workspace: {
      name: result.workspace.name,
      folder: result.workspace.folder,
    },
    trusted: result.trusted,
    id: result.id,
    name: result.name,
    type: result.type,
    ...(result.typeVersion !== undefined
      ? { typeVersion: result.typeVersion }
      : {}),
    ...(result.description !== undefined
      ? { description: result.description }
      : {}),
    tags: Object.fromEntries(Object.entries(result.tags)),
    ...(result.methods !== undefined ? { methods: [...result.methods] } : {}),
    methodOverrides: [...result.methodOverrides],
  };
}

export function toStartBehaviorSearchReply(
  data: CrossWorkspaceSearchData,
  limit = START_SEARCH_RESULT_LIMIT,
): StartBehaviorSearchReply {
  return {
    query: data.query,
    results: data.results.slice(0, limit).map(toResult),
    total: data.results.length,
    scanned: data.scanned.map((s) => ({
      workspace: s.workspace,
      brokenFiles: s.brokenFiles,
      matched: s.matched,
    })),
    skipped: data.skipped.map((s) => ({
      workspace: s.workspace,
      reason: s.reason,
      ...(s.limit !== undefined
        ? { limit: { name: s.limit.name, value: s.limit.value } }
        : {}),
    })),
  };
}
