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
  API_KEY_ENV,
  API_KEY_FILE_ENV,
  EXTRA_HEADERS_ENV,
  HUB_TOKEN_ENV,
  OAUTH_CLIENT_SECRET_ENV,
  SERVER_TOKEN_ENV,
  SIGNIN_TOKEN_ENV,
  WORKER_TOKEN_ENV,
} from "./auth_credentials.ts";
import { NESTED_GATE_PASS_ENV } from "./nested_gate_pass.ts";

/** every variable whose value is a swamp secret; a fitness test keeps it whole */
export const CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set([
  API_KEY_ENV,
  SIGNIN_TOKEN_ENV,
  OAUTH_CLIENT_SECRET_ENV,
  SERVER_TOKEN_ENV,
  WORKER_TOKEN_ENV,
  EXTRA_HEADERS_ENV,
  HUB_TOKEN_ENV,
  NESTED_GATE_PASS_ENV,
]);

/** what signs swamp in to swamp-club; the key file's path leads to the key */
export const CLUB_CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set([
  API_KEY_ENV,
  API_KEY_FILE_ENV,
  SIGNIN_TOKEN_ENV,
]);

/** names compare case-insensitively because Windows env names do */
export function withoutEnvNames(
  env: Readonly<Record<string, string>>,
  names: ReadonlySet<string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !names.has(name.toUpperCase())),
  );
}

/**
 * for a process that runs a worker's step: call after its auth gate, which signs
 * in on these, and before any step code loads
 */
export function dropClubCredentials(
  env: Pick<typeof Deno.env, "delete"> = Deno.env,
): void {
  for (const name of CLUB_CREDENTIAL_ENV_NAMES) env.delete(name);
}
