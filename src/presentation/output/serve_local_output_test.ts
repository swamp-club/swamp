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
import { stripAnsiCode } from "@std/fmt/colors";
import type { LocalServeFacts } from "../../domain/serve/local_serve.ts";
import type { LocalDownEvent } from "../../serve/host/local_down_runner.ts";
import {
  renderLocalDownEvent,
  renderLocalServeStatus,
  renderLocalUpEvent,
} from "./serve_local_output.ts";

function captured(fn: () => void): string {
  const lines: string[] = [];
  const original = console.log;
  console.log = (message: string) => lines.push(message);
  try {
    fn();
  } finally {
    console.log = original;
  }
  return stripAnsiCode(lines.join("\n"));
}

const DOWN: LocalDownEvent = {
  kind: "down",
  name: "shop",
  interrupted: [{ id: "r1", what: "order ship" }],
  finished: [],
  serviceRemoved: false,
  hostRuns: true,
};
const FACTS: LocalServeFacts = {
  name: "shop",
  wantedActive: true,
  hostLive: true,
  state: "ready",
  stateReason: null,
  listening: { enabled: true, looked: true, types: ["@shop/order"] },
  unreachable: null,
  declaredTypes: ["@shop/order"],
  triggerProblems: [],
  signIn: null,
};
const REPORT = {
  facts: FACTS,
  folder: "/repos/shop",
  address: "http://127.0.0.1:8080/w/shop",
  datastore: { type: "filesystem", path: "/repos/shop/.swamp", shared: false },
};

Deno.test("renderLocalUpEvent: says whether the host comes back after a restart", () => {
  for (const installedService of [true, false]) {
    const text = captured(() =>
      renderLocalUpEvent({
        kind: "up",
        name: "shop",
        folder: "/repos/shop",
        address: REPORT.address,
        alreadyRunning: false,
        installedService,
        signInExpiresAt: null,
      }, "log")
    );
    assertStringIncludes(text, REPORT.address);
    assertEquals(text.includes("login service"), installedService);
  }
});

Deno.test("renderLocalDownEvent: names interrupted work and what its terminal does", () => {
  const text = captured(() => renderLocalDownEvent(DOWN, "log"));
  assertStringIncludes(text, "order ship (r1)");
  assertStringIncludes(text, "up to two minutes, then gives up");
  assertEquals(
    captured(() => renderLocalDownEvent({ ...DOWN, interrupted: [] }, "log"))
      .includes("reconnect"),
    false,
  );
});

Deno.test("renderLocalServeStatus: gives the reasons and the datastore, and one JSON document", () => {
  const health = { kind: "unhealthy", reasons: ["no grant\x1b[31m"] } as const;
  const text = captured(() => renderLocalServeStatus(REPORT, health, "log"));
  assertStringIncludes(text, "- no grant");
  assertEquals(text.includes("\x1b"), false);
  assertStringIncludes(text, "Datastore: filesystem at /repos/shop/.swamp");
  const json = JSON.parse(
    captured(() => renderLocalServeStatus(REPORT, health, "json")),
  );
  assertEquals([json.status, json.name, json.datastore.type], [
    "unhealthy",
    "shop",
    "filesystem",
  ]);
});
