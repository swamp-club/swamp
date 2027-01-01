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

const DOWN = {
  kind: "down",
  name: "shop",
  interrupted: [{
    id: "r1",
    what: "order-1 ship",
    name: "order-1",
    next: "set-state",
    unguarded: [],
  }, {
    id: "r2",
    what: "order-pack",
    name: "order-pack",
    next: "continues",
    unguarded: [],
  }, {
    id: "r3",
    what: "order-bill",
    name: "order-bill",
    next: "recover",
    unguarded: ["charge"],
  }],
  ended: [{ id: "r4", what: "order-send", outcome: "failed" }],
  serviceRemoved: false,
  hostRuns: true,
} as const satisfies LocalDownEvent;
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
  datastoreServe: null,
  datastoreUnreadable: null,
  signInHint: null,
};
const REPORT = {
  facts: FACTS,
  folder: "/repos/shop",
  address: "http://127.0.0.1:8080/w/shop",
  datastore: {
    type: "filesystem",
    path: "/repos/shop/.swamp",
    shared: false,
    format: 3 as const,
  },
  interrupted: DOWN.interrupted,
};

Deno.test("renderLocalUpEvent: says whether the host comes back after a restart", () => {
  for (
    const [hostLasts, line] of [
      ["survives-restart", "so it comes back after a restart."],
      [
        "while-signed-in",
        "stops when you sign out. To keep it running, turn on",
      ],
      ["until-restart", "Run swamp serve local up again then."],
      [null, null],
    ] as const
  ) {
    const text = captured(() =>
      renderLocalUpEvent({
        kind: "up",
        name: "shop",
        folder: "/repos/shop",
        address: REPORT.address,
        alreadyRunning: false,
        installedService: hostLasts === "survives-restart",
        hostLasts,
        signInExpiresAt: null,
        problems: ["no grant"],
      }, "log")
    );
    assertStringIncludes(text, REPORT.address);
    assertStringIncludes(text, "- no grant");
    if (line !== null) assertStringIncludes(text, line);
    assertEquals(text.includes("The serve host runs"), line !== null);
  }
});

Deno.test("renderLocalDownEvent: says of each run how it ended or what goes on with it", () => {
  const text = captured(() => renderLocalDownEvent(DOWN, "log"));
  for (
    const line of [
      "order-1 ship (r1): its move was cut off",
      "swamp behavior lifecycle set order-1 <state>",
      "order-pack (r2): the next swamp serve local up goes on with it",
      "order-bill (r3): not continued by itself, since charge has no guard",
      "swamp workflow recover order-bill --run r3",
      "order-send (r4) failed",
    ]
  ) assertStringIncludes(text, line);
  assertStringIncludes(text, "up to two minutes, then gives up");
  assertEquals(
    captured(() => renderLocalDownEvent({ ...DOWN, interrupted: [] }, "log"))
      .includes("reconnect"),
    false,
  );
});

Deno.test("renderLocalDownEvent: a wait names each run and its step, and the two ways out", () => {
  const event = {
    kind: "running",
    name: "shop",
    runs: [{ id: "r1", what: "order-check", steps: ["stage/ask"] }, {
      id: "r2",
      what: "order-1 ship",
      steps: [],
    }],
    waiting: true,
    waitedMs: 0,
  } as const;
  const text = captured(() => renderLocalDownEvent(event, "log"));
  for (
    const part of [
      "Waiting for running work to finish:",
      "order-check, at stage/ask (r1)",
      "order-1 ship (r2)",
      "Ctrl-C leaves the repo served",
      "swamp serve local down --force",
    ]
  ) assertStringIncludes(text, part);
  assertStringIncludes(
    captured(() =>
      renderLocalDownEvent({ ...event, waitedMs: 120_500 }, "log")
    ),
    "Still waiting after 2 min",
  );
});

Deno.test("renderLocalServeStatus: gives the reasons and the datastore, and one JSON document", () => {
  const health = { kind: "unhealthy", reasons: ["no grant\x1b[31m"] } as const;
  const text = captured(() => renderLocalServeStatus(REPORT, health, "log"));
  assertStringIncludes(text, "- no grant");
  assertStringIncludes(text, "order-pack (r2): its serve goes on with it");
  assertStringIncludes(text, `--run r3 --server ${REPORT.address}`);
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
