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
import {
  describeLifecycleSelect,
  type LifecycleGraph,
  type LifecycleGraphError,
  type LifecycleGraphTrigger,
} from "../../domain/models/lifecycle.ts";
import {
  escapeControlCharacters as esc,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import type {
  DataOutputSpecDescribeData,
  MethodDescribeData,
} from "../../libswamp/types/schema_helpers.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  TypeDescribeData,
  TypeDescribeEvent,
} from "../../libswamp/types/describe.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import { formatMethodLines, formatSchemaAttributes } from "./model_get.ts";

function formatDataOutputSpecs(
  specs: DataOutputSpecDescribeData[],
): string[] {
  const lines: string[] = [];
  for (const spec of specs) {
    const parts = [`${spec.specName} ${dim(`[${spec.kind}]`)}`];
    if (spec.description) parts.push(`${dim("-")} ${spec.description}`);
    const meta = [spec.contentType, spec.lifetime].filter(Boolean);
    if (meta.length > 0) parts.push(dim(`(${meta.join(", ")})`));
    lines.push(`  ${parts.join(" ")}`);
  }
  return lines;
}

interface CompactMethod {
  name: string;
  description: string;
  arguments: object;
  kind?: MethodDescribeData["kind"];
  kindSource: MethodDescribeData["kindSource"];
}

interface CompactTypeDescribe {
  type: { raw: string; normalized: string };
  version: string;
  globalArguments?: object;
  dataOutputSpecs?: string[];
  methods: CompactMethod[];
}

function toCompactOutput(data: TypeDescribeData): CompactTypeDescribe {
  return {
    type: data.type,
    version: data.version,
    globalArguments: data.globalArguments
      ? compactSchema(data.globalArguments)
      : undefined,
    dataOutputSpecs: data.dataOutputSpecs?.map((s) => s.specName),
    methods: data.methods.map((m) => ({
      name: m.name,
      description: m.description,
      arguments: compactSchema(m.arguments),
      ...(m.kind ? { kind: m.kind } : {}),
      kindSource: m.kindSource,
    })),
  };
}

interface JsonSchemaLike {
  type?: string | string[];
  properties?: Record<
    string,
    { type?: string | string[]; enum?: string[]; data?: boolean }
  >;
  required?: string[];
}

function compactSchema(schema: object): object {
  const s = schema as JsonSchemaLike & { $error?: string };
  if (s.$error) return schema;
  if (!s.properties) return {};
  const result: Record<string, unknown> = {};
  const props: Record<string, object> = {};
  for (const [key, val] of Object.entries(s.properties)) {
    const entry: Record<string, unknown> = {};
    if (val.type) entry.type = val.type;
    if (val.enum) entry.enum = val.enum;
    if (val.data === true) entry.data = true;
    props[key] = entry;
  }
  result.properties = props;
  if (s.required && s.required.length > 0) {
    result.required = s.required;
  }
  return result;
}

function triggerEventText(on: LifecycleGraphTrigger["on"]): string {
  if ("schedule" in on) return `schedule ${esc(on.schedule)}`;
  const { type, to } = on.transition;
  return type === undefined
    ? `reaching ${esc(to)}`
    : `${esc(type)} reaching ${esc(to)}`;
}

export function formatLifecycleGraph(
  graph: LifecycleGraph | LifecycleGraphError,
  header: string | null = "Lifecycle:",
): string[] {
  const lines = header === null ? [""] : ["", bold(cyan(header))];
  const select = graph.select;
  const selectLine = select === undefined
    ? []
    : [`  ${bold(cyan("Select:"))} ${esc(describeLifecycleSelect(select))}`];
  if ("error" in graph) {
    lines.push(`  ${red("cannot be used")}`);
    lines.push(`    ${escapeControlCharactersInText(graph.error)}`);
    for (const line of selectLine) lines.push(line);
    return lines;
  }
  lines.push(`  ${bold(cyan("Owner:"))} ${esc(graph.owner)}`);
  for (const line of selectLine) lines.push(line);
  lines.push(`  ${bold(cyan("States:"))} ${graph.states.map(esc).join(", ")}`);
  lines.push(`  ${bold(cyan("Initial:"))} ${esc(graph.initial)}`);
  lines.push(
    `  ${bold(cyan("Final:"))} ${
      graph.final.length > 0 ? graph.final.map(esc).join(", ") : dim("none")
    }`,
  );
  lines.push(`  ${cyan("Transitions:")}`);
  for (const t of graph.transitions) {
    const from = t.from === "*" ? "*" : t.from.map(esc).join(", ");
    const to = t.to === undefined ? dim("(keeps the state)") : esc(t.to);
    const limit = t.limit === undefined ? "" : ` ${
      dim(
        `(at most ${t.limit.times}, then \u2192 ${esc(t.limit.then)}${
          t.limit.resetOn === undefined
            ? ""
            : `, reset on ${t.limit.resetOn.map(esc).join(", ")}`
        })`,
      )
    }`;
    lines.push(
      `    ${bold(esc(t.method))} ${dim(`${from} \u2192`)} ${to}${limit}`,
    );
    if (t.requires !== undefined) {
      lines.push(
        `      ${dim("requires")} ${esc(t.requires.when)}${
          t.requires.message === undefined
            ? ""
            : ` ${dim(`\u2014 ${esc(t.requires.message)}`)}`
        }`,
      );
    }
  }
  if (graph.timers !== undefined) {
    lines.push(`  ${cyan("Timers:")}`);
    for (const timer of graph.timers) {
      const late = timer.maxLate === undefined
        ? ""
        : dim(` (at most ${esc(timer.maxLate)} late)`);
      lines.push(
        `    ${bold(esc(timer.run))} ${dim(`after ${esc(timer.after)} in`)} ${
          esc(timer.in)
        }${late}`,
      );
    }
  }
  if (graph.triggers !== undefined) {
    lines.push(`  ${cyan("Triggers:")}`);
    for (const trigger of graph.triggers) {
      const { signal } = trigger;
      const action = signal === undefined
        ? bold(esc(trigger.run))
        : `${dim("signal")} ${bold(esc(signal.workflow))} ${dim("key")} ${
          bold(esc(signal.key))
        }`;
      lines.push(
        `    ${action} ${dim("on")} ${triggerEventText(trigger.on)} ${
          dim("in")
        } ${trigger.in.map(esc).join(", ")}`,
      );
      if (signal?.scope !== undefined) {
        lines.push(`      ${dim("scope")} ${esc(signal.scope)}`);
      }
      if (signal?.payload !== undefined) {
        lines.push(
          `      ${dim("payload")} ${esc(JSON.stringify(signal.payload))}`,
        );
      }
    }
  }
  for (const method of graph.methodsWithoutTransition) {
    lines.push(
      `  ${yellow("!")} ${bold(esc(method))} ${
        dim("changes data but has no transition, so it never runs")
      }`,
    );
  }
  for (const method of graph.transitionsWithoutMethod) {
    lines.push(
      `  ${yellow("!")} ${bold(esc(method))} ${
        dim("has a transition but the type has no such method")
      }`,
    );
  }
  return lines;
}

