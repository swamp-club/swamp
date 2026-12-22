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

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  APP_DEVICE_CAPABILITIES,
  APP_READ_CAPABILITIES,
} from "@swamp-club/app-sdk/capabilities";
import {
  CAPABILITY_PLATFORM,
  declaredPlatformProblem,
  PlatformFieldSchema,
  platformRefusal,
  platformRequirement,
} from "./app_platform.ts";

Deno.test("platformRequirement: a major alone needs nothing past its first minor", () => {
  assertEquals(platformRequirement(1), { major: 1, minor: 0 });
  assertEquals(platformRequirement("1.4"), { major: 1, minor: 4 });
});

Deno.test("PlatformFieldSchema: only a major or a major.minor", () => {
  assertEquals(PlatformFieldSchema.safeParse("1.4").success, true);
  for (const bad of ["1.4.2", "v1", "0", 0, 1.5, "^1"]) {
    assertEquals(
      PlatformFieldSchema.safeParse(bad).success,
      false,
      String(bad),
    );
  }
});

Deno.test("platformRefusal: says what to do for each mismatch", () => {
  const held = [{ major: 1, minor: 3 }, { major: 2, minor: 0 }];
  assertEquals(platformRefusal({ major: 1, minor: 2 }, held), null);
  assertStringIncludes(
    platformRefusal({ major: 1, minor: 4 }, held) ?? "",
    "has 1.3. Upgrade swamp.",
  );
  assertStringIncludes(
    platformRefusal({ major: 3, minor: 0 }, held) ?? "",
    "does not have",
  );
  assertStringIncludes(
    platformRefusal({ major: 1, minor: 0 }, [{ major: 2, minor: 0 }]) ?? "",
    "Rebuild it against platform 2",
  );
});

Deno.test("platformRefusal: a build without any platform says so instead of asking for an upgrade", () => {
  const refusal = platformRefusal({ major: 1, minor: 4 }, []) ?? "";
  assertStringIncludes(refusal, "this swamp build has no app platform");
  assertEquals(refusal.includes("Upgrade swamp"), false);
});

Deno.test("CAPABILITY_PLATFORM: names a platform for every capability", () => {
  assertEquals(
    Object.keys(CAPABILITY_PLATFORM).sort(),
    [...APP_READ_CAPABILITIES, ...APP_DEVICE_CAPABILITIES].sort(),
  );
});

Deno.test("declaredPlatformProblem: microphone needs platform 1.7", () => {
  const problem = declaredPlatformProblem({
    platform: { major: 1, minor: 6 },
    capabilities: ["microphone"],
  }) ?? "";
  assertStringIncludes(problem, 'platform: "1.7"');
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 7 },
      capabilities: ["microphone"],
    }),
    null,
  );
});

Deno.test("declaredPlatformProblem: federation:read needs platform 1.6", () => {
  for (const platform of [{ major: 1, minor: 0 }, { major: 1, minor: 5 }]) {
    assertEquals(
      declaredPlatformProblem({
        platform,
        capabilities: ["data:read", "federation:read"],
      }),
      `It asks for federation:read, added in app platform 1.6, but app.yaml declares platform ${
        platform.minor === 0 ? "1" : "1.5"
      }. Set platform: "1.6" in app.yaml.`,
    );
  }
});

Deno.test("declaredPlatformProblem: a platform at or past the capability's covers it", () => {
  for (
    const platform of [
      { major: 1, minor: 6 },
      { major: 1, minor: 99 },
      { major: 2, minor: 0 },
    ]
  ) {
    assertEquals(
      declaredPlatformProblem({ platform, capabilities: ["federation:read"] }),
      null,
    );
  }
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 0 },
      capabilities: ["runs:read", "data:read", "catalog:read"],
    }),
    null,
  );
});

Deno.test("declaredPlatformProblem: a capability it does not know is left to the descriptor", () => {
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 0 },
      capabilities: ["toString"],
    }),
    null,
  );
});

Deno.test("declaredPlatformProblem: files:read needs platform 1.8", () => {
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 7 },
      capabilities: ["files:read"],
    }),
    'It asks for files:read, added in app platform 1.8, but app.yaml declares platform 1.7. Set platform: "1.8" in app.yaml.',
  );
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 8 },
      capabilities: ["files:read"],
    }),
    null,
  );
});

Deno.test("declaredPlatformProblem: clipboard:write needs platform 1.9", () => {
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 8 },
      capabilities: ["clipboard:write"],
    }),
    'It asks for clipboard:write, added in app platform 1.9, but app.yaml declares platform 1.8. Set platform: "1.9" in app.yaml.',
  );
  assertEquals(
    declaredPlatformProblem({
      platform: { major: 1, minor: 9 },
      capabilities: ["clipboard:write"],
    }),
    null,
  );
});

Deno.test("declaredPlatformProblem: a methods entry for every behavior of a type needs platform 1.10", () => {
  const declared = (minor: number, behavior?: string) =>
    declaredPlatformProblem({
      platform: { major: 1, minor },
      capabilities: [],
      methods: [{
        ...(behavior !== undefined ? { behavior } : {}),
        type: "@swamp/agent",
      }],
    });
  assertEquals(
    declared(9),
    'It grants methods on any behavior of type @swamp/agent, added in app platform 1.10, but app.yaml declares platform 1.9. Set platform: "1.10" in app.yaml.',
  );
  assertEquals(declared(10), null);
  assertEquals(declared(0, "board"), null);
});

Deno.test("declaredPlatformProblem: downloads:write needs platform 1.15", () => {
  const problem = (minor: number) =>
    declaredPlatformProblem({
      platform: { major: 1, minor },
      capabilities: ["downloads:write"],
    });
  assertStringIncludes(problem(14) ?? "", 'Set platform: "1.15" in app.yaml.');
  assertEquals(problem(15), null);
});
