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

import { dim } from "@std/fmt/colors";
import type { DataGetData, DataGetEvent } from "../../libswamp/data/get.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import {
  prettyJsonChunks,
  type Sink,
  withNewline,
  writeJsonValue,
  writeTextChunks,
} from "../output/json_stream.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import {
  getSwampLogger,
  writeOutput,
} from "../../infrastructure/logging/logger.ts";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import {
  type ContentRef,
  ContentRefError,
  readRef,
} from "../../domain/data/log_content_ref.ts";

// JSON.stringify leaves DEL and C1 raw
function* escapedChunks(chunks: Iterable<string>): Generator<string> {
  for (const chunk of chunks) yield escapeControlCharactersInText(chunk);
}

function formatSize(bytes?: number): string {
  if (bytes === undefined) return "unknown";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function refOf(tags: Record<string, string>): ContentRef | undefined {
  try {
    return readRef(tags);
  } catch (error) {
    if (error instanceof ContentRefError) return undefined;
    throw error;
  }
}

function contentSize(data: DataGetData): string {
  if (data.logicalSize === undefined) return formatSize(data.size);
  const ref = refOf(data.tags);
  const source = ref === undefined
    ? ""
    : `; stdout read from ${escapeControlCharacters(ref.name)} v${ref.version}`;
  return `${formatSize(data.logicalSize)} ${
    dim(`(stored ${formatSize(data.size)}${source})`)
  }`;
}

export interface DataGetRenderOptions {
  /**
   * Target arguments (` --server …` / ` --repo-dir …`) appended to every
   * printed query, so a pasted query reaches the same server or repository
   * as the read; see `formatCommandTarget`.
   */
  commandTarget?: string;
  /** receives the JSON document, or in log mode only JSON content; stdout when unset */
  sink?: Sink;
}

export function withCommandTarget(
  data: DataGetData,
  commandTarget: string | undefined,
): DataGetData {
  if (!commandTarget) return data;
  const queries = [
    data.replacementQuery,
    data.latestRunQuery,
    ...(data.alternatives ?? []).map((alt) => alt.replacementQuery),
  ].filter((query): query is string => query !== undefined);
  if (queries.length === 0) return data;
  // Longest first, so a query that prefixes another never matches inside it.
  const pattern = new RegExp(
    [...new Set(queries)]
      .sort((a, b) => b.length - a.length)
      .map((query) => query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|"),
    "g",
  );
  const retarget = (text: string) =>
    text.replace(pattern, (query) => `${query}${commandTarget}`);
  return {
    ...data,
    replacementQuery: data.replacementQuery &&
      retarget(data.replacementQuery),
    latestRunQuery: data.latestRunQuery && retarget(data.latestRunQuery),
    warnings: data.warnings?.map(retarget),
    alternatives: data.alternatives?.map((alt) => ({
      ...alt,
      replacementQuery: alt.replacementQuery && retarget(alt.replacementQuery),
    })),
  };
}

class LogDataGetRenderer implements Renderer<DataGetEvent> {
  constructor(private readonly options: DataGetRenderOptions = {}) {}

  handlers(): EventHandlers<DataGetEvent> {
    const logger = getSwampLogger(["data", "get"]);
    return {
      resolving: () => {},
      completed: async (e) => {
        const data = withCommandTarget(e.data, this.options.commandTarget);
        for (const warning of data.warnings ?? []) {
          // Braces escaped so a name containing {…} is printed, not read as
          // a LogTape placeholder; a tagged template would quote the text.
          logger.warn(
            escapeControlCharacters(warning).replaceAll("{", "{{").replaceAll(
              "}",
              "}}",
            ),
          );
        }
        writeOutput(
          `Data: ${escapeControlCharacters(data.name)} (v${
            escapeControlCharacters(String(data.version))
          })`,
        );
        writeOutput(
          `Behavior: ${escapeControlCharacters(data.modelName)} (${
            escapeControlCharacters(data.modelType)
          })`,
        );
        writeOutput(
          `Content: ${escapeControlCharacters(data.contentType)}, ${
            contentSize(data)
          }`,
        );
        writeOutput(
          `Lifetime: ${escapeControlCharacters(data.lifetime)} | GC: ${
            escapeControlCharacters(String(data.garbageCollection))
          }`,
        );

        const tagEntries = Object.entries(data.tags);
        if (tagEntries.length > 0) {
          const tagStr = tagEntries.map(([k, v]) =>
            `${escapeControlCharacters(k)}=${escapeControlCharacters(v)}`
          ).join(", ");
          writeOutput(`Tags: ${tagStr}`);
        }

        writeOutput(
          `Owner: ${escapeControlCharacters(data.ownerDefinition.ownerType)} (${
            escapeControlCharacters(data.ownerDefinition.ownerRef)
          })`,
        );
        writeOutput(`Created: ${escapeControlCharacters(data.createdAt)}`);
        writeOutput(`Path: ${escapeControlCharacters(data.contentPath)}`);

        if (data.content !== undefined) {
          writeOutput("");
          if (data.contentEncoding === "base64") {
            const size = formatSize(data.logicalSize ?? data.size);
            writeOutput(
              dim(
                `(binary data, ${size} — use --json to get it base64-encoded)`,
              ),
            );
          } else if (data.contentType === "application/json") {
            let parsed: unknown;
            try {
              parsed = JSON.parse(data.content);
            } catch {
              writeOutput(escapeControlCharactersInText(data.content));
              return;
            }
            // in pieces: indented, the document can pass V8's string limit
            await writeTextChunks(
              withNewline(escapedChunks(prettyJsonChunks(parsed))),
              this.options.sink,
            );
          } else {
            writeOutput(escapeControlCharactersInText(data.content));
          }
        }
      },
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    };
  }
}

class JsonDataGetRenderer implements Renderer<DataGetEvent> {
  constructor(private readonly options: DataGetRenderOptions = {}) {}

  handlers(): EventHandlers<DataGetEvent> {
    return {
      resolving: () => {},
      completed: async (e) => {
        const data = withCommandTarget(e.data, this.options.commandTarget);
        const jsonOutput: Record<string, unknown> = { ...data };
        if (
          data.content && data.contentType === "application/json" &&
          data.contentEncoding !== "base64"
        ) {
          try {
            jsonOutput.content = JSON.parse(data.content);
          } catch {
            // Leave as string if not valid JSON
          }
        }
        await writeJsonValue(jsonOutput, this.options.sink);
      },
      error: (e) => {
        throw userErrorFromSwampError(e.error);
      },
    };
  }
}

export function createDataGetRenderer(
  mode: OutputMode,
  options: DataGetRenderOptions = {},
): Renderer<DataGetEvent> {
  switch (mode) {
    case "json":
      return new JsonDataGetRenderer(options);
    case "log":
      return new LogDataGetRenderer(options);
  }
}

export async function renderDataGet(
  data: DataGetData,
  mode: OutputMode,
  options: DataGetRenderOptions = {},
): Promise<void> {
  const renderer = createDataGetRenderer(mode, options);
  const handlers = renderer.handlers();
  await handlers.completed({ kind: "completed", data });
}
