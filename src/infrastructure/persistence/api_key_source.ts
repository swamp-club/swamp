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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { API_KEY_ENV } from "../../domain/auth/auth_credentials.ts";

export { API_KEY_ENV };
export const API_KEY_FILE_ENV = "SWAMP_API_KEY_FILE";
export const CLUB_API_KEY_FILE_FLAG = "--club-api-key-file";

const COLLECTIVE_TOKEN_PREFIX = "swamp_org_";

export function isCollectiveApiKey(apiKey: string): boolean {
  return apiKey.startsWith(COLLECTIVE_TOKEN_PREFIX);
}

export type ApiKeySourceName =
  | typeof CLUB_API_KEY_FILE_FLAG
  | typeof API_KEY_FILE_ENV
  | typeof API_KEY_ENV;

let apiKeyFileOverride: string | undefined;

/**
 * Sets the key file named by `--club-api-key-file` for the rest of the
 * process. It takes precedence over SWAMP_API_KEY_FILE and SWAMP_API_KEY.
 * Pass `undefined` to clear it.
 */
export function setApiKeyFileOverride(path: string | undefined): void {
  apiKeyFileOverride = path;
}

function readEnv(name: string): string | undefined {
  const value = Deno.env.get(name);
  return value ? value : undefined;
}

/**
 * never throws, so it is safe on paths every command takes; resolveApiKey
 * reports misconfiguration
 */
export function apiKeySourceName(): ApiKeySourceName | undefined {
  if (apiKeyFileOverride !== undefined) return CLUB_API_KEY_FILE_FLAG;
  if (readEnv(API_KEY_FILE_ENV) !== undefined) return API_KEY_FILE_ENV;
  if (readEnv(API_KEY_ENV) !== undefined) return API_KEY_ENV;
  return undefined;
}

export function hasApiKeySource(): boolean {
  return apiKeySourceName() !== undefined;
}

function isDirectory(path: string): boolean {
  try {
    return Deno.statSync(path).isDirectory;
  } catch {
    return false;
  }
}

/** the file-read rules every credential file follows: trimmed, never empty */
export function readCredentialFile(path: string, source: string): string {
  let raw: string;
  try {
    raw = Deno.readTextFileSync(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw markErrorPaths(
        new UserError(`${source} file not found: ${path}`),
        [path],
      );
    }
    if (err instanceof Deno.errors.PermissionDenied) {
      throw markErrorPaths(
        new UserError(`${source} file not readable: ${path}`),
        [path],
      );
    }
    // Windows reports reading a directory as a plain "Incorrect function" error.
    if (err instanceof Deno.errors.IsADirectory || isDirectory(path)) {
      throw markErrorPaths(
        new UserError(`${source} is a directory, not a file: ${path}`),
        [path],
      );
    }
    throw err;
  }
  // Credentials never contain whitespace, so trim all of it (blank lines,
  // trailing spaces, a BOM) rather than only one newline: whitespace left in a
  // key fails later as an opaque invalid-header error.
  const value = raw.trim();
  if (value === "") {
    throw markErrorPaths(
      new UserError(`${source} file is empty: ${path}`),
      [path],
    );
  }
  return value;
}

/**
 * key files are read on every call, so a rotated file is picked up the same way
 * a changed env var is
 */
export function resolveApiKey(): string | undefined {
  if (apiKeyFileOverride !== undefined) {
    return readCredentialFile(apiKeyFileOverride, CLUB_API_KEY_FILE_FLAG);
  }
  const keyFile = readEnv(API_KEY_FILE_ENV);
  const key = readEnv(API_KEY_ENV);
  if (keyFile !== undefined && key !== undefined) {
    throw new UserError(
      `${API_KEY_ENV} and ${API_KEY_FILE_ENV} are mutually exclusive — unset one of them`,
    );
  }
  if (keyFile !== undefined) {
    return readCredentialFile(keyFile, API_KEY_FILE_ENV);
  }
  return key;
}
