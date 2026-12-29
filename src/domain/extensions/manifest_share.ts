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

import { ModelType } from "../models/model_type.ts";
import { typeCollective } from "./extension_auto_resolver.ts";

export const MAX_SHARE_SLUG_LENGTH = 32;
export const SHARE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const DEFAULT_SHARE_MAX_BYTES = 8 * 1024 * 1024;
/** no declaration may raise a share's cap past this */
export const SHARE_MAX_BYTES_CEILING = 32 * 1024 * 1024;

export function shareSlugProblem(input: unknown): string | undefined {
  if (typeof input !== "string") return "expected a string";
  if (input === "") return "must not be empty";
  if (input.length > MAX_SHARE_SLUG_LENGTH) {
    return `must be at most ${MAX_SHARE_SLUG_LENGTH} characters`;
  }
  if (!SHARE_SLUG_PATTERN.test(input)) {
    return "may contain only lower-case letters, digits and '-', and starts with a letter or digit";
  }
  return undefined;
}

const COLLECT_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
export const MAX_SHARE_COLLECT_NAME_LENGTH = 200;

/** a collect method name or resource spec name */
export function shareCollectNameProblem(input: unknown): string | undefined {
  if (typeof input !== "string") return "expected a string";
  if (input === "") return "must not be empty";
  if (input.length > MAX_SHARE_COLLECT_NAME_LENGTH) {
    return `must be at most ${MAX_SHARE_COLLECT_NAME_LENGTH} characters`;
  }
  if (!COLLECT_NAME_PATTERN.test(input)) {
    return "may contain only letters, digits, '.', '-' and '_', and starts with a letter, digit or '_'";
  }
  return undefined;
}

/** a share runs only a type of its own collective, never another extension's */
export function shareCollectTypeProblem(
  extensionName: string,
  type: string,
): string | undefined {
  let normalized: string;
  try {
    normalized = ModelType.create(type).normalized;
  } catch {
    return "is not a valid model type";
  }
  // a built-in type is swamp's own, never an extension's
  if (!ModelType.isUserNamespace(normalized)) {
    return "must be an extension type (@collective/...), not a built-in one";
  }
  const own = typeCollective(extensionName.replace(/^@/, "").toLowerCase());
  const collective = typeCollective(normalized);
  return own !== undefined && collective === own
    ? undefined
    : `must be a type of the extension's own collective (@${own ?? "?"}/...)`;
}
