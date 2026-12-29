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

import { bold, cyan, dim, red, yellow } from "@std/fmt/colors";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { MethodDescribeData } from "../../libswamp/types/schema_helpers.ts";
import type { ModelGetData, ModelGetEvent } from "../../libswamp/models/get.ts";
import {
  describeLifecycleSelect,
  type LifecycleView,
} from "../../domain/models/lifecycle.ts";
import type { SwampError } from "../../libswamp/errors.ts";
import type { Renderer } from "../renderer.ts";
import { formatLifecycleGraph } from "./type_describe.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import {
  escapeControlCharacters as esc,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import {
  type CommandSurface,
  DEFAULT_COMMAND_SURFACE,
  surfaceNoun,
} from "../command_surface.ts";

interface JsonSchemaProperty {
  type?: string | string[];
  enum?: string[];
  description?: string;
  /** set by `.meta({ data: true })`: a value for it is never evaluated */
  data?: boolean;
}

interface JsonSchemaObject {
  type?: string | string[];
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export function formatSchemaType(
  type: string | string[] | undefined,
): string | undefined {
  if (type === undefined) return undefined;
  // schemas come from extension code
  if (Array.isArray(type)) {
    return type.map(esc).join(" | ");
  }
  return esc(type);
}

export function formatSchemaAttributes(
  schema: object,
  indent: string,
): string[] {
  const s = schema as JsonSchemaObject & { $error?: string; message?: string };
  if (s.$error) {
    return [
      `${indent}${yellow("⚠")} ${dim(esc(s.message ?? "Schema unavailable"))}`,
    ];
  }
  if (!s.properties) return [];

  const required = new Set(s.required ?? []);
  return Object.entries(s.properties).map(([name, prop]) => {
    const parts = [esc(name)];
    const formatted = formatSchemaType(prop.type);
    if (formatted) parts.push(dim(`(${formatted})`));
    if (prop.enum) {
      parts.push(dim(`[${prop.enum.map((v) => esc(String(v))).join(", ")}]`));
    }
    if (required.has(name)) parts.push(dim("*required"));
    if (prop.data === true) parts.push(dim("data"));
    return `${indent}${parts.join(" ")}`;
  });
}

export function formatMethodKind(method: MethodDescribeData): string {
  if (!method.kind) return "";
  const kind = esc(method.kind);
  const label = method.kindSource === "inferred" ? `${kind}, inferred` : kind;
  return ` ${dim(`(${label})`)}`;
}

export function formatMethodLines(methods: MethodDescribeData[]): string[] {
  const lines: string[] = [];
  for (const method of methods) {
    lines.push(
      `  ${bold(cyan(esc(method.name)))}${formatMethodKind(method)} ${
        dim("-")
      } ${escapeControlCharactersInText(method.description)}`,
    );

    const methodAttrs = formatSchemaAttributes(
      method.arguments,
      "      ",
    );
    if (methodAttrs.length > 0) {
      lines.push(`    ${cyan("Inputs:")}`);
      lines.push(...methodAttrs);
    }
  }
  return lines;
}

export function formatRecord(
  record: Record<string, unknown>,
  indent: string,
): string[] {
  // JSON.stringify leaves DEL and C1 characters as they are
  return Object.entries(record).map(([key, value]) =>
    `${indent}${esc(key)}: ${
      dim(
        esc(
          value !== null && typeof value === "object"
            ? JSON.stringify(value)
            : String(value),
        ),
      )
    }`
  );
}

class LogModelGetRenderer implements Renderer<ModelGetEvent> {
  constructor(private readonly surface: CommandSurface) {}

