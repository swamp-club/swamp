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
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";
import {
  readSearchScopeWarnings,
  type SearchScopeWarning,
} from "../../domain/workspace/search_scope_warnings.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";

/** where the search ran: over `--server`, `--workspace` is refused, so it is no remedy */
export type SearchPlace = "local" | "server";

/** worded for the CLI */
export function searchScopeWarningText(
  warning: SearchScopeWarning,
  place: SearchPlace = "local",
): string {
  switch (warning.code) {
    case "undeclared_lifecycle_state":
      return `No lifecycle in ${
        place === "server" ? "the server's repo" : "this repo"
      } declares the state "${warning.state}", so no behavior can be in it`;
    case "adopt_left_out_auto":
      return `--adopt was not run for ${warning.count} ${
        warning.count === 1 ? "behavior" : "behaviors"
      } created by running a type, so a state shown with no record is the initial one`;
    case "types_not_installed":
      return `${
        place === "server" ? "The server's repo" : "This repo"
      } has behaviors created by running types that are not installed, so their states cannot be read and they are not listed: ${
        warning.types.join(", ")
      }`;
    case "contradictory_workspace_filters":
      return `${
        warning.workspaces.map((w) => `workspace:${w}`).join(" and ")
      } can't all match: a result belongs to one workspace. Keep one${
        place === "local"
          ? `, or drop the workspace: filters and pass ${
            warning.workspaces.map((w) => `--workspace ${w}`).join(" ")
          }`
          : ""
      }`;
    case "unknown_workspace":
      return warning.suggestion !== undefined
        ? `No registered workspace is named "${warning.workspace}"; did you mean "${warning.suggestion}"?`
        : `No registered workspace is named "${warning.workspace}"; run 'swamp workspace list' to see them`;
    case "workspace_not_searched": {
      if (warning.scope === "workspaces") {
        return `workspace:${warning.workspace} names a workspace this search left out; add --workspace ${warning.workspace}`;
      }
      const repo = place === "server" ? "the server's repo" : "this repo";
      const registered = warning.currentWorkspace !== undefined
        ? `${repo}, registered as "${warning.currentWorkspace}"`
        : `${repo}, which is not a registered workspace`;
      return place === "server"
        ? `workspace:${warning.workspace} only filters ${registered}`
        : `workspace:${warning.workspace} only filters ${registered}; use --workspace ${warning.workspace} to search that workspace`;
    }
    case "named_workspace_skipped":
      return `Workspace "${warning.workspace}" was named but not searched (${warning.reason})`;
    case "foreign_filter": {
      const command = warning.understoodBy === "workflow"
        ? "swamp workflow search"
        : "swamp behavior search";
      return `${warning.prefix} filters ${warning.understoodBy} search only, so "${warning.term}" was matched as text; try '${command}'`;
    }
  }
}

/** a serve reply's entries are read, not trusted: unknown or malformed ones are dropped */
export function searchScopeWarningsJson(
  warnings: unknown,
  place: SearchPlace = "local",
): Record<string, unknown>[] {
  return readSearchScopeWarnings(warnings).map((w) => ({
    ...w,
    message: searchScopeWarningText(w, place),
  }));
}

// a named skip is left out: the footer already lists it with its plain reason
export function searchScopeWarningLines(
  warnings: unknown,
  place: SearchPlace = "local",
): string[] {
  return readSearchScopeWarnings(warnings)
    .filter((w) => w.code !== "named_workspace_skipped")
    .map((w) => yellow(`Warning: ${esc(searchScopeWarningText(w, place))}`));
}

export function writeSearchScopeWarnings(
  warnings: unknown,
  place: SearchPlace = "local",
): void {
  for (const line of searchScopeWarningLines(warnings, place)) {
    writeOutput(line);
  }
}
