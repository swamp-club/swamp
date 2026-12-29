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
import { UserError } from "../domain/errors.ts";
import {
  hostOnThisMachine,
  promotionHostAddress,
  requireStartedIn,
} from "./workspace_promote_run.ts";

Deno.test("promotionHostAddress: one form for every spelling of a host", () => {
  for (
    const server of [
      "https://serve.example",
      "https://serve.example/",
      "wss://Serve.Example:443",
    ]
  ) {
    assertEquals(promotionHostAddress(server), "https://serve.example");
  }
  assertEquals(
    promotionHostAddress("ws://127.0.0.1:9090/base/"),
    "http://127.0.0.1:9090/base",
  );
});

Deno.test("promotionHostAddress: refuses a workspace's address, however it is spelled", () => {
  for (
    const server of [
      "https://serve.example/w/edge",
      "https://serve.example/w/edge/",
      "https://serve.example/w/edge//",
      "wss://serve.example/w/edge",
    ]
  ) {
    const error = assertThrows(
      () => promotionHostAddress(server),
      UserError,
      "Pass the host's: https://serve.example",
    );
    assertEquals(error.code, "workspace_address");
  }
});

Deno.test("promotionHostAddress: refuses what may be a credential without repeating it", () => {
  for (
    const server of [
      "https://user:hunter2@serve.example",
      "https://hunter2@serve.example",
      "https://serve.example?token=hunter2",
      "https://serve.example#hunter2",
      "ftp://hunter2",
      "hunter2",
    ]
  ) {
    const error = assertThrows(() => promotionHostAddress(server), UserError);
    assertEquals(error.code, "invalid_server");
    assertEquals(error.message.includes("hunter2"), false);
  }
});

Deno.test("requireStartedIn: only the workspace and the folder the process started in", () => {
  const started = {
    kind: "workspace",
    name: "edge",
    repoDir: "/work/edge",
  } as const;
  assertEquals(requireStartedIn(started, "edge", "/work/edge"), started);
  for (
    const [startup, name, folder] of [
      [started, "edge", "/work/moved"],
      [started, "prod", "/work/edge"],
      [{ kind: "none" }, "edge", "/work/edge"],
      [{ kind: "current", repoDir: "/work/edge" }, "edge", "/work/edge"],
      [undefined, "edge", "/work/edge"],
    ] as const
  ) {
    const error = assertThrows(
      () => requireStartedIn(startup, name, folder),
      UserError,
    );
    assertEquals(error.code, "workspace_changed");
  }
});

Deno.test("hostOnThisMachine: a loopback address or this machine's own name, and nothing else", () => {
  const named = () => "Laptop.local";
  for (
    const address of [
      "http://localhost:8080",
      "http://127.0.0.1:8080",
      "http://127.8.9.10",
      "http://[::1]:8080",
      "https://laptop.local",
      "https://laptop.local.",
      "http://0.0.0.0:8080",
      "http://[::]:8080",
      "http://[::ffff:127.0.0.1]:8080",
    ]
  ) assertEquals(hostOnThisMachine(address, named), true, address);
  for (
    const address of [
      "https://serve.example",
      "http://10.0.0.5:8080",
      "http://laptop",
      "http://[::ffff:10.0.0.5]:8080",
    ]
  ) assertEquals(hostOnThisMachine(address, named), false, address);
  const refused = () => {
    throw new Error("no sys permission");
  };
  assertEquals(hostOnThisMachine("https://laptop.local", refused), false);
  assertEquals(hostOnThisMachine("http://localhost", refused), true);
  assertEquals(hostOnThisMachine("https://serve.example", () => ""), false);
});
