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
  decideAppRequest,
  exposedRequestTypes,
  healthForGrant,
  holdsExpression,
  isAppCapability,
  isAppDeviceCapability,
  isAppReadCapability,
  isGatedAppReadCapability,
  methodRunTypes,
} from "./capabilities.ts";

Deno.test("decideAppRequest: a capability allows only its own requests", () => {
  const grant = { capabilities: ["runs:read"], run: [], methods: [] };
  assertEquals(
    decideAppRequest(grant, "workflow.run.search", {}).allowed,
    true,
  );
  assertEquals(decideAppRequest(grant, "data.query", {}).allowed, false);
});

Deno.test("decideAppRequest: a run must name a listed workflow exactly", () => {
  const grant = { capabilities: [], run: ["@acme/nightly"], methods: [] };
  const decide = (workflowIdOrName: unknown) =>
    decideAppRequest(grant, "workflow.run", { workflowIdOrName }).allowed;
  assertEquals(decide("@acme/nightly"), true);
  assertEquals(decide("@acme/nightly-2"), false);
  assertEquals(decide(undefined), false);
  assertEquals(decideAppRequest(grant, "workflow.run", null).allowed, false);
});

Deno.test("decideAppRequest: an unknown capability grants nothing", () => {
  const grant = { capabilities: ["everything"], run: [], methods: [] };
  assertEquals(decideAppRequest(grant, "data.query", {}).allowed, false);
});

Deno.test("exposedRequestTypes: nothing sensitive is reachable", () => {
  for (const type of exposedRequestTypes()) {
    for (const prefix of ["vault.", "access.", "audit.", "app.", "serve."]) {
      assertEquals(type.startsWith(prefix), false, type);
    }
  }
});

const METHODS = {
  capabilities: [],
  run: [],
  methods: [{ behavior: "plan", type: "@acme/plan", methods: ["x"] }],
};

Deno.test("decideAppRequest: a method runs only on a listed behavior", () => {
  const decide = (payload: unknown) =>
    decideAppRequest(METHODS, "model.method.run", payload).allowed;
  assertEquals(decide({ modelIdOrName: "plan", methodName: "x" }), true);
  assertEquals(decide({ modelIdOrName: "other", methodName: "x" }), false);
  assertEquals(decide(undefined), false);
});

Deno.test("decideAppRequest: a method runs only if its behavior lists it", () => {
  const decide = (payload: unknown) =>
    decideAppRequest(METHODS, "model.method.run", payload);
  assertEquals(
    decide({ modelIdOrName: "plan", methodName: "x" }).allowed,
    true,
  );
  assertEquals(decide({ modelIdOrName: "plan", methodName: "delete" }), {
    allowed: false,
    reason: "This app may not run delete on plan.",
  });
  assertEquals(decide({ modelIdOrName: "plan" }).allowed, false);
  assertEquals(
    decide({ modelIdOrName: "plan", methodName: ["x"] }).allowed,
    false,
  );
});

Deno.test("decideAppRequest: a listed name cannot be run as another type", () => {
  const decide = (payload: unknown) =>
    decideAppRequest(METHODS, "model.method.run", payload).allowed;
  assertEquals(
    decide({
      modelIdOrName: "plan",
      methodName: "x",
      typeArg: "@acme/plan",
      definitionName: "plan",
    }),
    true,
  );
  assertEquals(
    decide({
      modelIdOrName: "plan",
      methodName: "x",
      typeArg: "command/shell",
    }),
    false,
  );
  assertEquals(
    decide({ modelIdOrName: "plan", methodName: "x", definitionName: "other" }),
    false,
  );
});

const TYPE_WIDE = {
  capabilities: [],
  run: [],
  methods: [
    { type: "@swamp/agent", methods: ["run", "resetHistory"] },
    { type: "@acme/agent", methods: ["run"] },
    { behavior: "pinned", type: "@swamp/agent", methods: ["run"] },
  ],
};

