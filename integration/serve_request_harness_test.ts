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

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { getSwampConfigDir } from "../src/infrastructure/persistence/paths.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { withServeRepo } from "./serve_request_harness.ts";

Deno.test("withServeRepo: a test reads its own empty config dir, never the developer's, and it is removed", async () => {
  const outside = getSwampConfigDir();
  let inside = "";
  await withServeRepo(async () => {
    inside = getSwampConfigDir();
    assertNotEquals(inside, outside);
    assert(await exists(inside, { isDirectory: true }));
    assertEquals(await new WorkspaceRegistryFileRepository().load(), null);
  });
  assertEquals(await exists(inside), false);
});

Deno.test("withServeRepo: a config dir the test already set is kept", async () => {
  const own = join("/nonexistent", crypto.randomUUID());
  await withMockedEnv(
    { SWAMP_CONFIG_DIR: own },
    () =>
      withServeRepo(() => {
        assertEquals(getSwampConfigDir(), own);
        return Promise.resolve();
      }),
  );
});
