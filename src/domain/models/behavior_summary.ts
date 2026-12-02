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

export interface BehaviorWorkspace {
  readonly name: string;
  readonly folder: string;
}

/**
 * Trust is left out on purpose: summaries are cached by file, and a
 * workspace's trust changes without its files changing.
 */
export interface BehaviorSummary {
  /** absent for a current repo that is not registered */
  readonly workspace?: BehaviorWorkspace;
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly typeVersion?: string;
  readonly description?: string;
  readonly tags: Readonly<Record<string, string>>;
  /** the type's methods, known only for built-in types */
  readonly methods?: readonly string[];
  /** names of the methods the definition overrides, never their arguments */
  readonly methodOverrides: readonly string[];
}

export interface BehaviorSummaryProps {
  workspace?: BehaviorWorkspace;
  id: string;
  name: string;
  type: string;
  typeVersion?: string;
  description?: string;
  tags?: Readonly<Record<string, string>>;
  methods?: readonly string[];
  methodOverrides?: readonly string[];
}

export interface BehaviorSummaryData {
  workspace?: { name: string; folder: string };
  id: string;
  name: string;
  type: string;
  typeVersion?: string;
  description?: string;
  tags: Record<string, string>;
  methods?: string[];
  methodOverrides: string[];
}

function sortedNames(names: readonly string[]): string[] {
  return [...new Set(names)].sort();
}

// Object.fromEntries defines own keys, so a tag named __proto__ stays a tag.
function copyTags(
  tags: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(Object.entries(tags));
}

export function createBehaviorSummary(
  props: BehaviorSummaryProps,
): BehaviorSummary {
  return {
    ...(props.workspace !== undefined
      ? {
        workspace: {
          name: props.workspace.name,
          folder: props.workspace.folder,
        },
      }
      : {}),
    id: props.id,
    name: props.name,
    type: props.type,
    ...(props.typeVersion !== undefined
      ? { typeVersion: props.typeVersion }
      : {}),
    ...(props.description !== undefined
      ? { description: props.description }
      : {}),
    tags: copyTags(props.tags ?? {}),
    ...(props.methods !== undefined
      ? { methods: sortedNames(props.methods) }
      : {}),
    methodOverrides: sortedNames(props.methodOverrides ?? []),
  };
}

export function behaviorSummaryToData(
  summary: BehaviorSummary,
): BehaviorSummaryData {
  return {
    ...(summary.workspace !== undefined
      ? {
        workspace: {
          name: summary.workspace.name,
          folder: summary.workspace.folder,
        },
      }
      : {}),
    id: summary.id,
    name: summary.name,
    type: summary.type,
    ...(summary.typeVersion !== undefined
      ? { typeVersion: summary.typeVersion }
      : {}),
    ...(summary.description !== undefined
      ? { description: summary.description }
      : {}),
    tags: copyTags(summary.tags),
    ...(summary.methods !== undefined ? { methods: [...summary.methods] } : {}),
    methodOverrides: [...summary.methodOverrides],
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function tagsFromData(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every(([, v]) => typeof v === "string")) return undefined;
  return Object.fromEntries(entries as [string, string][]);
}

function workspaceFromData(
  value: unknown,
): BehaviorWorkspace | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { name, folder } = value;
  if (!isNonEmptyString(name) || !isNonEmptyString(folder)) return null;
  return { name, folder };
}

/**
 * The summary stored as `data`, or undefined when it is not one. Stored
 * summaries are not trusted, and are checked by hand like output summaries.
 */
export function behaviorSummaryFromData(
  data: unknown,
): BehaviorSummary | undefined {
  if (!isRecord(data)) return undefined;
  const { id, name, type, typeVersion, description, methods, methodOverrides } =
    data;
  const workspace = workspaceFromData(data.workspace);
  const tags = tagsFromData(data.tags);
  if (
    workspace === null || tags === undefined ||
    !isNonEmptyString(id) || !isNonEmptyString(name) ||
    !isNonEmptyString(type) || !isOptionalString(typeVersion) ||
    !isOptionalString(description) ||
    (methods !== undefined && !isStringArray(methods)) ||
    !isStringArray(methodOverrides)
  ) {
    return undefined;
  }
  return createBehaviorSummary({
    ...(workspace !== undefined ? { workspace } : {}),
    id,
    name,
    type,
    ...(typeVersion !== undefined ? { typeVersion } : {}),
    ...(description !== undefined ? { description } : {}),
    tags,
    ...(methods !== undefined ? { methods } : {}),
    methodOverrides,
  });
}
