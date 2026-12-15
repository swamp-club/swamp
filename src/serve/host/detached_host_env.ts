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

import { isAbsolute, resolve } from "@std/path";
import {
  HOST_STARTED_BY_VARIABLE,
  type HostStartedBy,
} from "../../domain/serve/host_record.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import {
  API_KEY_ENV,
  API_KEY_FILE_ENV,
} from "../../infrastructure/persistence/api_key_source.ts";
import { SIGNIN_TOKEN_ENV } from "../../infrastructure/persistence/auth_verification_repository.ts";
import { TELEMETRY_OPT_OUT_ENV_VARS } from "../../infrastructure/telemetry/telemetry_opt_out_env.ts";

const PASSED_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  // who holds a lock the host takes, which lockHolderName reads
  "USER",
  "USERPROFILE",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
];

/** outbound network trust, which the host and host-root need to reach swamp-club */
const NETWORK_NAMES: readonly string[] = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DENO_CERT",
  "DENO_TLS_CA_STORE",
  "SWAMP_CA_CERT",
];

/** the user's opt-out and which swamp-club to talk to, so a host they never started by hand honours both */
const SWAMP_CLUB_NAMES: readonly string[] = [
  ...TELEMETRY_OPT_OUT_ENV_VARS,
  "SWAMP_TELEMETRY_ENDPOINT",
  "SWAMP_CLUB_URL",
  // a proof bound to the key, so a host that cannot reach swamp-club passes the gate as its shell did
  SIGNIN_TOKEN_ENV,
];

/** what CreateProcess, Winsock and the user's folders need on Windows */
const WINDOWS_NAMES: readonly string[] = [
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "USERNAME",
];

const LOCALE_PREFIX = "LC_";

/** how the owner's shell signs in, as a detached host can be told it */
export type HostApiKeySource =
  | { readonly kind: "none" }
  | { readonly kind: "key-file"; readonly path: string }
  | { readonly kind: "bare-key" };

/** a relative key file is the owner's, since the host runs in SWAMP_HOME */
export function hostApiKeySource(
  shellEnv: Readonly<Record<string, string>>,
  options: { readonly os: typeof Deno.build.os; readonly cwd: string },
): HostApiKeySource {
  let bareKey = false;
  let keyFile = "";
  for (const [name, value] of Object.entries(shellEnv)) {
    if (value === "") continue;
    // Windows reads variable names without case
    const key = options.os === "windows" ? name.toUpperCase() : name;
    if (key === API_KEY_ENV) bareKey = true;
    if (key === API_KEY_FILE_ENV) keyFile = value;
  }
  // a bare key would put the secret itself in a process every workspace shares
  if (bareKey) return { kind: "bare-key" };
  if (keyFile === "") return { kind: "none" };
  return {
    kind: "key-file",
    path: isAbsolute(keyFile) ? keyFile : resolve(options.cwd, keyFile),
  };
}

export interface DetachedHostEnvOptions {
  readonly os: typeof Deno.build.os;
  /** the owner's folder, which a relative SWAMP_API_KEY_FILE is read from */
  readonly cwd: string;
  /** the launcher's resolved folders, so the host reads the same state folder */
  readonly swampHome: string;
  readonly configDir: string;
  /** the launching command ran with --no-telemetry */
  readonly telemetryOff?: boolean;
}

/**
 * an allowlist, so no shell's cloud credentials reach other workspaces
 * through the host; a workspace gets its owner's environment from its own file
 */
export function detachedHostEnv(
  shellEnv: Readonly<Record<string, string>>,
  options: DetachedHostEnvOptions,
): Record<string, string> {
  const windows = options.os === "windows";
  const allowed = new Set([
    ...PASSED_NAMES,
    ...NETWORK_NAMES,
    ...SWAMP_CLUB_NAMES,
    ...(windows ? WINDOWS_NAMES : []),
  ]);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(shellEnv)) {
    // Windows reads variable names without case
    const key = windows ? name.toUpperCase() : name;
    if (allowed.has(key) || key.startsWith(LOCALE_PREFIX)) env[name] = value;
  }
  if (options.telemetryOff === true) env.SWAMP_NO_TELEMETRY = "1";
  // only the path crosses into the host, never the key; a bare key is refused before launch
  const keySource = hostApiKeySource(shellEnv, options);
  if (keySource.kind === "key-file") env[API_KEY_FILE_ENV] = keySource.path;
  env.SWAMP_HOME = options.swampHome;
  env.SWAMP_CONFIG_DIR = options.configDir;
  env[SERVE_VIA_HOST_GATE_VARIABLE] = "1";
  const startedBy: HostStartedBy = "detached";
  env[HOST_STARTED_BY_VARIABLE] = startedBy;
  return env;
}
