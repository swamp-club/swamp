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

import { AsyncLocalStorage } from "node:async_hooks";
import {
  CLUB_CREDENTIAL_ENV_NAMES,
  withoutEnvNames,
} from "../auth/credential_env.ts";

const methodCode = new AsyncLocalStorage<true>();

/** runs a method's or check's own code, whose children get no club credential */
export function runMethodCode<T>(fn: () => T): T {
  return methodCode.run(true, fn);
}

/**
 * the environment a child started here must be given in place of the process's;
 * undefined outside method code, and when there is no credential to withhold
 */
export function withheldChildEnvironment(): Record<string, string> | undefined {
  if (methodCode.getStore() === undefined) return undefined;
  const env = Deno.env.toObject();
  const kept = withoutEnvNames(env, CLUB_CREDENTIAL_ENV_NAMES);
  return Object.keys(kept).length === Object.keys(env).length
    ? undefined
    : kept;
}
