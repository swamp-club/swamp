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

import { bold, cyan, dim, yellow } from "@std/fmt/colors";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { ModelCreateEvent } from "../../libswamp/models/create.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import {
  formatMethodLines,
  formatRecord,
  formatSchemaAttributes,
} from "./model_get.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";

class LogModelCreateRenderer implements Renderer<ModelCreateEvent> {
  handlers(): EventHandlers<ModelCreateEvent> {
    return {
      creating: () => {},
      completed: (e) => {
        const data = e.data;
        const lines = [
          `${bold(cyan("Created:"))} ${bold(data.name)} ${
            dim(`(${data.type})`)
          }`,
          `${bold(cyan("Path:"))} ${data.path}`,
        ];

        if (data.version) {
          lines.push(`${bold(cyan("Version:"))} ${data.version}`);
        }

        if (data.tags) {
          lines.push("");
          lines.push(bold(cyan("Tags:")));
          for (const line of formatRecord(data.tags, "  ")) lines.push(line);
        }

        if (data.globalArguments) {
          const schemaAttrs = formatSchemaAttributes(
            data.globalArguments,
            "  ",
          );
          if (schemaAttrs.length > 0) {
            lines.push("");
            lines.push(bold(cyan("Global Arguments:")));
            lines.push(...schemaAttrs);
          }
        }

        if (data.missingGlobalArguments?.length) {
          lines.push("");
          lines.push(
            `${yellow("Warning:")} required global arguments not set: ${
              data.missingGlobalArguments.map(escapeControlCharacters).join(
                ", ",
              )
            }`,
          );
          lines.push(
            dim(
              "  Validation fails, and methods may receive them undefined, until they are set in the definition.",
            ),
          );
        }

        if (data.methods && data.methods.length > 0) {
          lines.push("");
          lines.push(bold(cyan("Methods:")));
          lines.push(...formatMethodLines(data.methods));
        }

        writeOutput(lines.join("\n"));
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

class JsonModelCreateRenderer implements Renderer<ModelCreateEvent> {
  handlers(): EventHandlers<ModelCreateEvent> {
    return {
      creating: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

export function createModelCreateRenderer(
  mode: OutputMode,
): Renderer<ModelCreateEvent> {
  switch (mode) {
    case "json":
      return new JsonModelCreateRenderer();
    case "log":
      return new LogModelCreateRenderer();
  }
}
