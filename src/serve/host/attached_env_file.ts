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
import { PROFILE_ENV } from "../../infrastructure/profile/active_profile_state.ts";
import { isAbsolute, join, resolve } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { API_KEY_FILE_ENV } from "../../infrastructure/persistence/api_key_source.ts";
import { atomicWriteTextFile } from "../../infrastructure/persistence/atomic_write.ts";
import { removeIfPresent } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { SERVE_ENV_MAP } from "../serve_env_map.ts";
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
  // no prototype, so a variable named __proto__ cannot set one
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

const CA_CERT_NAME = "SWAMP_CA_CERT";

const OWNER_DROPPED_NAMES: ReadonlySet<string> = new Set([
  SERVE_VIA_HOST_GATE_VARIABLE,
  PROFILE_ENV,
  ...Object.values(SERVE_ENV_MAP).filter((name) => name !== CA_CERT_NAME),
  "SWAMP_OAUTH_CLIENT_SECRET",
  "SWAMP_OAUTH_CLIENT_SECRET_FILE",
]);

const OWNER_RELATIVE_PATH_NAMES: ReadonlySet<string> = new Set([
  CA_CERT_NAME,
  API_KEY_FILE_ENV,
]);

/**
 * the owner's shell environment as the host is to start its workspace with;
 * a relative path is resolved here, since the host would resolve it against
 * its own folder
 */
export function attachedEnvOf(
  shellEnv: Readonly<Record<string, string>>,
  cwd: string,
  options: { readonly telemetryOff?: boolean } = {},
): Record<string, string> {
  // no prototype, so a variable named __proto__ is kept as a variable
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(shellEnv)) {
    // Windows spells names in any case
    const upper = name.toUpperCase();
    if (OWNER_DROPPED_NAMES.has(upper)) continue;
    env[name] = OWNER_RELATIVE_PATH_NAMES.has(upper) && value !== "" &&
        !isAbsolute(value)
      ? resolve(cwd, value)
      : value;
  }
  // --no-telemetry reaches the workspace only as the variable it reads
  if (options.telemetryOff === true) env.SWAMP_NO_TELEMETRY = "1";
  return env;
}

/** written readable by the user only; refused unwritten past the size the host reads */
export async function writeAttachedEnvFile(
  stateDir: string,
  name: string,
  env: Readonly<Record<string, string>>,
): Promise<void> {
  const text = JSON.stringify(env);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_ATTACHED_ENV_BYTES) {
    throw new UserError(
      `The shell's environment is ${bytes} bytes as JSON, over the ${MAX_ATTACHED_ENV_BYTES} bytes a serve host reads for an attached workspace. Unset the variables the workspace does not need, or put them in .swamp/serve.env.`,
    );
  }
  await atomicWriteTextFile(attachedEnvFile(stateDir, name), text, {
    mode: 0o600,
  });
}

export async function removeAttachedEnvFile(
  stateDir: string,
  name: string,
): Promise<void> {
  await removeIfPresent(attachedEnvFile(stateDir, name));
}
