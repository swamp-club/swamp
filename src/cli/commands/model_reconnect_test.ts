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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { Command, StringType } from "@cliffy/command";
import { join } from "@std/path";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import {
  resetServeUpstreamCommandPath,
  setServeUpstreamCommandPath,
} from "../serve_upstream.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

Deno.test("createModelReconnectCommand: both spellings name reconnect and take --id and --yes", async () => {
  const m = await import("./model_reconnect.ts");
  for (
    const syntax of [m.BEHAVIOR_RECONNECT_SYNTAX, m.MODEL_RECONNECT_SYNTAX]
  ) {
    const command = m.createModelReconnectCommand(syntax);
    assertEquals(command.getName(), "reconnect");
    assertEquals(command.getOption("id") !== undefined, true);
    assertEquals(command.getOption("yes") !== undefined, true);
    assertStringIncludes(command.getDescription(), "reconnect_refused");
  }
});

Deno.test("createModelReconnectCommand: registered under the behavior group", async () => {
  const { BEHAVIOR_ROUTES, MODEL_ROUTES } = await import("./model_routes.ts");
  for (const routes of [BEHAVIOR_ROUTES, MODEL_ROUTES]) {
    const route = routes.find((r) => r.name === "reconnect");
    assertEquals(route?.module, "src/cli/commands/model_reconnect.ts");
  }
});

Deno.test("reconnect: refused as format 3 on a checkout that reaches its datastore through serve (swamp-club#6439)", async () => {
  const m = await import("./model_reconnect.ts");
  const dir = await Deno.makeTempDir({ prefix: "swamp-reconnect-test-" });
  setServeUpstreamCommandPath(["behavior", "reconnect"]);
  try {
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      [
        "swampVersion: 20260101.000000.0",
        'initializedAt: "2026-01-01T00:00:00.000Z"',
        "datastore:",
        "  type: filesystem",
        "  path: missing-store",
        "  format: 3",
        "serverAddress: http://serve.test:9090",
        "",
      ].join("\n"),
    );
    const { result: error, calls } = await withMockedFetch(
      () => new Response("serve was asked", { status: 500 }),
      () =>
        withMockedEnv(
          {
            SWAMP_SERVE_URL: undefined,
            SWAMP_SERVER_URL: undefined,
            SWAMP_SERVER_TOKEN: undefined,
            SWAMP_SERVER_TOKEN_FILE: undefined,
            SWAMP_DATASTORE: undefined,
            SWAMP_CONFIG_DIR: join(dir, "config"),
          },
          () =>
            assertRejects(
              () =>
                new Command()
                  .globalType("behavior_name", new StringType())
                  .globalOption("--json", "JSON output")
                  .command(
                    "reconnect",
                    m.createModelReconnectCommand(m.BEHAVIOR_RECONNECT_SYNTAX),
                  )
                  .parse(["reconnect", "bd-7", "--repo-dir", dir, "--json"]),
              UserError,
              "not available on a format 3 (v3) datastore",
            ),
        ),
    );
    assertEquals(error.code, "reconnect_refused");
    assertEquals(calls.length, 0);
  } finally {
    resetServeUpstreamCommandPath();
    await Deno.remove(dir, { recursive: true });
  }
});