class LogTypeDescribeRenderer implements Renderer<TypeDescribeEvent> {
  #compact: boolean;

  constructor(compact: boolean) {
    this.#compact = compact;
  }

  handlers(): EventHandlers<TypeDescribeEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        const data = e.data;
        const lines: string[] = [];

        const typeName = data.type.raw !== data.type.normalized
          ? `${data.type.normalized} ${dim(`(${data.type.raw})`)}`
          : data.type.normalized;

        lines.push(`${bold(cyan("Type:"))} ${typeName}`);
        lines.push(`${bold(cyan("Version:"))} ${data.version}`);

        if (data.globalArguments) {
          const attrs = formatSchemaAttributes(data.globalArguments, "  ");
          if (attrs.length > 0) {
            lines.push("");
            lines.push(bold(cyan("Global Arguments:")));
            lines.push(...attrs);
          }
        }

        if (
          !this.#compact && data.dataOutputSpecs &&
          data.dataOutputSpecs.length > 0
        ) {
          lines.push("");
          lines.push(bold(cyan("Data Outputs:")));
          lines.push(...formatDataOutputSpecs(data.dataOutputSpecs));
        }

        if (
          this.#compact && data.dataOutputSpecs &&
          data.dataOutputSpecs.length > 0
        ) {
          lines.push("");
          lines.push(bold(cyan("Data Outputs:")));
          for (const spec of data.dataOutputSpecs) {
            lines.push(`  ${spec.specName} ${dim(`[${spec.kind}]`)}`);
          }
        }

        if (data.methods.length > 0) {
          lines.push("");
          lines.push(bold(cyan("Methods:")));
          lines.push(...formatMethodLines(data.methods));
        }

        for (
          const line of data.lifecycle
            ? formatLifecycleGraph(data.lifecycle)
            : []
        ) {
          lines.push(line);
        }
        // one header over every attached graph, each set apart by a blank line
        (data.attachedLifecycles ?? []).forEach((graph, i) => {
          const header = i === 0 ? "Attached lifecycles:" : null;
          for (const line of formatLifecycleGraph(graph, header)) {
            lines.push(line);
          }
        });

        if (data.type.normalized.startsWith("@swamp/")) {
          lines.push("");
          lines.push(
            dim(
              `Missing a capability? swamp issue feature --extension ${data.type.normalized}`,
            ),
          );
        }

        writeOutput(lines.join("\n"));
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

class JsonTypeDescribeRenderer implements Renderer<TypeDescribeEvent> {
  #compact: boolean;

  constructor(compact: boolean) {
    this.#compact = compact;
  }

  handlers(): EventHandlers<TypeDescribeEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        const output = this.#compact ? toCompactOutput(e.data) : e.data;
        console.log(JSON.stringify(output, null, 2));
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

export function createTypeDescribeRenderer(
  mode: OutputMode,
  compact = false,
): Renderer<TypeDescribeEvent> {
  switch (mode) {
    case "json":
      return new JsonTypeDescribeRenderer(compact);
    case "log":
      return new LogTypeDescribeRenderer(compact);
  }
}

export function renderTypeDescribe(
  data: TypeDescribeData,
  mode: OutputMode,
): void {
  const renderer = createTypeDescribeRenderer(mode);
  const handlers = renderer.handlers();
  handlers.completed({ kind: "completed", data });
}
