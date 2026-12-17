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
import {
  isJsonLogLineCommand,
  isValueOnlyStdoutCommand,
} from "./stdout_contract.ts";
import { ROOT_SERVE, workspaceServe } from "../domain/serve/managed_serve.ts";
import { serveChildArgs } from "../serve/host/serve_process.ts";
import { extractCommandInfo } from "./telemetry_integration.ts";

Deno.test("isValueOnlyStdoutCommand: only the listed commands claim stdout", () => {
  assertEquals(
    isValueOnlyStdoutCommand({ command: "invite", subcommand: "link" }),
    true,
  );
  assertEquals(isValueOnlyStdoutCommand({ command: "first-rule" }), true);
  assertEquals(
    isValueOnlyStdoutCommand({ command: "vault", subcommand: "read-secret" }),
    true,
  );

  assertEquals(
    isValueOnlyStdoutCommand({
      command: "worker",
      subcommand: "exec-dispatch",
    }),
    true,
  );
  assertEquals(
    isValueOnlyStdoutCommand({ command: "worker", subcommand: "connect" }),
    false,
  );

  assertEquals(isValueOnlyStdoutCommand({ command: "invite" }), false);
  assertEquals(isValueOnlyStdoutCommand({ command: "vault" }), false);

  // A sibling subcommand of a listed group must not inherit the contract.
  assertEquals(
    isValueOnlyStdoutCommand({ command: "vault", subcommand: "list" }),
    false,
  );

  // `swamp version` prints its line through the logger to stdout, and must
  // keep doing so — this is the case that rules out flipping the default.
  assertEquals(isValueOnlyStdoutCommand({ command: "version" }), false);
  assertEquals(
    isValueOnlyStdoutCommand({ command: "model", subcommand: "list" }),
    false,
  );
});

Deno.test("isValueOnlyStdoutCommand: holds across the argv forms callers actually type", () => {
  // driven through extractCommandInfo, as runCli reaches this predicate: a
  // parser bug on --log-level=debug invite link could disable the whole fix
  // while hand-written cases pass
  const valueOnly = [
    ["invite", "link"],
    ["invite", "link", "-v"],
    ["invite", "-v", "link"],
    ["-q", "invite", "link"],
    ["--log-level", "debug", "invite", "link"],
    ["--log-level=debug", "invite", "link"],
    ["--repo-dir=/tmp/x", "invite", "link"],
    ["--repo-dir", "/tmp/x", "invite", "link"],
    ["first-rule"],
    ["first-rule", "-v"],
    ["--log-level=debug", "first-rule"],
    ["vault", "read-secret", "myvault", "mykey"],
    ["--log-level=debug", "vault", "read-secret", "myvault", "mykey"],
    ["repo", "schema", "get"],
    ["repo", "schema", "get", "-v"],
    ["--log-level=debug", "repo", "schema", "get", "--json"],
  ];

  for (const args of valueOnly) {
    assertEquals(
      isValueOnlyStdoutCommand(extractCommandInfo(args)),
      true,
      `expected value-on-stdout: ${JSON.stringify(args)}`,
    );
  }

  const prose = [
    ["version"],
    ["-v", "version"],
    ["invite"],
    ["vault", "list"],
    ["--log-level=debug", "vault", "list"],
    ["model", "method", "run", "greeter", "greet"],
  ];

  for (const args of prose) {
    assertEquals(
      isValueOnlyStdoutCommand(extractCommandInfo(args)),
      false,
      `expected prose stdout: ${JSON.stringify(args)}`,
    );
  }
});

Deno.test("isJsonLogLineCommand: serve host writes its log into its JSON stream, plain serve does not", () => {
  for (
    const argv of [
      ["serve", "host"],
      ["serve", "host", "--json"],
      ["--json", "serve", "host"],
      ["--log-level=debug", "serve", "host", "--json"],
    ]
  ) {
    assertEquals(
      isJsonLogLineCommand(extractCommandInfo(argv)),
      true,
      argv.join(" "),
    );
  }
  for (
    const argv of [
      ["serve"],
      ["serve", "--json"],
      ["serve", "reload"],
      ["serve", "host", "daemon", "status", "--json"],
      ["serve", "host", "--json", "daemon", "enable"],
      ["model", "list", "--json"],
    ]
  ) {
    assertEquals(
      isJsonLogLineCommand(extractCommandInfo(argv)),
      false,
      argv.join(" "),
    );
  }
});

Deno.test("isJsonLogLineCommand: the arguments a host starts its children with ask for log lines, and no less does", () => {
  const spec = {
    repoDir: "/host/repo",
    address: "https://serve.example/w/edge-dns",
    trustedHost: "serve.example",
    env: {},
  };
  const oauthClient = { id: "client-123", secretFile: "/run/secrets/oauth" };
  const hostWorkspaces = { dir: "/host/state", address: spec.address };
  const rootAddress = "https://serve.example";
  const children = [
    { ...spec, id: ROOT_SERVE, hostWorkspaces },
    { ...spec, id: ROOT_SERVE, hostWorkspaces, oauthClient },
    {
      ...spec,
      id: ROOT_SERVE,
      hostWorkspaces: { ...hostWorkspaces, console: true as const },
    },
    { ...spec, id: workspaceServe("edge-dns") },
    { ...spec, id: workspaceServe("edge-dns"), rootAddress, oauthClient },
  ].map(serveChildArgs);

  for (const argv of children) {
    assertEquals(
      isJsonLogLineCommand(extractCommandInfo(argv)),
      true,
      argv.join(" "),
    );
    const without = argv.filter((arg) => arg !== "--json-log-lines");
    assertEquals(without.length, argv.length - 1);
    assertEquals(
      isJsonLogLineCommand(extractCommandInfo(without)),
      false,
      without.join(" "),
    );
  }
  assertEquals(
    isJsonLogLineCommand(
      extractCommandInfo(["model", "list", "--json", "--json-log-lines"]),
    ),
    false,
  );
});
