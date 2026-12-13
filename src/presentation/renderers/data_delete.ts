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
  DataBatchDeleteEvent,
  DataDeleteEvent,
} from "../../libswamp/data/delete.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";

// only the lifecycle reservation reaches --json with its code; other errors stay as they were
function reservedCode(code: string): string | undefined {
  return code === "lifecycle_reserved" ? code : undefined;
}

class LogDataDeleteRenderer implements Renderer<DataDeleteEvent> {
  handlers(): EventHandlers<DataDeleteEvent> {
    const logger = getSwampLogger(["data", "delete"]);
    return {
      deleting: () => {},
      completed: (e) => {
        const data = e.data;
        if (data.version !== undefined) {
          logger
            .info`Deleted version ${data.version} of ${data.dataName} for ${data.modelName} (${data.modelType})`;
        } else {
          logger
            .info`Deleted ${data.versionsDeleted} version(s) of ${data.dataName} for ${data.modelName} (${data.modelType})`;
        }
      },
      error: (e) => {
        throw new UserError(e.error.message, reservedCode(e.error.code));
      },
    };
  }
}

class JsonDataDeleteRenderer implements Renderer<DataDeleteEvent> {
  handlers(): EventHandlers<DataDeleteEvent> {
    return {
      deleting: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message, reservedCode(e.error.code));
      },
    };
  }
}

export function createDataDeleteRenderer(
  mode: OutputMode,
): Renderer<DataDeleteEvent> {
  switch (mode) {
    case "json":
      return new JsonDataDeleteRenderer();
    case "log":
      return new LogDataDeleteRenderer();
  }
}

class LogDataBatchDeleteRenderer implements Renderer<DataBatchDeleteEvent> {
  handlers(): EventHandlers<DataBatchDeleteEvent> {
    const logger = getSwampLogger(["data", "delete"]);
    return {
      deleting: () => {},
      completed: (e) => {
        const data = e.data;
        if (data.dryRun) {
          logger
            .info`Would delete ${data.totalDeleted} data artifact(s) (${data.totalVersionsDeleted} version(s)) from ${data.modelName} (${data.modelType})`;
        } else {
          logger
            .info`Deleted ${data.totalDeleted} data artifact(s) (${data.totalVersionsDeleted} version(s)) from ${data.modelName} (${data.modelType})`;
        }
        if (data.failed.length > 0) {
          logger
            .warn`${data.failed.length} artifact(s) failed to delete`;
          for (const f of data.failed) {
            logger.warn`  ${f.dataName}: ${f.error}`;
          }
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class JsonDataBatchDeleteRenderer implements Renderer<DataBatchDeleteEvent> {
  handlers(): EventHandlers<DataBatchDeleteEvent> {
    return {
      deleting: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDataBatchDeleteRenderer(
  mode: OutputMode,
): Renderer<DataBatchDeleteEvent> {
  switch (mode) {
    case "json":
      return new JsonDataBatchDeleteRenderer();
    case "log":
      return new LogDataBatchDeleteRenderer();
  }
}

export function renderDataDeleteCancelled(mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify({ cancelled: true }, null, 2));
  } else {
    const logger = getSwampLogger(["data", "delete"]);
    logger.info("Delete cancelled.");
  }
}
