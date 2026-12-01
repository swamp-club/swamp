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
import { buildCommandTree } from "./mod.ts";
import {
  promotedWorkspaceArgument,
  resolveStartupRepo,
  type StartupRepoDeps,
} from "./startup_repo.ts";

const tree = await buildCommandTree();

const OPTIONS: readonly (readonly string[])[] = [
  ["--server", "https://host"],
  ["--server=https://host"],
  ["--name", "other"],
  ["--name=other"],
  ["--ca-cert", "/tmp/ca.pem"],
  ["--existing"],
  ["--dry-run"],
  ["--json"],
  ["--log-level", "debug"],
  ["-q"],
  ["-vq"],
  ["--no-color"],
];

function named(args: readonly string[]) {
  return promotedWorkspaceArgument(tree, ["workspace", "promote", ...args]);
}

Deno.test("promotedWorkspaceArgument: finds the name before and after every option", () => {
  for (const option of OPTIONS) {
    assertEquals(named(["edge", ...option]), { name: "edge" });
    assertEquals(named([...option, "edge"]), { name: "edge" });
  }
  assertEquals(named([...OPTIONS.flat(), "edge"]), { name: "edge" });
  assertEquals(named(["edge", ...OPTIONS.flat()]), { name: "edge" });
});

Deno.test("promotedWorkspaceArgument: finds it with global options before the command", () => {
  for (const before of [["--json"], ["-vq"], ["--log-level", "debug"]]) {
    assertEquals(
      promotedWorkspaceArgument(tree, [
        ...before,
        "workspace",
        "promote",
        "edge",
      ]),
      { name: "edge" },
    );
  }
});

Deno.test("promotedWorkspaceArgument: takes the word after -- and the first of several", () => {
  assertEquals(named(["--dry-run", "--", "edge"]), { name: "edge" });
  assertEquals(named(["edge", "prod"]), { name: "edge" });
  assertEquals(named(["edge", "--", "prod"]), { name: "edge" });
});

Deno.test("promotedWorkspaceArgument: a workspace named as a command word is still a name", () => {
  assertEquals(named(["list"]), { name: "list" });
  assertEquals(named(["edge", "promote"]), { name: "edge" });
});

Deno.test("promotedWorkspaceArgument: no name is told apart from another command", () => {
  assertEquals(named([]), { name: undefined });
  assertEquals(named(["--server", "edge"]), { name: undefined });
  for (
    const args of [
      [],
      ["workspace"],
      ["workspace", "get", "promote"],
      ["extension", "promote", "edge"],
      ["model", "get", "workspace", "promote", "edge"],
      ["help", "workspace", "promote", "edge"],
    ]
  ) {
    assertEquals(promotedWorkspaceArgument(tree, args), undefined);
  }
});

function deps(extensionsDir?: string): StartupRepoDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    workspaceFolder: (name) => {
      asked.push(name);
      return name === "edge"
        ? Promise.resolve("/work/edge")
        : Promise.reject(new Error("no such workspace"));
    },
    ...(extensionsDir === undefined ? {} : { extensionsDir }),
  };
}

Deno.test("resolveStartupRepo: a promote starts in the folder the registry names", async () => {
  assertEquals(
    await resolveStartupRepo(
      tree,
      ["workspace", "promote", "edge"],
      "/cwd",
      deps(),
    ),
    { kind: "workspace", name: "edge", repoDir: "/work/edge" },
  );
  assertEquals(
    await resolveStartupRepo(
      tree,
      ["workspace", "promote", "edge"],
      "/cwd",
      deps("/ext"),
    ),
    {
      kind: "workspace",
      name: "edge",
      repoDir: "/work/edge",
      extensionsDir: "/ext",
    },
  );
});

Deno.test("resolveStartupRepo: a promote of no usable workspace never starts in the current repo", async () => {
  for (const args of [["unknown"], []]) {
    assertEquals(
      await resolveStartupRepo(
        tree,
        ["workspace", "promote", ...args],
        "/cwd",
        deps(),
      ),
      { kind: "none" },
    );
  }
});

Deno.test("resolveStartupRepo: every other command starts as before and reads no registry", async () => {
  for (
    const args of [
      ["workspace", "list"],
      ["workspace", "get", "edge"],
      ["workspace", "remove", "edge"],
      ["model", "get", "edge", "--server", "https://host"],
      ["workflow", "run", "promote"],
      ["--json", "version"],
      [],
    ]
  ) {
    const asked = deps();
    assertEquals(await resolveStartupRepo(tree, args, "/cwd", asked), {
      kind: "current",
      repoDir: "/cwd",
    });
    assertEquals(asked.asked, []);
  }
});

Deno.test("resolveStartupRepo: without a command tree, as for a hook or help, it is the current repo", async () => {
  assertEquals(
    await resolveStartupRepo(
      undefined,
      ["workspace", "promote", "edge"],
      "/cwd",
      deps(),
    ),
    { kind: "current", repoDir: "/cwd" },
  );
});