  handlers(): EventHandlers<ModelGetEvent> {
    const noun = surfaceNoun(this.surface);
    return {
      resolving: () => {},
      completed: (e) => {
        const data = e.data;
        const lines = [
          `${bold(cyan("Name:"))} ${bold(esc(data.name))} ${
            dim(`(${esc(data.type)})`)
          }`,
        ];

        if (data.description) {
          lines.push(
            `${bold(cyan("Description:"))} ${
              escapeControlCharactersInText(data.description)
            }`,
          );
        }

        lines.push(
          `${bold(cyan("ID:"))} ${dim(esc(data.id))}`,
          `${bold(cyan("Version:"))} ${data.version}`,
        );

        if (data.autoCreated) {
          lines.push(`${bold(cyan("Auto-created:"))} ${dim("yes")}`);
        }

        const tagEntries = Object.entries(data.tags);
        if (tagEntries.length > 0) {
          lines.push("");
          lines.push(bold(cyan("Tags:")));
          lines.push(...formatRecord(data.tags, "  "));
        }

        const attrEntries = Object.entries(data.globalArguments);
        if (attrEntries.length > 0) {
          lines.push("");
          lines.push(bold(cyan("Global Arguments:")));
          lines.push(...formatRecord(data.globalArguments, "  "));
        }

        if (data.typeVersion || data.currentTypeVersion) {
          lines.push("");
          lines.push(
            bold(cyan("Type Version:")) +
              ` ${
                data.typeVersion ? esc(data.typeVersion) : dim("not recorded")
              }`,
          );
          // Only worth showing when it differs — otherwise it is noise.
          if (
            data.currentTypeVersion &&
            data.currentTypeVersion !== data.typeVersion
          ) {
            lines.push(
              bold(cyan("Current Type Version:")) +
                ` ${esc(data.currentTypeVersion)}`,
            );
          }
          if (data.staleness === "upgradable") {
            lines.push(
              yellow(
                `  This instance is behind its ${noun} type. The next method run will migrate it.`,
              ),
            );
          } else if (data.staleness === "stranded") {
            lines.push(
              yellow(
                `  This instance is behind its ${noun} type and no upgrade entry covers the gap,`,
              ),
            );
            lines.push(
              yellow(
                "  so nothing will migrate it. The extension must ship a version upgrade.",
              ),
            );
          } else if (data.staleness === "invalid") {
            lines.push(
              yellow(
                "  This type version is malformed — expected YYYY.MM.DD.MICRO. Method runs",
              ),
            );
            lines.push(
              yellow(
                "  against this instance will fail until it is corrected or removed.",
              ),
            );
          }
        }

        if (data.globalArgumentsSchema) {
          const schemaAttrs = formatSchemaAttributes(
            data.globalArgumentsSchema,
            "  ",
          );
          if (schemaAttrs.length > 0) {
            lines.push("");
            lines.push(bold(cyan("Global Arguments Schema:")));
            lines.push(...schemaAttrs);
          }
        }

        if (data.methods && data.methods.length > 0) {
          lines.push("");
          lines.push(bold(cyan("Methods:")));
          lines.push(...formatMethodLines(data.methods));
        }

        if (data.configuredMethods) {
          lines.push("");
          lines.push(bold(cyan("Configured Method Arguments:")));
          for (const [name, method] of Object.entries(data.configuredMethods)) {
            lines.push(`  ${bold(cyan(esc(name)))}:`);
            lines.push(...formatRecord(method.arguments, "    "));
          }
        }

        for (
          const line of data.lifecycle
            ? formatLifecycle(data.lifecycle, data.type)
            : []
        ) {
          lines.push(line);
        }
        if (data.lifecycle?.graph !== undefined) {
          for (
            const line of formatLifecycleGraph(
              data.lifecycle.graph,
              "Lifecycle graph:",
            )
          ) {
            lines.push(line);
          }
        }

        writeOutput(lines.join("\n"));
      },
      error: (e) => {
        throw getError(e.error);
      },
    };
  }
}

// an own lifecycle's owner is the type itself, so any other owner attached it
function formatLifecycle(view: LifecycleView, type: string): string[] {
  const lines = ["", bold(cyan("Lifecycle:"))];
  if (view.owner !== undefined) {
    lines.push(
      `  ${bold(cyan("Owner:"))} ${esc(view.owner)}${
        view.owner === type ? "" : ` ${dim("(attached)")}`
      }`,
    );
  }
  if (view.select !== undefined) {
    lines.push(
      `  ${bold(cyan("Select:"))} ${esc(describeLifecycleSelect(view.select))}`,
    );
  }
  if (view.state === null) {
    lines.push(`  ${bold(cyan("State:"))} ${red("unknown")}`);
    if (view.error) {
      lines.push(`    ${escapeControlCharactersInText(view.error)}`);
    }
    return lines;
  }
  lines.push(
    `  ${bold(cyan("State:"))} ${bold(esc(view.state))}${
      view.isFinal ? ` ${dim("(final)")}` : ""
    }${view.adopted ? ` ${dim("(adopted)")}` : ""}`,
  );
  if (view.since !== null) {
    lines.push(`  ${bold(cyan("Since:"))} ${esc(view.since)}`);
  }
  lines.push(`  ${cyan("Allowed methods:")}`);
  if (view.allowedMethods.length === 0) {
    lines.push(`    ${dim("none")}`);
  }
  for (const allowed of view.allowedMethods) {
    const to = allowed.to.length === 0
      ? dim("(keeps the state)")
      : dim(`\u2192 ${allowed.to.map(esc).join(", ")}`);
    const condition = allowed.requires
      ? ` ${dim("(if its condition holds)")}`
      : "";
    lines.push(`    ${bold(esc(allowed.method))} ${to}${condition}`);
  }
  if (view.limits !== undefined) {
    lines.push(`  ${cyan("Limits:")}`);
    for (const limit of view.limits) {
      const reset = limit.resetOn === undefined
        ? ""
        : dim(`, reset on ${limit.resetOn.map(esc).join(", ")}`);
      lines.push(
        `    ${bold(esc(limit.method))} ${
          dim(`${limit.used} of ${limit.times}, then \u2192`)
        } ${esc(limit.then)}${reset}`,
      );
    }
  }
  if (view.timers !== undefined) {
    lines.push(`  ${cyan("Timers:")} ${dim("(only swamp serve fires them)")}`);
    const next = view.timers
      .filter((t) => t.dueAt !== undefined)
      .sort((a, b) => a.dueAt! < b.dueAt! ? -1 : 1)[0];
    if (next !== undefined) {
      lines.push(
        `    ${bold(cyan("Next:"))} ${bold(esc(next.run))} ${dim("at")} ${
          esc(next.dueAt!)
        }`,
      );
    }
    for (const timer of view.timers) {
      const status = timer.armed
        ? dim(`due ${esc(timer.dueAt ?? "")}`)
        : dim("not armed");
      lines.push(
        `    ${esc(timer.run)} ${dim(`after ${esc(timer.after)} in`)} ${
          esc(timer.in)
        } ${status}`,
      );
    }
  }
  const pending = view.pendingTransition;
  if (pending) {
    lines.push(
      `  ${yellow("Pending transition:")} ${bold(esc(pending.method))} ${
        dim(
          `${esc(pending.from)} \u2192 ${esc(pending.to)}, started ${
            esc(pending.startedAt)
          }`,
        )
      }`,
    );
    lines.push(`    ${dim(escapeControlCharactersInText(pending.note))}`);
  }
  return lines;
}

// only behavior_orphaned carries its code: the not-found envelope stays codeless
function getError(error: SwampError): UserError {
  return carryModelWording(
    error,
    error.code === "behavior_orphaned"
      ? markErrorPaths(
        new UserError(error.message, error.code),
        errorPaths(error.cause),
      )
      : new UserError(error.message),
  );
}

class JsonModelGetRenderer implements Renderer<ModelGetEvent> {
  handlers(): EventHandlers<ModelGetEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        console.log(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw getError(e.error);
      },
    };
  }
}

export function createModelGetRenderer(
  mode: OutputMode,
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
): Renderer<ModelGetEvent> {
  switch (mode) {
    case "json":
      return new JsonModelGetRenderer();
    case "log":
      return new LogModelGetRenderer(surface);
  }
}

export function renderModelGet(
  data: ModelGetData,
  mode: OutputMode,
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
): void {
  const renderer = createModelGetRenderer(mode, surface);
  const handlers = renderer.handlers();
  handlers.completed({ kind: "completed", data });
}
