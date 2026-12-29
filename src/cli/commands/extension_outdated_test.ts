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
import type { ExtensionUpdateStatus } from "../../domain/extensions/extension_update_service.ts";
import {
  cachedLatestVersion,
  filterOutdated,
  hasNewerVersion,
} from "./extension_outdated.ts";

Deno.test("filterOutdated: keeps update_available", () => {
  const input: ExtensionUpdateStatus[] = [
    {
      status: "update_available",
      name: "@ns/foo",
      installedVersion: "1.0.0",
      latestVersion: "2.0.0",
    },
  ];
  const out = filterOutdated(input);
  assertEquals(out.length, 1);
  assertEquals(out[0].status, "update_available");
});

Deno.test("filterOutdated: drops up_to_date", () => {
  const input: ExtensionUpdateStatus[] = [
    {
      status: "up_to_date",
      name: "@ns/foo",
      installedVersion: "1.0.0",
      latestVersion: "1.0.0",
    },
    {
      status: "update_available",
      name: "@ns/bar",
      installedVersion: "1.0.0",
      latestVersion: "2.0.0",
    },
  ];
  const out = filterOutdated(input);
  assertEquals(out.length, 1);
  assertEquals(out[0].name, "@ns/bar");
});

Deno.test("filterOutdated: keeps not_found and failed for visibility", () => {
  const input: ExtensionUpdateStatus[] = [
    {
      status: "not_found",
      name: "@ns/missing",
      installedVersion: "1.0.0",
      error: "404",
    },
    {
      status: "failed",
      name: "@ns/broken",
      installedVersion: "1.0.0",
      error: "boom",
    },
  ];
  const out = filterOutdated(input);
  assertEquals(out.length, 2);
});

Deno.test("filterOutdated: hasUpdateAvailable semantic — only update_available drives exit code", () => {
  const noUpdates: ExtensionUpdateStatus[] = [
    {
      status: "not_found",
      name: "@ns/x",
      installedVersion: "1.0.0",
      error: "404",
    },
    {
      status: "failed",
      name: "@ns/y",
      installedVersion: "1.0.0",
      error: "boom",
    },
  ];
  const filtered = filterOutdated(noUpdates);
  const hasUpdateAvailable = filtered.some(
    (s) => s.status === "update_available",
  );
  assertEquals(
    hasUpdateAvailable,
    false,
    "only not_found/failed should NOT trip exit 1",
  );

  const withUpdate: ExtensionUpdateStatus[] = [
    ...noUpdates,
    {
      status: "update_available",
      name: "@ns/z",
      installedVersion: "1.0.0",
      latestVersion: "2.0.0",
    },
  ];
  assertEquals(
    filterOutdated(withUpdate).some(
      (s) => s.status === "update_available",
    ),
    true,
  );
});

Deno.test("filterOutdated: keeps held, and a held extension with a newer version counts as outdated", () => {
  const heldBehind: ExtensionUpdateStatus = {
    status: "held",
    name: "@ns/shared",
    installedVersion: "2026.01.01.1",
    latestVersion: "2026.02.01.1",
    pinnedBy: [],
    reason:
      "pins unknown: the dependencies of @ns/u2 cannot be read in this checkout; run swamp extension install",
  };
  const heldAbove: ExtensionUpdateStatus = {
    status: "held",
    name: "@ns/pd",
    installedVersion: "2026.03.01.1",
    latestVersion: null,
    pinnedBy: [{ by: "@ns/pp", version: "2026.02.01.1" }],
    reason: "installed 2026.03.01.1 is newer than the pin, not downgraded",
  };
  assertEquals(filterOutdated([heldBehind, heldAbove]), [
    heldBehind,
    heldAbove,
  ]);
  assertEquals(hasNewerVersion(heldBehind), true);
  assertEquals(hasNewerVersion(heldAbove), false);
});

Deno.test("cachedLatestVersion: a move to a pin is not cached as the registry's latest", () => {
  assertEquals(
    cachedLatestVersion({
      status: "update_available",
      name: "@ns/pd",
      installedVersion: "2026.01.01.1",
      latestVersion: "2026.02.01.1",
      pinnedBy: [{ by: "@ns/pp", version: "2026.02.01.1" }],
    }),
    null,
  );
  assertEquals(
    cachedLatestVersion({
      status: "update_available",
      name: "@ns/a",
      installedVersion: "2026.01.01.1",
      latestVersion: "2026.03.01.1",
    }),
    "2026.03.01.1",
  );
});

Deno.test("cachedLatestVersion: a held extension with nothing newer caches its installed version", () => {
  assertEquals(
    cachedLatestVersion({
      status: "held",
      name: "@ns/shared",
      installedVersion: "2026.03.01.1",
      latestVersion: null,
      pinnedBy: [{ by: "@ns/u", version: "2026.01.01.1" }],
      reason: "installed newer than its pin",
    }),
    "2026.03.01.1",
  );
});
