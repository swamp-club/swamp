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
import { join } from "@std/path";
import { WorkspaceRegistry } from "../../domain/workspace/workspace_registry.ts";
import { importedWorkspaceName } from "./workspace_store.ts";

function registryOf(...names: string[]): WorkspaceRegistry {
  return WorkspaceRegistry.fromEntries(
    names.map((name) => ({
      name,
      path: join("/srv", `${name}-folder`),
      createdAt: "2026-01-01T00:00:00.000Z",
    })),
  );
}

Deno.test("importedWorkspaceName: names a free folder after its slug", () => {
  assertEquals(
    importedWorkspaceName(registryOf(), join("/code", "My Infra")),
    "my-infra",
  );
});

Deno.test("importedWorkspaceName: suffixes a taken name with the first free number", () => {
  assertEquals(
    importedWorkspaceName(
      registryOf("infra", "infra-2"),
      join("/code", "infra"),
    ),
    "infra-3",
  );
});

Deno.test("importedWorkspaceName: keeps a suffixed name within 63 characters", () => {
  const long = "a".repeat(63);
  const name = importedWorkspaceName(registryOf(long), join("/code", long));
  assertEquals(name, `${"a".repeat(61)}-2`);
});

Deno.test("importedWorkspaceName: names a folder with no usable characters workspace", () => {
  assertEquals(
    importedWorkspaceName(registryOf(), join("/code", "___")),
    "workspace",
  );
});
