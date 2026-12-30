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

import { assertEquals } from "@std/assert";
import {
  CLUB_CREDENTIAL_ENV_NAMES,
  CREDENTIAL_ENV_NAMES,
  dropClubCredentials,
  withoutEnvNames,
} from "./credential_env.ts";

Deno.test("withoutEnvNames: drops the names in any case and keeps the rest", () => {
  const env = {
    SWAMP_API_KEY: "k",
    Swamp_Signin_Token: "t",
    SWAMP_API_KEY_FILE: "/run/key",
    SWAMP_SERVER_TOKEN: "s",
    PATH: "/bin",
  };
  assertEquals(withoutEnvNames(env, CLUB_CREDENTIAL_ENV_NAMES), {
    SWAMP_SERVER_TOKEN: "s",
    PATH: "/bin",
  });
  assertEquals(withoutEnvNames(env, CREDENTIAL_ENV_NAMES), {
    SWAMP_API_KEY_FILE: "/run/key",
    PATH: "/bin",
  });
});

Deno.test("dropClubCredentials: deletes the club credentials and nothing else", () => {
  const deleted: string[] = [];
  dropClubCredentials({ delete: (name) => void deleted.push(name) });
  assertEquals(deleted.sort(), [
    "SWAMP_API_KEY",
    "SWAMP_API_KEY_FILE",
    "SWAMP_SIGNIN_TOKEN",
  ]);
});
