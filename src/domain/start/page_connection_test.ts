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
import { classifyPageConnection } from "./page_connection.ts";

const base = {
  peerAddress: "127.0.0.1",
  tlsListener: false,
  proxied: false,
  trustedHost: false,
  origin: "http://127.0.0.1:7777",
};

Deno.test("classifyPageConnection: a loopback peer with no proxy is local", () => {
  assertEquals(classifyPageConnection(base), "local");
  assertEquals(
    classifyPageConnection({ ...base, peerAddress: "::1" }),
    "local",
  );
  assertEquals(
    classifyPageConnection({ ...base, tlsListener: true }),
    "local",
  );
});

Deno.test("classifyPageConnection: a remote peer over start's own TLS signs in", () => {
  assertEquals(
    classifyPageConnection({
      ...base,
      peerAddress: "100.64.1.2",
      tlsListener: true,
    }),
    "remote_tls",
  );
});

Deno.test("classifyPageConnection: a remote peer over plain HTTP is remote, whatever Host it claims", () => {
  assertEquals(
    classifyPageConnection({ ...base, peerAddress: "100.64.1.2" }),
    "remote",
  );
});

Deno.test("classifyPageConnection: behind a proxy, a loopback peer is never local", () => {
  const proxied = { ...base, proxied: true };
  assertEquals(classifyPageConnection(proxied), "remote");
  assertEquals(
    classifyPageConnection({
      ...proxied,
      trustedHost: true,
      origin: "https://studio.example.ts.net",
    }),
    "remote_tls",
  );
  assertEquals(
    classifyPageConnection({
      ...proxied,
      trustedHost: true,
      origin: "http://studio.example.ts.net",
    }),
    "remote",
  );
  assertEquals(
    classifyPageConnection({
      ...proxied,
      trustedHost: false,
      origin: "https://elsewhere.example",
    }),
    "remote",
  );
});

Deno.test("classifyPageConnection: start's own certificate with a trusted name never treats a loopback peer as this machine", () => {
  assertEquals(
    classifyPageConnection({
      ...base,
      tlsListener: true,
      proxied: true,
      trustedHost: true,
      origin: "https://studio.example.ts.net:8765",
    }),
    "remote_tls",
  );
});
