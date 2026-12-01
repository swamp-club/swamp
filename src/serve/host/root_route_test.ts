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
import { UserError } from "../../domain/errors.ts";
import { RootListener, rootRoute } from "./root_route.ts";

Deno.test("RootListener.parse: takes a loopback address and port, and spells it back", () => {
  for (
    const [text, hostname, port, spelled] of [
      ["http://127.0.0.1:8080", "127.0.0.1", 8080, "http://127.0.0.1:8080"],
      ["http://127.0.0.1:8080/", "127.0.0.1", 8080, "http://127.0.0.1:8080"],
      ["http://localhost:8080", "localhost", 8080, "http://localhost:8080"],
      ["http://[::1]:8080", "[::1]", 8080, "http://[::1]:8080"],
      ["http://127.0.0.1", "127.0.0.1", 80, "http://127.0.0.1:80"],
    ] as const
  ) {
    const listener = RootListener.parse(text);
    assertEquals(listener.hostname, hostname);
    assertEquals(listener.port, port);
    assertEquals(listener.toString(), spelled);
  }
});

Deno.test("RootListener.parse: refuses anything but a plain loopback listener, naming the flag", () => {
  for (
    const text of [
      "",
      "127.0.0.1:8080",
      "https://127.0.0.1:8080",
      "http://serve.acme.internal:8080",
      "http://10.0.0.1:8080",
      "http://0.0.0.0:8080",
      "http://127.0.0.1.acme.internal:8080",
      "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/swamp",
      "http://127.0.0.1:8080?x=1",
      "http://127.0.0.1:8080#x",
      "http://127.0.0.1:0",
    ]
  ) {
    assertThrows(
      () => RootListener.parse(text),
      UserError,
      "--root-listener",
      text,
    );
  }
});

Deno.test("RootListener.bound: a bound loopback address, bracketed for IPv6, and nothing off loopback", () => {
  const spelled = (hostname: string, port = 8080) =>
    RootListener.bound({ hostname, port })?.toString();
  assertEquals(spelled("127.0.0.1"), "http://127.0.0.1:8080");
  assertEquals(spelled("::1"), "http://[::1]:8080");
  assertEquals(spelled("0.0.0.0"), undefined);
  assertEquals(spelled("::"), undefined);
  assertEquals(spelled("192.168.1.4"), undefined);
  assertEquals(spelled("127.0.0.1", 0), undefined);
});

Deno.test("rootRoute: a listener wins, https is verified, and plain http alone is no route", () => {
  const listener = RootListener.parse("http://127.0.0.1:8080");
  for (
    const address of [
      "http://127.0.0.1:8080",
      "http://serve.acme.internal",
      "https://serve.acme.internal/swamp",
    ]
  ) {
    assertEquals(rootRoute(address, listener), { kind: "listener", listener });
  }
  assertEquals(rootRoute("https://serve.acme.internal", null), {
    kind: "verified",
  });
  assertEquals(rootRoute("http://serve.acme.internal", null), null);
  assertEquals(rootRoute("http://127.0.0.1:8080", null), null);
});
