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

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  configuredEventSources,
  shownEventSource,
  validateEventSources,
} from "./event_source_config.ts";

const entry = (overrides: Record<string, unknown> = {}) => ({
  name: "orders",
  type: "@acme/kafka",
  config: { topic: "orders" },
  signal: { workflow: "fulfil-order", key: "order-event" },
  ...overrides,
});

const signal = (overrides: Record<string, unknown>) =>
  entry({ signal: { workflow: "w", key: "k", ...overrides } });

function validate(value: unknown): string[] {
  const unknown: string[] = [];
  validateEventSources(value, {
    refused: (message) => new Error(message),
    checkKeys: (object, known, prefix) => {
      for (const key of Object.keys(object)) {
        if (!known.has(key)) unknown.push(`${prefix}${key}`);
      }
    },
  });
  return unknown;
}

Deno.test("validateEventSources: accepts a full entry, a minimal one and none", () => {
  assertEquals(validate(undefined), []);
  assertEquals(validate([]), []);
  assertEquals(
    validate([
      entry({ config: undefined }),
      {
        ...signal({
          filter: '${{ event.attributes.kind == "created" }}',
          scope: "${{ event.attributes.orderId }}",
          payload: { total: "${{ event.body.total }}" },
        }),
        name: "orders-2",
      },
      entry({ name: "orders-3", target: "plant-7" }),
      entry({
        name: "orders-4",
        labels: { site: "7" },
        platform: "linux/x86_64",
      }),
    ]),
    [],
  );
});

Deno.test("validateEventSources: refuses each bad part by its path", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cases: [unknown, string][] = [
    [{}, "event-sources: expected an array"],
    [["x"], "event-sources[0]: expected a mapping"],
    [[entry({ name: "Orders" })], "event-sources[0].name"],
    [[entry({ name: undefined })], "event-sources[0].name"],
    [[entry(), entry()], 'event-sources[1].name: "orders" is already'],
    [[entry({ type: "kafka" })], "event-sources[0].type"],
    [[entry({ config: [] })], "event-sources[0].config"],
    [[entry({ target: " " })], "event-sources[0].target"],
    [[entry({ target: 7 })], "event-sources[0].target"],
    [[entry({ platform: "" })], "event-sources[0].platform"],
    [[entry({ labels: {} })], "event-sources[0].labels: expected a mapping"],
    [[entry({ labels: ["a"] })], "event-sources[0].labels: expected a mapping"],
    [[entry({ labels: { gpu: true } })], "event-sources[0].labels.gpu"],
    [[entry({ labels: { site: "" } })], "event-sources[0].labels.site"],
    [[entry({ config: cyclic })], "event-sources[0].config"],
    [[entry({ signal: undefined })], "event-sources[0].signal"],
    [[signal({ workflow: 3 })], "event-sources[0].signal.workflow"],
    [[signal({ key: undefined })], "event-sources[0].signal.key"],
    [
      [signal({ filter: true })],
      "event-sources[0].signal.filter: expected one ${{ ... }} expression",
    ],
    [
      [signal({ scope: 1 })],
      "event-sources[0].signal.scope: expected one ${{ ... }} expression",
    ],
    [[signal({ payload: "x" })], "event-sources[0].signal.payload"],
    [[signal({ scope: "${{ [HOST-1] }}" })], "scope may read only event"],
    [[signal({ filter: "${{ event. }}" })], "filter holds an expression"],
  ];
  for (const [value, expected] of cases) {
    const error = assertThrows(() => validate(value), Error);
    assert(error.message.includes(expected), error.message);
  }
});

Deno.test("validateEventSources: hands unknown keys to the file's own policy", () => {
  assertEquals(
    validate([{ ...signal({ retries: 1 }), topic: "x" }]),
    ["event-sources[0].topic", "event-sources[0].signal.retries"],
  );
});

Deno.test("shownEventSource: shows no config, filter, scope or payload", () => {
  const shown = shownEventSource({
    name: "orders",
    type: "@acme/kafka",
    config: { password: "zq" },
    signal: {
      workflow: "w",
      key: "k",
      filter: "zq",
      scope: "zq",
      payload: { a: "zq" },
    },
  });
  assert(!JSON.stringify(shown).includes("zq"));
  assertEquals(shown, {
    name: "orders",
    type: "@acme/kafka",
    workflow: "w",
    key: "k",
  });
});

Deno.test("configuredEventSources: none while they are turned off", () => {
  const eventSources = [{
    name: "orders",
    type: "@acme/kafka",
    signal: { workflow: "w", key: "k" },
  }];
  const read = configuredEventSources;
  assertEquals(read({ eventSources, eventSourcesEnabled: true }), eventSources);
  assertEquals(read({ eventSources, eventSourcesEnabled: false }), []);
  assertEquals(read({ eventSourcesEnabled: true }), []);
});
