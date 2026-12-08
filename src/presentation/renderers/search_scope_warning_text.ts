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

import { yellow } from "@std/fmt/colors";
import type { SearchScopeWarning } from "../../domain/workspace/search_scope_warnings.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";

/** worded for the CLI, whose remedy is the --workspace flag */
export function searchScopeWarningText(warning: SearchScopeWarning): string {
  switch (warning.code) {
    case "contradictory_workspace_filters":
      return `${
        warning.workspaces.map((w) => `workspace:${w}`).join(" and ")
      } can never all hold, so nothing matches: a result is in one workspace`;
    case "unknown_workspace":
      return warning.suggestion !== undefined
        ? `No registered workspace is named "${warning.workspace}"; did you mean "${warning.suggestion}"?`
        : `No registered workspace is named "${warning.workspace}"; run 'swamp workspace list' to see them`;
    case "workspace_not_searched":
      if (warning.scope === "workspaces") {
        return `workspace:${warning.workspace} names a workspace this search left out; add --workspace ${warning.workspace}`;
      }
      return warning.currentWorkspace !== undefined
        ? `workspace:${warning.workspace} only filters this repo, registered as "${warning.currentWorkspace}"; use --workspace ${warning.workspace} to search that workspace`
        : `workspace:${warning.workspace} only filters this repo, which is not a registered workspace; use --workspace ${warning.workspace} to search that workspace`;
    case "named_workspace_skipped":
      return `Workspace "${warning.workspace}" was named but not searched (${warning.reason})`;
    case "foreign_filter":
      return `${warning.prefix} filters ${warning.understoodBy} search only, so "${warning.term}" was matched as text`;
  }
}

/** absent from an older serve's reply, which reads as no warnings */
export function searchScopeWarningsJson(
  warnings: readonly SearchScopeWarning[] | undefined,
): Record<string, unknown>[] {
  return (warnings ?? []).map((w) => ({
    ...w,
    message: searchScopeWarningText(w),
  }));
}

export function searchScopeWarningLines(
  warnings: readonly SearchScopeWarning[] | undefined,
): string[] {
  return (warnings ?? []).map((w) =>
    yellow(`Warning: ${esc(searchScopeWarningText(w))}`)
  );
}

export function writeSearchScopeWarnings(
  warnings: readonly SearchScopeWarning[] | undefined,
): void {
  for (const line of searchScopeWarningLines(warnings)) writeOutput(line);
}