Deno.test("methodRunTypes: a type-wide entry covers any behavior, pinned to its type", () => {
  assertEquals(
    methodRunTypes(TYPE_WIDE, {
      modelIdOrName: "any",
      methodName: "resetHistory",
    }),
    ["@swamp/agent"],
  );
  assertEquals(
    decideAppRequest(TYPE_WIDE, "model.method.run", {
      modelIdOrName: "any",
      methodName: "delete",
    }),
    { allowed: false, reason: "This app may not run delete on any." },
  );
});

Deno.test("methodRunTypes: a method several type-wide entries list may act on any of their types", () => {
  assertEquals(
    methodRunTypes(TYPE_WIDE, { modelIdOrName: "any", methodName: "run" }),
    ["@swamp/agent", "@acme/agent"],
  );
});

Deno.test("methodRunTypes: a named entry decides alone, never widened by a type-wide one", () => {
  assertEquals(
    methodRunTypes(TYPE_WIDE, { modelIdOrName: "pinned", methodName: "run" }),
    ["@swamp/agent"],
  );
  assertEquals(
    methodRunTypes(TYPE_WIDE, {
      modelIdOrName: "pinned",
      methodName: "resetHistory",
    }),
    null,
  );
});

Deno.test("methodRunTypes: a direct run is covered only for the type-wide entry's own type", () => {
  const run = (typeArg: string) =>
    methodRunTypes(TYPE_WIDE, {
      modelIdOrName: "fresh",
      methodName: "run",
      typeArg,
      definitionName: "fresh",
    });
  assertEquals(run("@acme/agent"), ["@acme/agent"]);
  assertEquals(run("command/shell"), null);
  assertEquals(
    methodRunTypes(TYPE_WIDE, {
      modelIdOrName: "fresh",
      methodName: "resetHistory",
      typeArg: "@acme/agent",
    }),
    null,
  );
});

Deno.test("methodRunTypes: no method name, or no entry, covers nothing", () => {
  assertEquals(methodRunTypes(TYPE_WIDE, { modelIdOrName: "any" }), null);
  assertEquals(methodRunTypes(TYPE_WIDE, undefined), null);
  assertEquals(
    methodRunTypes(METHODS, { modelIdOrName: "other", methodName: "x" }),
    null,
  );
});

Deno.test("decideAppRequest: a workflow's inputs may not hold an expression", () => {
  const grant = { capabilities: [], run: ["nightly"], methods: [] };
  const decide = (inputs: unknown) =>
    decideAppRequest(grant, "workflow.run", {
      workflowIdOrName: "nightly",
      inputs,
    }).allowed;
  assertEquals(decide({ day: "mon" }), true);
  assertEquals(decide({ a: "${{ vault.get('x', 'y') }}" }), false);
  assertEquals(decide({ a: { b: ["${{ env.HOME }}"] } }), false);
  assertEquals(decide({ "${{ env.HOME }}": 1 }), false);
});

Deno.test("holdsExpression: input nested past the call stack is still read", () => {
  let nested: unknown = "${{ vault.get('x', 'y') }}";
  for (let depth = 0; depth < 100_000; depth++) nested = { value: nested };
  assertEquals(holdsExpression(nested), true);
});

Deno.test("decideAppRequest: federation:read allows the two member reads and nothing else", () => {
  const grant = { capabilities: ["federation:read"], run: [], methods: [] };
  assertEquals(
    decideAppRequest(grant, "federation.member.list", {}).allowed,
    true,
  );
  assertEquals(
    decideAppRequest(grant, "federation.member.get", { name: "a" }).allowed,
    true,
  );
  for (
    const type of [
      "federation.member.remove",
      "federation.token.create",
      "federation.token.list",
      "data.query",
    ]
  ) {
    assertEquals(decideAppRequest(grant, type, {}).allowed, false, type);
  }
  const without = { capabilities: ["data:read"], run: [], methods: [] };
  assertEquals(
    decideAppRequest(without, "federation.member.list", {}).allowed,
    false,
  );
});

Deno.test("decideAppRequest: prototype names as capabilities grant nothing", () => {
  for (
    const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]
  ) {
    const grant = { capabilities: [name], run: [], methods: [] };
    for (
      const type of ["worker.list", "constructor", "federation.member.list"]
    ) {
      assertEquals(
        decideAppRequest(grant, type, {}).allowed,
        false,
        `${name} ${type}`,
      );
    }
  }
});

