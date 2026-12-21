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

import { bold, cyan, dim, green } from "@std/fmt/colors";
import type {
  DataVersionsData,
  DataVersionsEvent,
} from "../../libswamp/data/versions.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { maxOf } from "../../domain/array_extrema.ts";

const CHECKSUM_LENGTH = 12;

function formatSize(bytes?: number): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function widest(cells: string[]): number {
  return maxOf(cells.map((cell) => cell.length)) ?? 0;
}

function formatDataVersions(data: DataVersionsData): string {
  const lines = [
    `${bold(cyan("Data:"))} ${bold(escapeControlCharacters(data.dataName))}`,
    `${bold(cyan("Behavior:"))} ${escapeControlCharacters(data.modelName)} ${
      dim(`(${escapeControlCharacters(data.modelType)})`)
    }`,
    "",
  ];

  const rows = data.versions.map((v) => ({
    version: `v${escapeControlCharacters(String(v.version))}`,
    latest: v.isLatest ? "latest" : "",
    size: formatSize(v.size),
    createdAt: escapeControlCharacters(v.createdAt),
    // sliced before escaping so an escape is never cut in half
    checksum: v.checksum === undefined
      ? ""
      : escapeControlCharacters(v.checksum.slice(0, CHECKSUM_LENGTH)),
  }));
  const versionWidth = widest(rows.map((r) => r.version));
  const latestWidth = widest(rows.map((r) => r.latest));
  const sizeWidth = widest(rows.map((r) => r.size));
  const createdAtWidth = widest(rows.map((r) => r.createdAt));

  for (const row of rows) {
    const cells = [bold(row.version.padEnd(versionWidth))];
    if (latestWidth > 0) {
      cells.push(
        row.latest === ""
          ? "".padEnd(latestWidth)
          : green(row.latest.padEnd(latestWidth)),
      );
    }
    if (sizeWidth > 0) cells.push(row.size.padStart(sizeWidth));
    cells.push(
      row.checksum === ""
        ? row.createdAt
        : `${row.createdAt.padEnd(createdAtWidth)}  ${dim(row.checksum)}`,
    );
    lines.push(`  ${cells.join("  ")}`);
  }

  lines.push("", `${data.total} ${data.total === 1 ? "version" : "versions"}`);
  return lines.join("\n");
}

class LogDataVersionsRenderer implements Renderer<DataVersionsEvent> {
  handlers(): EventHandlers<DataVersionsEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        writeOutput(formatDataVersions(e.data));
      },
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }
}

class JsonDataVersionsRenderer implements Renderer<DataVersionsEvent> {
  handlers(): EventHandlers<DataVersionsEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }
}

export function createDataVersionsRenderer(
  mode: OutputMode,
): Renderer<DataVersionsEvent> {
  switch (mode) {
    case "json":
      return new JsonDataVersionsRenderer();
    case "log":
      return new LogDataVersionsRenderer();
  }
}
