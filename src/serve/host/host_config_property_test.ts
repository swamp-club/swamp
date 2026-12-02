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
import { resolve } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { HostConfig } from "./host_config.ts";
import { hostLayout } from "./host_layout.ts";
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
