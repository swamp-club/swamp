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
import { resolve } from "@std/path";
import { createRootCommand } from "../mod.ts";
import { ProfileFileRepository } from "../../infrastructure/persistence/profile_file_repository.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { profileCommand } from "./profile.ts";

await initializeLogging({});

Deno.test("profile set: every option is accepted beside the root's global options", async () => {
  const dir = await Deno.makeTempDir();
  const log = console.log;
  console.log = () => {};
  try {
    await withMockedEnv({ SWAMP_CONFIG_DIR: dir }, async () => {
      // deno-fmt-ignore
      await createRootCommand(false).command("profile", profileCommand).parse([
        "profile", "set", "p", "--json",
        "--description", "d",
        "--server", "wss://p.example:9090",
        "--token-file", "secrets/t",
        "--ca-cert", "~/c",
        "--extra-headers-file", resolve("/h"),
        "--timeout-ms", "5",
        "--default-log-level", "debug",
        "--usage-telemetry", "disabled",
        "--telemetry-endpoint", "https://t.example",
        "--explicit-only",
      ]);
    });
    assertEquals(
      (await new ProfileFileRepository(dir).find("p"))?.settings,
      {
        description: "d",
        server: "wss://p.example:9090",
        tokenFile: resolve(Deno.cwd(), "secrets", "t"),
        caCert: "~/c",
        extraHeadersFile: resolve("/h"),
        timeoutMs: 5,
        logLevel: "debug",
        telemetry: "disabled",
        telemetryEndpoint: "https://t.example",
        explicitOnly: true,
      },
    );
  } finally {
    console.log = log;
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});

Deno.test("profile set --unset: takes a flag's spelling or the key's", async () => {
  const dir = await Deno.makeTempDir();
  const log = console.log;
  console.log = () => {};
  try {
    const repository = new ProfileFileRepository(dir);
    await repository.update("p", {
      server: "wss://p.example",
      caCert: "c",
      logLevel: "debug",
      explicitOnly: true,
    });
    await withMockedEnv({ SWAMP_CONFIG_DIR: dir }, async () => {
      // deno-fmt-ignore
      await createRootCommand(false).command("profile", profileCommand).parse([
        "profile", "set", "p", "--json",
        "--unset", "ca-cert",
        "--unset", "logLevel",
        "--unset", "explicit-only",
      ]);
    });
    assertEquals((await repository.find("p"))?.settings, {
      server: "wss://p.example",
    });
  } finally {
    console.log = log;
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});
