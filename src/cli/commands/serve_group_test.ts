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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  HOST_ADDRESS_FLAG,
  HOST_WORKSPACES_DIR_FLAG,
  HOSTED_WORKSPACE_FLAG,
  JSON_LOG_LINES_FLAG,
  ROOT_ADDRESS_FLAG,
  ROOT_LISTENER_FLAG,
} from "../../serve/host/serve_process.ts";
import { buildCliSchema } from "../cli_schema.ts";
import { createServeCommand } from "./serve_group.ts";
import { createServeHostCommand } from "./serve_host_group.ts";
import { createServeWorkspaceCommand } from "./serve_workspace.ts";
import "../../domain/models/models.ts";

await initializeLogging({});

const PREVIEW = "(serve workspaces are a preview feature)";

Deno.test("createServeCommand: lists host and workspace, and hides provision-workspace", async () => {
  const { root } = buildCliSchema(await createServeCommand(), "test");
  const listed = root.subcommands.map((command) => command.name);
  assert(listed.includes("host"), `host is not in ${listed}`);
  assert(listed.includes("workspace"), `workspace is not in ${listed}`);
  assert(!listed.includes("provision-workspace"));
});

Deno.test("createServeCommand: the flags a host passes its children stay hidden", async () => {
  const serve = await createServeCommand();
  const flags = (includeHidden: boolean) =>
    buildCliSchema(serve, "test", { includeHidden }).root.options
      .map((option) => option.flags);
  const visible = flags(false);
  const all = flags(true);
  for (
    const flag of [
      "--exit-on-stdin-close",
      HOST_WORKSPACES_DIR_FLAG,
      HOST_ADDRESS_FLAG,
      ROOT_ADDRESS_FLAG,
      ROOT_LISTENER_FLAG,
      HOSTED_WORKSPACE_FLAG,
      JSON_LOG_LINES_FLAG,
    ]
  ) {
    assert(all.includes(flag), `serve has no ${flag}`);
    assert(!visible.includes(flag), `${flag} is listed`);
  }
});

Deno.test("createServeCommand: a path to a host subcommand builds a listed group", async () => {
  const serve = await createServeCommand(["host", "daemon"]);
  assertEquals(
    serve.getCommands(false).map((command: { getName(): string }) =>
      command.getName()
    ),
    ["host"],
  );
});

Deno.test("serve host and serve workspace: the listed line says they are a preview", async () => {
  for (
    const command of [
      await createServeHostCommand(),
      await createServeWorkspaceCommand(),
    ]
  ) {
    assertStringIncludes(command.getDescription().split("\n")[0], PREVIEW);
  }
});

Deno.test("serve host: the help states the open root, the shared environment, the replaced OAuth client and no compatibility", async () => {
  const help = (await createServeHostCommand()).getDescription();
  assertStringIncludes(help, "in auth mode none, serve's default, anyone");
  assertStringIncludes(help, "run code as the host's user");
  assertStringIncludes(help, "sees the host's whole environment");
  assertStringIncludes(help, "replaces a root's own client");
  assertStringIncludes(help, "no compatibility promised");
});
