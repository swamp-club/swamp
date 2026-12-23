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
import { evaluateExtensionTypeTrust } from "./extension_type_trust.ts";

Deno.test("evaluateExtensionTypeTrust: a local type is trusted with an empty list", () => {
  assertEquals(
    evaluateExtensionTypeTrust("@acme/hook", { kind: "local" }, []),
    { trusted: true },
  );
});

Deno.test("evaluateExtensionTypeTrust: a pulled type needs its own collective trusted", () => {
  const origin = { kind: "pulled", extensionName: "@acme/hooks" } as const;
  assertEquals(evaluateExtensionTypeTrust("@acme/hook", origin, ["swamp"]), {
    trusted: false,
    collective: "acme",
  });
  assertEquals(
    evaluateExtensionTypeTrust("@acme/hook", origin, ["swamp", "acme"]),
    { trusted: true },
  );
});

Deno.test("evaluateExtensionTypeTrust: a pulled type needs its owning extension collective trusted", () => {
  assertEquals(
    evaluateExtensionTypeTrust(
      "@swamp/hook",
      { kind: "pulled", extensionName: "@evil/hooks" },
      ["swamp"],
    ),
    { trusted: false, collective: "evil" },
  );
});

Deno.test("evaluateExtensionTypeTrust: unknown origin is judged as pulled", () => {
  assertEquals(evaluateExtensionTypeTrust("@acme/hook", undefined, []), {
    trusted: false,
    collective: "acme",
  });
  assertEquals(evaluateExtensionTypeTrust("@acme/hook", undefined, ["acme"]), {
    trusted: true,
  });
});

Deno.test("evaluateExtensionTypeTrust: compares collectives case-insensitively", () => {
  assertEquals(
    evaluateExtensionTypeTrust("@Acme/hook", { kind: "pulled" }, ["ACME"]),
    { trusted: true },
  );
});
