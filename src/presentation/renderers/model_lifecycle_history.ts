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
import type {
  LifecycleHistoryRecord,
  ModelLifecycleHistoryEvent,
} from "../../libswamp/models/lifecycle_history.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";

function refused(e: { error: { message: string; code: string } }): never {
  throw new UserError(e.error.message, e.error.code);
}

function recordLine(record: LifecycleHistoryRecord): string {
  const version = bold(`v${record.version}`);
  if ("unreadable" in record) {
    return `  ${version} ${yellow("this version could not be read")}`;
  }
  const from = record.previousState === null
    ? dim("unknown")
    : esc(record.previousState);
  const how = record.setByHand
    ? dim("set by hand")
    : `by ${esc(record.method ?? "")}`;
  const notes = [
    ...(record.limited ? ["limit reached"] : []),
    ...(record.chain
      ? [`trigger chain ${esc(record.chain.id)} depth ${record.chain.depth}`]
      : []),
  ];
  return `  ${version} ${dim(esc(record.transitionedAt))} ${from} → ${
    bold(esc(record.state))
  } ${how}${notes.length > 0 ? ` ${dim(`(${notes.join("; ")})`)}` : ""}`;
}

class LogModelLifecycleHistoryRenderer
  implements Renderer<ModelLifecycleHistoryEvent> {
  handlers(): EventHandlers<ModelLifecycleHistoryEvent> {
    return {
      reading: () => {},
      completed: (e) => {
        const data = e.data;
        const lines = [
          `${bold(cyan("Lifecycle history:"))} ${bold(esc(data.modelName))} ${
            dim(`(${esc(data.modelType)})`)
          }`,
        ];
        if (data.records.length === 0) {
          lines.push(`  ${dim("No transitions recorded.")}`);
        }
        for (const record of data.records) lines.push(recordLine(record));
        if (data.nextBefore !== undefined) {
          lines.push(
            dim(`  Older transitions: --before ${data.nextBefore}`),
          );
        }
        writeOutput(lines.join("\n"));
      },
      error: refused,
    };
  }
}

class JsonModelLifecycleHistoryRenderer
  implements Renderer<ModelLifecycleHistoryEvent> {
  handlers(): EventHandlers<ModelLifecycleHistoryEvent> {
    return {
      reading: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: refused,
    };
  }
}

export function createModelLifecycleHistoryRenderer(
  mode: OutputMode,
): Renderer<ModelLifecycleHistoryEvent> {
  switch (mode) {
    case "json":
      return new JsonModelLifecycleHistoryRenderer();
    case "log":
      return new LogModelLifecycleHistoryRenderer();
  }
}
