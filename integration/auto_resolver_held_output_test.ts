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

import "../src/domain/models/models.ts";
import "../src/domain/vaults/vault_types.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { isAuthenticated, setAuthenticated } from "../src/cli/auth_context.ts";
import { createAutoResolveOutputAdapter } from "../src/cli/auto_resolver_adapters.ts";
import {
  getAutoResolver,
  setAutoResolver,
} from "../src/domain/extensions/auto_resolver_context.ts";
import {
  ExtensionAutoResolver,
  type ExtensionInstallerPort,
} from "../src/domain/extensions/extension_auto_resolver.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { runCliRejecting, UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

const TYPE = "@untrusted-6359/thing";

const COMMANDS = [
  {
    args: ["model", "create", TYPE, "x"],
    error: `Unknown behavior type: ${TYPE}`,
  },
  {
    args: ["vault", "create", TYPE, "x"],
    error: `Unknown vault type: ${TYPE}`,
  },
];

for (const { args, error } of COMMANDS) {
  const command = args.slice(0, 2).join(" ");
  Deno.test(`integration: a failed ${command} on a v3 datastore still says why the type did not resolve (swamp-club#6359)`, async () => {
    await withMockedEnv(
      UNSET_ENV,
      () =>
        withV3RowRepos({}, async ({ repoA }) => {
          const previous = getAutoResolver();
          const signedIn = isAuthenticated();
          setAuthenticated(true);
          setAutoResolver(
            new ExtensionAutoResolver({
              allowedCollectives: [],
              extensionLookup: {
                getExtension: () => Promise.resolve(null),
                searchExtensions: () => Promise.resolve({ extensions: [] }),
              },
              extensionInstaller: {
                findFailedLocalSource: () => null,
              } as unknown as ExtensionInstallerPort,
              output: createAutoResolveOutputAdapter("json"),
            }),
          );
          const stdout: string[] = [];
          try {
            const failure = await runCliRejecting({
              args: [...args, "--json", "--repo-dir", repoA],
            }, stdout);
            assertStringIncludes(String(failure), error);
          } finally {
            setAutoResolver(previous);
            setAuthenticated(signedIn);
          }
          assertEquals(stdout.map((line) => JSON.parse(line)), [{
            event: "auto_resolve",
            status: "failed",
            type: TYPE,
            reason: "collective_not_trusted",
            collective: "untrusted-6359",
          }]);
        }),
    );
  });
}
