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
import { join } from "@std/path";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { serveConfigVersion2Readiness } from "./serve_config.ts";

await initializeLogging({});

function withRepo<T>(yaml: string | null, fn: (dir: string) => T): T {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-readiness-" });
  try {
    Deno.mkdirSync(join(dir, ".swamp"), { recursive: true });
    if (yaml !== null) {
      Deno.writeTextFileSync(join(dir, ".swamp", "serve.yaml"), yaml);
    }
    return fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch { /* EBUSY until V8 releases native handles */ }
    } else {
      Deno.removeSync(dir, { recursive: true });
    }
  }
}

const readiness = (yaml: string | null) =>
  withRepo(yaml, (dir) => serveConfigVersion2Readiness(undefined, dir));

Deno.test("serveConfigVersion2Readiness: a clean version 1 file is ready", () => {
  const report = readiness("port: 9090\nauth:\n  mode: token\n");
  assertEquals(report?.version, 1);
  assertEquals(report?.ready, true);
  assertEquals(report?.refusals, []);
});

Deno.test("serveConfigVersion2Readiness: lists every key version 2 would refuse, in one pass, with suggestions", () => {
  const report = readiness(
    [
      "prot: 9090",
      "auth:",
      "  mod: token",
      "tls:",
      "  certfile: x",
      "triggers:",
      "  nightly:",
      "    schedule: '0 0 * * *'",
      "    catchup: skip",
      "webhooks:",
      "  - route: /a",
      "    workflow: w",
      "    secret: s",
      "    shceme: github",
      "audit:",
      "  sinks:",
      "    - type: webhook",
      "      url: https://audit.example",
      "      auth:",
      "        type: bearer",
      "        tokne: t",
      "",
    ].join("\n"),
  );
  assertEquals(report?.ready, false);
  assertEquals(
    report?.refusals.map((r) => r.key).sort(),
    [
      "audit.sinks[0].auth.tokne",
      "auth.mod",
      "prot",
      "tls.certfile",
      "triggers.nightly.catchup",
      "webhooks[0].shceme",
    ],
  );
  const suggestion = (key: string) =>
    report?.refusals.find((r) => r.key === key)?.suggestion;
  assertEquals(suggestion("prot"), "port");
  assertEquals(suggestion("auth.mod"), "auth.mode");
  assertEquals(
    suggestion("triggers.nightly.catchup"),
    "triggers.nightly.catchUp",
  );
  assertEquals(
    suggestion("audit.sinks[0].auth.tokne"),
    "audit.sinks[0].auth.token",
  );
});

Deno.test("serveConfigVersion2Readiness: free-form maps stay open", () => {
  const report = readiness(
    "triggers:\n  nightly:\n    inputs:\n      anything: 1\n",
  );
  assertEquals(report?.refusals, []);
});

Deno.test("serveConfigVersion2Readiness: a version 2 file is ready, and an unknown key in it still refuses", () => {
  assertEquals(readiness("version: 2\nport: 9090\n")?.ready, true);
  assertThrows(
    () => readiness("version: 2\nprot: 9090\n"),
    Error,
    "Unknown key prot",
  );
});

Deno.test("serveConfigVersion2Readiness: an error version 1 raises still throws, and no file is null", () => {
  assertThrows(() => readiness("port: not-a-number\n"), Error, "port");
  assertEquals(readiness(null), null);
});

Deno.test("serveConfigVersion2Readiness: a federation block in a version 1 file is checked as version 2 would", () => {
  const report = readiness("federation:\n  role: hub\n  nmae: central\n");
  assertEquals(report?.refusals.map((r) => r.key), ["federation.nmae"]);
});

Deno.test("serveConfigVersion2Readiness: a malformed federation block in a version 1 file is a refusal, not an error", () => {
  for (
    const block of [
      "federation: {}\n",
      "federation:\n  role: hub\n  hub: https://hub.example\n",
      "federation:\n  hub: http://hub.example\n",
    ]
  ) {
    const report = readiness(`port: 9090\n${block}`);
    assertEquals(report?.ready, false, block);
    assertEquals(report?.refusals.map((r) => r.key), ["federation"], block);
  }
});
