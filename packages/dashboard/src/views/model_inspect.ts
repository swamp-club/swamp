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

import {
  type MethodInfo,
  type ModelInfo,
  schemaTypeLabel,
} from "../components/model_diagram_spec.ts";
import type { ModelOutput } from "./model_executions.ts";

export interface ArgumentRow {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  /** The schema default, as text; absent when it has none or it is sensitive. */
  defaultText?: string;
  /** The schema has a default it does not show, because the field is sensitive. */
  defaultHidden: boolean;
  sensitive: boolean;
  /** The value the definition sets, as text, redacted by serve when sensitive. */
  setInDefinition?: string;
}

interface SchemaLike {
  properties?: Record<string, unknown>;
  required?: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function valueKind(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** A value on one line: strings as they are, anything else as JSON. */
export function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The schema, or any schema nested in it, marks a field sensitive. */
function holdsSensitive(schema: unknown, depth = 0): boolean {
  const s = record(schema);
  if (!s || depth > 32) return false;
  if (s.sensitive === true) return true;
  const nested: unknown[] = [
    ...Object.values(record(s.properties) ?? {}),
    s.items,
    s.additionalProperties,
    ...(Array.isArray(s.anyOf) ? s.anyOf : []),
    ...(Array.isArray(s.oneOf) ? s.oneOf : []),
    ...(Array.isArray(s.allOf) ? s.allOf : []),
  ];
  return nested.some((n) => holdsSensitive(n, depth + 1));
}

/** One row per property of an object schema, with what the definition sets. */
export function argumentRows(
  schema: unknown,
  configured?: Record<string, unknown>,
): ArgumentRow[] {
  const s = record(schema) as SchemaLike | null;
  const props = record(s?.properties);
  if (!props) return [];
  const required = new Set(
    Array.isArray(s?.required) ? s.required.map(String) : [],
  );
  return Object.entries(props).map(([name, raw]) => {
    const prop = record(raw) ?? {};
    const sensitive = holdsSensitive(prop);
    const hasDefault = "default" in prop;
    const set = configured && name in configured
      ? valueText(configured[name])
      : undefined;
    return {
      name,
      type: schemaTypeLabel(prop),
      required: required.has(name),
      ...(typeof prop.description === "string" && prop.description.trim()
        ? { description: prop.description.trim() }
        : {}),
      ...(hasDefault && !sensitive
        ? { defaultText: valueText(prop.default) }
        : {}),
      defaultHidden: hasDefault && sensitive,
      sensitive,
      ...(set !== undefined ? { setInDefinition: set } : {}),
    };
  });
}

export interface MethodDetails {
  name: string;
  description?: string;
  kind?: string;
  arguments: ArgumentRow[];
  /** This method's runs among those the page loaded, newest first. */
  recentRuns: ModelOutput[];
}

export function methodDetails(
  model: Pick<ModelInfo, "methods" | "configuredMethods">,
  name: string,
  outputs: readonly ModelOutput[],
): MethodDetails | null {
  const method = (model.methods ?? []).find((m) => m.name === name);
  if (!method) return null;
  return {
    name: method.name,
    ...(method.description ? { description: method.description } : {}),
    ...(method.kind ? { kind: method.kind } : {}),
    arguments: argumentRows(
      method.arguments,
      model.configuredMethods?.[name]?.arguments,
    ),
    recentRuns: outputs.filter((o) => o.methodName === name),
  };
}

export interface ArgumentDetails extends ArgumentRow {
  /** Methods that declare an argument of the same name of their own. */
  alsoDeclaredBy: string[];
}

function declares(method: MethodInfo, name: string): boolean {
  const props = record(record(method.arguments)?.properties);
  return props !== null && name in props;
}

/** A global argument: every method runs with it. */
export function argumentDetails(
  model: Pick<
    ModelInfo,
    "globalArgumentsSchema" | "globalArguments" | "methods"
  >,
  name: string,
): ArgumentDetails | null {
  const rows = argumentRows(model.globalArgumentsSchema, model.globalArguments);
  const row = rows.find((r) => r.name === name) ??
    (model.globalArguments && name in model.globalArguments
      ? {
        name,
        type: "any",
        required: false,
        defaultHidden: false,
        sensitive: false,
        // without the type's schema nothing says which values are sensitive
        setInDefinition: `set (${valueKind(model.globalArguments[name])})`,
      }
      : null);
  if (!row) return null;
  return {
    ...row,
    alsoDeclaredBy: (model.methods ?? [])
      .filter((m) => declares(m, name))
      .map((m) => m.name),
  };
}
