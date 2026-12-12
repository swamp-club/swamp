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

import { bold, cyan, dim } from "@std/fmt/colors";
import type { ModelLifecycleSetEvent } from "../../libswamp/models/lifecycle_set.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";

function refused(e: { error: { message: string; code: string } }): never {
  throw new UserError(e.error.message, e.error.code);
}

class LogModelLifecycleSetRenderer implements Renderer<ModelLifecycleSetEvent> {
  handlers(): EventHandlers<ModelLifecycleSetEvent> {
    return {
      setting: () => {},
      completed: (e) => {
        const data = e.data;
        const lines = [
          `${bold(cyan("Lifecycle set:"))} ${bold(esc(data.modelName))} ${
            dim(`(${esc(data.modelType)})`)
          }`,
          `  ${bold(cyan("State:"))} ${
            data.previousState === null
              ? dim("unknown")
              : esc(data.previousState)
          } → ${bold(esc(data.state))}`,
        ];
        if (data.settledRunId !== undefined) {
          lines.push(
            `  ${bold(cyan("Cleared:"))} the lost transition of run ${
              esc(data.settledRunId)
            }`,
          );
        }
        if (data.clearedUnreadableIntent) {
          lines.push(
            `  ${
              bold(cyan("Cleared:"))
            } a lifecycle intent that could not be read`,
          );
        }
        writeOutput(lines.join("\n"));
      },
      error: refused,
    };
  }
}

class JsonModelLifecycleSetRenderer
  implements Renderer<ModelLifecycleSetEvent> {
  handlers(): EventHandlers<ModelLifecycleSetEvent> {
    return {
      setting: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: refused,
    };
  }
}

export function createModelLifecycleSetRenderer(
  mode: OutputMode,
): Renderer<ModelLifecycleSetEvent> {
  switch (mode) {
    case "json":
      return new JsonModelLifecycleSetRenderer();
    case "log":
      return new LogModelLifecycleSetRenderer();
  }
}
