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
import { join } from "@std/path";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import {
  readPrivateFile,
  type WorkspaceEnvFileDeps,
} from "./workspace_env_file.ts";

export const ATTACHED_ENV_SUFFIX = ".env.json";

// a whole shell environment, so four times serve.env's cap
export const MAX_ATTACHED_ENV_BYTES = 256 * 1024;

export function attachedEnvFile(stateDir: string, name: string): string {
  return join(stateDir, `${parseWorkspaceName(name)}${ATTACHED_ENV_SUFFIX}`);
}

/** the workspace an environment file belongs to, or null for any other entry */
export function attachedEnvFileOf(entry: string): string | null {
  if (!entry.endsWith(ATTACHED_ENV_SUFFIX)) return null;
  try {
    return parseWorkspaceName(entry.slice(0, -ATTACHED_ENV_SUFFIX.length));
  } catch {
    return null;
  }
}

export type AttachedEnvRead =
  | { readonly kind: "none" }
  | { readonly kind: "found"; readonly env: Readonly<Record<string, string>> }
  | {
    readonly kind: "refused";
    readonly path: string;
    readonly reason: string;
  };

/**
 * the owner's shell environment for an attached workspace; host-controlled
 * names are left in, since hostChildEnv drops or pins them, and a reason
 * names a variable at most, never a value
 */
export async function readAttachedEnvFile(
  stateDir: string,
  name: string,
  deps: WorkspaceEnvFileDeps,
): Promise<AttachedEnvRead> {
  const read = await readPrivateFile({
    path: attachedEnvFile(stateDir, name),
    within: stateDir,
    maxBytes: MAX_ATTACHED_ENV_BYTES,
    linkReason:
      "it is a symbolic link, and the host reads only a regular file in its own state folder",
    outsideReason: (realFile, realFolder) =>
      `its real path ${realFile} is outside the host's state folder ${realFolder}`,
  }, deps);
  if (read.kind !== "text") return read;
  const parsed = parseAttachedEnv(read.text);
  return typeof parsed === "string"
    ? { kind: "refused", path: read.path, reason: parsed }
    : { kind: "found", env: parsed };
}

/** the variables, or the reason they are refused */
export function parseAttachedEnv(
  text: string,
): Readonly<Record<string, string>> | string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return "it is not valid JSON";
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return "it is not a JSON object of variable names to values";
  }
  // no prototype, so a variable named __proto__ is kept like any other
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(json)) {
    if (name === "" || name.includes("=") || name.includes("\0")) {
      return "it holds a variable name that is empty or has = or a NUL in it";
    }
    if (typeof value !== "string") {
      return `its variable ${name} is not a string`;
    }
    if (value.includes("\0")) {
      return `its variable ${name} holds a NUL character, which no environment variable can hold`;
    }
    env[name] = value;
  }
  return env;
}
