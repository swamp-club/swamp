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

import { assert, assertEquals } from "@std/assert";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { runMethodCode, withheldChildEnvironment } from "./method_scope.ts";

const CREDENTIALS = {
  SWAMP_API_KEY: "key",
  SWAMP_API_KEY_FILE: "/run/key",
  SWAMP_SIGNIN_TOKEN: "signin",
};
const NONE = {
  SWAMP_API_KEY: undefined,
  SWAMP_API_KEY_FILE: undefined,
  SWAMP_SIGNIN_TOKEN: undefined,
};

Deno.test("withheldChildEnvironment: in method code, everything but the club credentials", () => {
  withMockedEnv({ ...CREDENTIALS, SWAMP_SERVER_TOKEN: "s", KEEP: "1" }, () => {
    const env = runMethodCode(withheldChildEnvironment);
    const {
      SWAMP_API_KEY: _k,
      SWAMP_API_KEY_FILE: _f,
      SWAMP_SIGNIN_TOKEN: _t,
      ...rest
    } = Deno.env.toObject();
    assertEquals(env, rest);
    assertEquals(env?.SWAMP_SERVER_TOKEN, "s");
    assertEquals(env?.KEEP, "1");
  });
});

Deno.test("withheldChildEnvironment: undefined outside method code", () => {
  withMockedEnv(CREDENTIALS, () => {
    runMethodCode(() => {});
    assertEquals(withheldChildEnvironment(), undefined);
  });
});

Deno.test("withheldChildEnvironment: undefined when there is no credential to withhold", () => {
  withMockedEnv(NONE, () => {
    assertEquals(runMethodCode(withheldChildEnvironment), undefined);
  });
});

Deno.test("runMethodCode: the scope follows awaits and does not reach code running beside it", async () => {
  await withMockedEnv(CREDENTIALS, async () => {
    const inside = runMethodCode(async () => {
      await Promise.resolve();
      return withheldChildEnvironment();
    });
    assertEquals(withheldChildEnvironment(), undefined);
    const env = await inside;
    assert(env);
    assertEquals(env.SWAMP_API_KEY, undefined);
  });
});
