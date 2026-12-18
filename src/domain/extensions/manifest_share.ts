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
