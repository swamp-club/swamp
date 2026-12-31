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

import { assertEquals, assertRejects } from "@std/assert";
import { UserError } from "../domain/errors.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import { ProfileFileRepository } from "../infrastructure/persistence/profile_file_repository.ts";
import {
  getActiveProfile,
  setActiveProfile,
} from "../infrastructure/profile/active_profile_state.ts";
import { activateProfile } from "./active_profile.ts";

Deno.test("activateProfile: a bad profile stops every command but the ones that must still answer", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await new ProfileFileRepository(dir).update("good", { logLevel: "debug" });
    const start = (
      profile: string | undefined,
      command: string,
      { hook = false, args = [command] } = {},
    ) =>
      withMockedEnv(
        { SWAMP_CONFIG_DIR: dir, SWAMP_PROFILE: profile },
        () => activateProfile(args, command, hook),
      );

    for (const command of ["data", "workflow", "serve", "audit"]) {
      await assertRejects(() => start("bad", command), UserError);
    }
    for (const command of ["", "help", "version", "completions", "profile"]) {
      assertEquals(await start("bad", command), false);
      assertEquals(getActiveProfile(), undefined);
    }
    assertEquals(await start("bad", "audit", { hook: true }), false);
    assertEquals(
      await start("bad", "data", { args: ["data", "--help"] }),
      false,
    );
    await assertRejects(
      () => start("bad", "data", { args: ["data", "--", "--help"] }),
      UserError,
    );

    assertEquals(await start("good", "data"), true);
    assertEquals(getActiveProfile()?.profile.name, "good");
    assertEquals(await start(undefined, "data"), true);
    assertEquals(getActiveProfile(), undefined);
  } finally {
    setActiveProfile(undefined);
    await Deno.remove(dir, { recursive: true });
  }
});
