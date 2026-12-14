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
import { join, resolve } from "@std/path";
import {
  assertPathEquals,
  withMockedEnv,
} from "../../infrastructure/persistence/path_test_helpers.ts";
import { hostLayout } from "../../serve/host/host_layout.ts";
import { hostStateDir } from "./serve_host_status.ts";

Deno.test("hostStateDir: is the host's state folder under SWAMP_HOME, and creates nothing", async () => {
  const home = await Deno.makeTempDir();
  try {
    const stateDir = await withMockedEnv(
      { SWAMP_HOME: home, SWAMP_CONFIG_DIR: join(home, "config") },
      () => Promise.resolve(hostStateDir()),
    );
    assertPathEquals(
      stateDir,
      hostLayout({ configDir: join(home, "config"), dataDir: home }).stateDir,
    );
    assertEquals(resolve(stateDir).startsWith(resolve(home)), true);
    assertEquals(
      (await Array.fromAsync(Deno.readDir(home))).map((e) => e.name),
      [],
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(home, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(home, { recursive: true });
    }
  }
});
