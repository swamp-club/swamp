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

import { bold, cyan, dim, green, red } from "@std/fmt/colors";
import type { ModelLifecycleCheckEvent } from "../../libswamp/models/lifecycle_check.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";

function refused(e: { error: { message: string; code: string } }): never {
  throw new UserError(e.error.message, e.error.code);
}

const CONDITION_RESULT = {
  met: "true",
  not_met: "false",
  failed: "could not be evaluated",
  skipped: "not checked",
} as const;

class LogModelLifecycleCheckRenderer
  implements Renderer<ModelLifecycleCheckEvent> {
  handlers(): EventHandlers<ModelLifecycleCheckEvent> {
    return {
      checking: () => {},
      completed: (e) => {
        const data = e.data;
        const lines = [
          `${bold(cyan("Lifecycle check:"))} ${bold(esc(data.method))} on ${
            bold(esc(data.modelName))
          } ${dim(`(${esc(data.modelType)})`)}`,
          `  ${bold(cyan("State:"))} ${
            data.state === null ? dim("unknown") : esc(data.state)
          }`,
        ];
        if (data.condition !== undefined) {
          lines.push(
            `  ${bold(cyan("Condition:"))} ${esc(data.condition.when)} ${
              dim(CONDITION_RESULT[data.condition.result])
            }`,
          );
        }
        if (data.allowed) {
          const to = data.to === undefined
            ? "keeps the state"
            : `\u2192 ${esc(data.to)}${
              data.limited ? " (its limit is used up)" : ""
            }`;
          lines.push(`  ${bold(green("Would run:"))} ${to}`);
        } else {
          lines.push(
            `  ${bold(red("Would be refused:"))} ${esc(data.message ?? "")} ${
              dim(`(${esc(data.code ?? "")})`)
            }`,
          );
        }
        lines.push(
          dim("  A snapshot: the gate decides again when the method runs."),
        );
        writeOutput(lines.join("\n"));
      },
      error: refused,
    };
  }
}

class JsonModelLifecycleCheckRenderer
  implements Renderer<ModelLifecycleCheckEvent> {
  handlers(): EventHandlers<ModelLifecycleCheckEvent> {
    return {
      checking: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: refused,
    };
  }
}

export function createModelLifecycleCheckRenderer(
  mode: OutputMode,
): Renderer<ModelLifecycleCheckEvent> {
  switch (mode) {
    case "json":
      return new JsonModelLifecycleCheckRenderer();
    case "log":
      return new LogModelLifecycleCheckRenderer();
  }
}
