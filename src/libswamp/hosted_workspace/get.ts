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

import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import {
  describeListedName,
  type HostedWorkspaceApprover,
  type HostedWorkspaceDeps,
  type HostedWorkspaceDetail,
  hostedWorkspaceErrorEvent,
  hostedWorkspaceNames,
  hostedWorkspaceNotFound,
} from "./deps.ts";

export type HostedWorkspaceGetData = HostedWorkspaceDetail;

export type HostedWorkspaceGetEvent =
  | { kind: "completed"; data: HostedWorkspaceGetData }
  | { kind: "error"; error: SwampError };

export async function* hostedWorkspaceGet(
  ctx: LibSwampContext,
  deps: HostedWorkspaceDeps,
  /** the request handler decides rootAdmin and approver; nothing here checks them */
  input: {
    name: string;
    rootAdmin?: boolean;
    approver?: HostedWorkspaceApprover;
  },
): AsyncIterable<HostedWorkspaceGetEvent> {
  yield* withGeneratorSpan(
    "swamp.hosted_workspace.get",
    {},
    (async function* () {
      try {
        const name = parseWorkspaceName(input.name);
        const names = await hostedWorkspaceNames(deps);
        if (!names.all.includes(name)) throw hostedWorkspaceNotFound(name);
        yield {
          kind: "completed" as const,
          data: await describeListedName(
            deps,
            names,
            name,
            input.rootAdmin === true,
            input.approver,
          ),
        };
      } catch (error) {
        yield hostedWorkspaceErrorEvent(ctx, error);
      }
    })(),
  );
}