Deno.test("exposedRequestTypes: the member reads are exposed, and the deprecated gated option changes nothing", () => {
  const plain = exposedRequestTypes();
  assertEquals(plain.has("federation.member.list"), true);
  assertEquals(plain.has("federation.member.get"), true);
  assertEquals([...exposedRequestTypes({ gated: true })], [...plain]);
});

Deno.test("isAppReadCapability: federation:read is an ordinary read, and nothing is gated", () => {
  assertEquals(isAppReadCapability("federation:read"), true);
  assertEquals(isGatedAppReadCapability("federation:read"), false);
  assertEquals(isGatedAppReadCapability("workers:read"), false);
});

Deno.test("healthForGrant: workers reach an app only with workers:read", () => {
  const snapshot = { ready: true, workers: [{ name: "gpu-1" }] };
  assertEquals(healthForGrant({ capabilities: ["health:read"] }, snapshot), {
    ready: true,
    workers: [],
  });
  assertEquals(
    healthForGrant({ capabilities: ["health:read", "workers:read"] }, snapshot),
    snapshot,
  );
  assertEquals(
    healthForGrant({ capabilities: ["health:read"] }, { ready: true }),
    { ready: true },
  );
});

Deno.test("isAppCapability: microphone is a device capability, not a read", () => {
  assertEquals(isAppDeviceCapability("microphone"), true);
  assertEquals(isAppReadCapability("microphone"), false);
  assertEquals(isAppCapability("microphone"), true);
  assertEquals(isAppCapability("data:read"), true);
  assertEquals(isAppCapability("camera"), false);
});

Deno.test("decideAppRequest: microphone lets no serve request through", () => {
  const grant = { capabilities: ["microphone"], run: [], methods: [] };
  for (const type of exposedRequestTypes()) {
    if (type === "server.version") continue;
    assertEquals(decideAppRequest(grant, type, {}).allowed, false, type);
  }
});

Deno.test("decideAppRequest: files:read lets a read through only for a path its patterns match", () => {
  const grant = {
    capabilities: ["files:read"],
    run: [],
    methods: [],
    files: ["theme/**"],
  };
  assertEquals(
    decideAppRequest(grant, "file.read", { path: "theme/a.css" }),
    { allowed: true },
  );
  assertEquals(
    decideAppRequest(grant, "file.read", { path: "README.md" }).allowed,
    false,
  );
  assertEquals(
    decideAppRequest(grant, "file.list", { patterns: ["theme/**"] }),
    { allowed: true },
  );
  assertEquals(
    decideAppRequest(grant, "file.list", { patterns: ["**"] }).allowed,
    false,
  );
});

Deno.test("decideAppRequest: patterns without files:read let nothing through", () => {
  const grant = {
    capabilities: ["data:read"],
    run: [],
    methods: [],
    files: ["**"],
  };
  assertEquals(
    decideAppRequest(grant, "file.read", { path: "README.md" }),
    {
      allowed: false,
      reason: "This app has no capability that allows file.read.",
    },
  );
  assertEquals(decideAppRequest(grant, "file.list", {}).allowed, false);
});

Deno.test("isAppCapability: clipboard:write is a device capability that lets no serve request through", () => {
  assertEquals(isAppDeviceCapability("clipboard:write"), true);
  assertEquals(isAppReadCapability("clipboard:write"), false);
  assertEquals(isAppCapability("clipboard:write"), true);
  assertEquals(isAppCapability("clipboard:read"), false);
  const grant = { capabilities: ["clipboard:write"], run: [], methods: [] };
  for (const type of exposedRequestTypes()) {
    if (type === "server.version") continue;
    assertEquals(decideAppRequest(grant, type, {}).allowed, false, type);
  }
});

Deno.test("isAppCapability: downloads:write is a device capability that lets no serve request through", () => {
  assertEquals(isAppDeviceCapability("downloads:write"), true);
  assertEquals(isAppReadCapability("downloads:write"), false);
  const grant = { capabilities: ["downloads:write"], run: [], methods: [] };
  assertEquals(decideAppRequest(grant, "data.get", {}).allowed, false);
  assertEquals(decideAppRequest(grant, "file.read", {}).allowed, false);
});
