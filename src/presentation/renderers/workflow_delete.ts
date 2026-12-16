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

import type { EventHandlers } from "../../libswamp/stream.ts";
import type { WorkflowDeleteEvent } from "../../libswamp/workflows/delete.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

class LogWorkflowDeleteRenderer implements Renderer<WorkflowDeleteEvent> {
  handlers(): EventHandlers<WorkflowDeleteEvent> {
    const logger = getSwampLogger(["workflow", "delete"]);
    return {
      deleting: () => {},
      runs_deleted: (e) => {
        logger.info("Deleted {deleted} of {total} runs", {
          deleted: e.deleted,
          total: e.total,
        });
      },
      completed: (e) => {
        logger.info("Deleted workflow: {name}", { name: e.data.name });
        if (e.data.runsDeleted > 0) {
          logger.info("Runs deleted: {runsDeleted}", {
            runsDeleted: e.data.runsDeleted,
          });
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonWorkflowDeleteRenderer implements Renderer<WorkflowDeleteEvent> {
  handlers(): EventHandlers<WorkflowDeleteEvent> {
    return {
      deleting: () => {},
      runs_deleted: () => {},
      completed: (e) => {
        const output = {
          deleted: {
            id: e.data.id,
            name: e.data.name,
            workflowPath: e.data.workflowPath,
          },
          runsDeleted: e.data.runsDeleted,
        };
        console.log(JSON.stringify(output, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createWorkflowDeleteRenderer(
  mode: OutputMode,
): Renderer<WorkflowDeleteEvent> {
  switch (mode) {
    case "json":
      return new JsonWorkflowDeleteRenderer();
    case "log":
      return new LogWorkflowDeleteRenderer();
  }
}

export function renderWorkflowDeleteCancelled(mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify({ cancelled: true }, null, 2));
  } else {
    const logger = getSwampLogger(["workflow", "delete"]);
    logger.info("Deletion cancelled.");
  }
}
