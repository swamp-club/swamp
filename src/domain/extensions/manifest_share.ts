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

export const MAX_SHARE_SLUG_LENGTH = 32;
export const SHARE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const DEFAULT_SHARE_MAX_BYTES = 8 * 1024 * 1024;
/** no declaration may raise a share's cap past this */
export const SHARE_MAX_BYTES_CEILING = 32 * 1024 * 1024;

export const INSTANCE_ID_PLACEHOLDER = "{instanceId}";

/** the rule a share slug breaks, or undefined when it is valid */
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

const DATA_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
export const MAX_SHARE_DATA_NAME_LENGTH = 200;
const SAMPLE_INSTANCE_ID = "00000000-0000-4000-8000-000000000000";

/** the rule a declared data name breaks once {instanceId} is filled, or undefined */
export function shareDataNameProblem(input: unknown): string | undefined {
  if (typeof input !== "string") return "expected a string";
  const filled = input.replaceAll(INSTANCE_ID_PLACEHOLDER, SAMPLE_INSTANCE_ID);
  if (filled === "") return "must not be empty";
  if (filled.length > MAX_SHARE_DATA_NAME_LENGTH) {
    return `must be at most ${MAX_SHARE_DATA_NAME_LENGTH} characters`;
  }
  if (!DATA_NAME_PATTERN.test(filled)) {
    return "may contain only letters, digits, '.', '-', '_' and {instanceId}";
  }
  return undefined;
}
