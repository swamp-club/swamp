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

import { isDenied } from "./host_console_log.ts";
import {
  type ConsoleWorkspace,
  type ConsoleWorkspaceDetail,
  parseConsoleWorkspaceDetail,
} from "./host_console_workspaces.ts";

export interface DetailReaderDeps {
  /** `workspace.get` over the console's own connection */
  readonly read: (name: string) => Promise<unknown>;
  /** null clears what was shown */
  readonly onDetail: (detail: ConsoleWorkspaceDetail | null) => void;
}

export interface DetailReader {
  /** the selected workspace as the last list has it; null for none */
  show(
    workspace:
      | Pick<ConsoleWorkspace, "name" | "observedAt" | "changedAt">
      | null,
  ): void;
  stop(): void;
}

/** reads a workspace when it is chosen and when the list says it changed, and never again once refused */
export function startDetailReader(deps: DetailReaderDeps): DetailReader {
  let name: string | null = null;
  let stamp: string | null = null;
  let denied = false;
  // a reply for an earlier read, or an earlier choice, is dropped
  let latest = 0;
  return {
    show(workspace) {
      if ((workspace?.name ?? null) !== name) {
        name = workspace?.name ?? null;
        stamp = null;
        denied = false;
        latest++;
        deps.onDetail(null);
      }
      if (workspace === null || denied) return;
      const seen = JSON.stringify([workspace.observedAt, workspace.changedAt]);
      if (seen === stamp) return;
      stamp = seen;
      const read = ++latest;
      deps.read(workspace.name).then(
        (payload) => {
          if (read !== latest) return;
          const detail = parseConsoleWorkspaceDetail(payload);
          if (detail !== null) deps.onDetail(detail);
        },
        (error) => {
          if (read !== latest) return;
          denied = isDenied(error);
          // a grant taken away takes with it what the grant showed
          if (denied) deps.onDetail(null);
          // any other failure is tried again on the next list read
          else stamp = null;
        },
      );
    },
    stop() {
      latest++;
    },
  };
}
