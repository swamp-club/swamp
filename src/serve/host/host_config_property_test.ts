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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import fc from "fast-check";
import { join, resolve } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { UserError } from "../../domain/errors.ts";
import { HostConfig, type HostConfigInput } from "./host_config.ts";
import { HOST_CONFIG_FILE, hostLayout } from "./host_layout.ts";
import { matchWorkspacePath } from "./workspace_path.ts";

const arbName = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,62}$/);
const arbPrefix = fc.array(fc.stringMatching(/^[a-z0-9]{1,8}$/), {
  maxLength: 3,
}).map((segments) => segments.map((s) => `/${s}`).join(""));

Deno.test("HostConfig.childAddress: the router maps any child's address path back to its workspace", () => {
  fc.assert(
    fc.property(arbName, (name) => {
      const config = HostConfig.parse(
        "address: https://serve.example\n",
        hostLayout({ configDir: resolve("config"), dataDir: resolve("data") }),
      );
      const path = new URL(config.childAddress(name)).pathname;
      assertEquals(matchWorkspacePath(path), {
        kind: "workspace",
        name,
        path: "/",
      });
    }),
  );
});

Deno.test("HostConfig.childAddress: a proxy's prefix is kept before /w/<name>", () => {
  fc.assert(
    fc.property(arbPrefix, arbName, (prefix, name) => {
      const config = HostConfig.parse(
        `address: https://serve.example${prefix}/\n`,
        hostLayout({ configDir: resolve("config"), dataDir: resolve("data") }),
      );
      assertEquals(
        config.childAddress(name),
        `https://serve.example${prefix}/w/${name}`,
      );
    }),
  );
});

Deno.test("HostConfig.parse: any later version is refused by name, even beside keys this swamp does not know", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 2 }),
      fc.uniqueArray(fc.stringMatching(/^x-[a-z]{1,8}$/), {
        maxLength: 3,
      }),
      (version, unknownKeys) => {
        const yaml = [
          `version: ${version}`,
          ...unknownKeys.map((key) => `${key}: true`),
        ].join("\n");
        const message = assertThrows(
          () =>
            HostConfig.parse(
              yaml,
              hostLayout({
                configDir: resolve("config-dir"),
                dataDir: resolve("data-dir"),
              }),
            ),
          UserError,
        ).message;
        assertStringIncludes(message, `version ${version} needs a newer swamp`);
      },
    ),
  );
});

const LAYOUT = hostLayout({
  configDir: resolve("config"),
  dataDir: resolve("data"),
});

// relative, absolute, inside the state folder and containing it
const arbPath = fc.constantFrom(
  "repo",
  "../outside/repo",
  resolve("elsewhere", "repo"),
  resolve("elsewhere", "repo", "secret"),
  join(LAYOUT.stateDir, "inner"),
  resolve("data"),
);

// weighted toward valid settings, so both outcomes are well covered
function mostly<T>(
  valid: readonly T[],
  invalid: readonly T[],
): fc.Arbitrary<T> {
  return fc.oneof(
    { arbitrary: fc.constantFrom(...valid), weight: 4 },
    { arbitrary: fc.constantFrom(...invalid), weight: 1 },
  );
}

const arbInput = fc.record({
  version: mostly<unknown>([1], [2, 0, "1"]),
  address: mostly<unknown>(
    [
      "http://127.0.0.1:8080",
      "https://serve.example/prefix/",
      "http://localhost",
      "https://public.example",
    ],
    ["ftp://a", "not a url", "https://u:p@a", "https://a/?x=1", 7],
  ),
  listen: fc.record({
    host: mostly(["127.0.0.1", "localhost", "::1"], ["0.0.0.0", ""]),
    port: mostly<unknown>([0, 8443, 65_535], [70_000, 1.5, -1, "80"]),
    "cert-file": arbPath,
    "key-file": arbPath,
  }, { requiredKeys: [] }),
  root: arbPath,
  "trust-proxy": mostly<unknown>([true, false], ["yes"]),
  "trusted-proxy-hops": mostly<unknown>([1, 2], [0, 1.5]),
  "allow-unauthenticated-behind-proxy": fc.boolean(),
  "oauth-client": fc.record({
    id: mostly(["client"], [""]),
    "secret-file": arbPath,
  }, { requiredKeys: [] }),
}, { requiredKeys: ["address"] });

type Outcome =
  | { readonly refused: string }
  | { readonly config: Record<string, unknown> };

function outcome(build: () => HostConfig): Outcome {
  try {
    const c = build();
    return {
      config: {
        stateDir: c.stateDir,
        source: c.source,
        listen: c.listen,
        address: c.address,
        root: c.root,
        trustProxy: c.trustProxy,
        trustedProxyHops: c.trustedProxyHops,
        allowUnauthenticatedBehindProxy: c.allowUnauthenticatedBehindProxy,
        oauthClient: c.oauthClient,
      },
    };
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return { refused: error.message };
  }
}

Deno.test("HostConfig.fromValue: refuses exactly what HostConfig.parse refuses for the same settings, and builds the same config otherwise", () => {
  fc.assert(
    fc.property(arbInput, (input) => {
      const parsed = outcome(() =>
        HostConfig.parse(stringifyYaml(input), LAYOUT)
      );
      const built = outcome(() =>
        HostConfig.fromValue(input as HostConfigInput, {
          source: HOST_CONFIG_FILE,
          stateDir: LAYOUT.stateDir,
          baseDir: LAYOUT.baseDir,
        })
      );
      assertEquals(built, parsed);
    }),
    { numRuns: 500 },
  );
});
