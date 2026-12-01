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

import { assertEquals, assertThrows } from "@std/assert";
import { join, resolve } from "@std/path";
import { UserError } from "../domain/errors.ts";
import type { RepoMarkerData } from "../infrastructure/persistence/repo_marker_repository.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../infrastructure/persistence/path_test_helpers.ts";
import {
  assertOutsideDataDir,
  extensionCodeDirs,
  ownExtensionDirs,
} from "./extension_code_dirs.ts";

const ENV = {
  SWAMP_MODELS_DIR: undefined,
  SWAMP_BEHAVIORS_DIR: undefined,
  SWAMP_VAULTS_DIR: undefined,
  SWAMP_DATASTORES_DIR: undefined,
  SWAMP_REPORTS_DIR: undefined,
  SWAMP_WEBHOOKS_DIR: undefined,
  SWAMP_WORKFLOWS_DIR: undefined,
};

function marker(dirs: Partial<RepoMarkerData> = {}): RepoMarkerData {
  return {
    swampVersion: "0.1.0",
    initializedAt: "2026-01-01T00:00:00.000Z",
    ...dirs,
  };
}

Deno.test("ownExtensionDirs: the defaults under the repo, models with its behaviors sibling", async () => {
  await withMockedEnv(ENV, () => {
    const { baseDir, byKind } = ownExtensionDirs({
      repoDir: resolve("/repo"),
      marker: marker(),
    });
    assertPathEquals(baseDir, resolve("/repo"));
    assertEquals([...byKind], [
      ["models", [
        resolve("/repo/extensions/models"),
        resolve("/repo/extensions/behaviors"),
      ]],
      ["vaults", [resolve("/repo/extensions/vaults")]],
      ["datastores", [resolve("/repo/extensions/datastores")]],
      ["reports", [resolve("/repo/extensions/reports")]],
      ["webhooks", [resolve("/repo/extensions/webhooks")]],
    ]);
    return Promise.resolve();
  });
});

Deno.test("extensionCodeDirs: every own dir, and extension workflows under the repo whatever the extensions dir", async () => {
  await withMockedEnv(ENV, () => {
    const dirs = extensionCodeDirs({
      repoDir: resolve("/repo"),
      marker: marker({ vaultsDir: resolve("/elsewhere/vaults") }),
      extensionsDir: resolve("/ext"),
    });
    assertEquals(dirs, {
      sourceDirs: [
        resolve("/ext/extensions/models"),
        resolve("/ext/extensions/behaviors"),
        resolve("/elsewhere/vaults"),
        resolve("/ext/extensions/datastores"),
        resolve("/ext/extensions/reports"),
        resolve("/ext/extensions/webhooks"),
      ],
      workflowsDir: resolve("/repo/extensions/workflows"),
    });
    return Promise.resolve();
  });
});

Deno.test("assertOutsideDataDir: refuses the data dir and what is in it, and nothing else", () => {
  const repo = resolve("/repo");
  for (const dir of [join(repo, ".swamp"), join(repo, ".swamp", "x")]) {
    assertThrows(() => assertOutsideDataDir(dir, repo), UserError, ".swamp");
  }
  for (const dir of [repo, join(repo, ".swampy"), resolve("/other/.swamp")]) {
    assertOutsideDataDir(dir, repo);
  }
});
