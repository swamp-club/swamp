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

import type { Principal } from "../../domain/access/principal.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import { listWorkflows } from "../../domain/workflows/workflow_listing.ts";
import {
  executionSearch,
  type ExecutionSearchCompleted,
  type ExecutionSearchDeps,
} from "../../libswamp/executions/search.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import type { ExecutionSearchPayload } from "../protocol.ts";
import { outputReadability, resolveModelNames } from "./model_handlers.ts";
import { canonicalResources } from "./resource_resolution.ts";
import {
  authorizeAnyOrReject,
  clientErrorDetails,
  type ConnectionContext,
  handlerLibSwampContext,
  LibSwampStreamError,
  resourceReadability,
  sanitizeErrorForClient,
  sendError,
  sendTraced,
} from "./shared.ts";

export async function handleExecutionSearch(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
  payload?: ExecutionSearchPayload,
): Promise<void> {
  if (
    !authorizeAnyOrReject(
      socket,
      requestId,
      principal,
      "read",
      ["workflow", "model"],
      ctx,
    )
  ) return;

  try {
    const { signal } = controller;
    const { workflowRepo, workflowRunRepo, outputRepo } = ctx.repoContext;
    const canonical = canonicalResources(ctx, signal);
    const deps: ExecutionSearchDeps = {
      workflows: {
        findAllWorkflows: () => listWorkflows(workflowRepo),
        runIndexOf: (id) =>
          workflowRunRepo.runIndexSnapshot(createWorkflowId(id)),
        isReadable: resourceReadability(
          (id: string, name: string) => canonical.workflowOwners(id, name),
          socket,
          principal,
          "read",
          ctx,
        ),
      },
      directRuns: (sinceMs) => outputRepo.directRuns.read(signal, sinceMs),
      resolveModelNames: (keys) => resolveModelNames(canonical, keys, signal),
      definitionNameById: (id) => canonical.anyModelName(id),
      ...(ctx.authConfig.mode === "none"
        ? {}
        : { isReadable: outputReadability(canonical, socket, principal, ctx) }),
    };

    let completed: ExecutionSearchCompleted | undefined;
    await consumeStream(
      executionSearch(handlerLibSwampContext(ctx), deps, payload ?? {}),
      {
        resolving: () => {},
        completed: (e) => {
          completed = e;
        },
        error: (e) => {
          throw new LibSwampStreamError(e.error);
        },
      },
    );
    if (signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    if (!completed) {
      throw new Error("The execution search completed without data");
    }
    const { kind: _kind, ...reply } = completed;
    await sendTraced(socket, {
      type: "execution.search",
      id: requestId,
      payload: reply,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    sendError(
      socket,
      requestId,
      "execution_search_failed",
      sanitizeErrorForClient(error),
      clientErrorDetails(error),
    );
  }
}
