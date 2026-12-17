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
import { Ceiling, ceilingWithin, MAX_CEILING_ENTRIES } from "./ceiling.ts";

function ceiling(
  ...entries: { actions: string[]; resource: string }[]
): Ceiling {
  return Ceiling.parse({ version: 1, ceiling: entries });
}

Deno.test("Ceiling.parse: matches the vectors shared with swamp-club", async () => {
  const one = ceiling({
    actions: ["signal", "run", "read", "approve", "run"],
    resource: "workflow:@acme/deploy",
  });
  assertEquals(
    one.canonical(),
    '{"ceiling":[{"actions":["approve","read","run","signal"],"resource":"workflow:@acme/deploy"}],"version":1}',
  );
  assertEquals(
    await one.digest(),
    "sha256:404d2bf3122fd23d85dae64b24eea63a4dee5f9f33b97e7c5408a54839d2a024",
  );
  assertEquals(ceiling().canonical(), '{"ceiling":[],"version":1}');
  assertEquals(
    await ceiling().digest(),
    "sha256:9ffe302e5d397bf7afb0a73086be9e4759c9cb99a6352ef898d338ccb7d789ab",
  );
});

Deno.test("Ceiling.parse: matches the workspace vectors shared with swamp-club", async () => {
  const alone = ceiling({ actions: ["read"], resource: "workspace:data-*" });
  assertEquals(
    alone.canonical(),
    '{"ceiling":[{"actions":["read"],"resource":"workspace:data-*"}],"version":1}',
  );
  assertEquals(
    await alone.digest(),
    "sha256:4a97c080b3e7e0559af6c853f789f626e0cb994aeeb1e309c2cf0ab57ceeeca8",
  );
  const beside = ceiling(
    { actions: ["read"], resource: "workspace:data-*" },
    { actions: ["run", "read"], resource: "workflow:deploy-*" },
  );
  assertEquals(
    beside.canonical(),
    '{"ceiling":[{"actions":["read","run"],"resource":"workflow:deploy-*"},{"actions":["read"],"resource":"workspace:data-*"}],"version":1}',
  );
  assertEquals(
    await beside.digest(),
    "sha256:fa3772b92f2eba78ff0f60bad08726cf2a339093a5e6cdfbc8b68ac2b425ae69",
  );
});

Deno.test("Ceiling.parse: order and duplicate resources carry no meaning", () => {
  const a = ceiling(
    { actions: ["run"], resource: "workflow:b" },
    { actions: ["read"], resource: "workflow:a" },
    { actions: ["approve"], resource: "workflow:b" },
  );
  const b = ceiling(
    { actions: ["read"], resource: "workflow:a" },
    { actions: ["approve", "run"], resource: "workflow:b" },
  );
  assertEquals(a.canonical(), b.canonical());
});

Deno.test("Ceiling.parse: refuses write, tag and admin", () => {
  for (const action of ["write", "tag", "admin"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "workflow:*" }),
      Error,
      "is not allowed",
    );
  }
});

Deno.test("Ceiling.parse: refuses vault, access and workspace-log resources", () => {
  for (const resource of ["vault:*", "access:*", "workspace-log:*"]) {
    assertThrows(
      () => ceiling({ actions: ["read"], resource }),
      Error,
      "only workflow, workspace, data and behavior resources",
    );
  }
});

Deno.test("Ceiling.parse: a behavior entry is spelled model:, allows read and run, and digests beside other kinds", async () => {
  const c = ceiling(
    { actions: ["run"], resource: "behavior:team-a-*" },
    { actions: ["read"], resource: "model:team-a-*" },
    { actions: ["read"], resource: "data:team-a-*" },
  );
  assertEquals(
    c.canonical(),
    '{"ceiling":[{"actions":["read"],"resource":"data:team-a-*"},{"actions":["read","run"],"resource":"model:team-a-*"}],"version":1}',
  );
  assertEquals(
    await c.digest(),
    "sha256:1f540b63fdaa20f48e318657b689c78698b2b0f4c685b3f86c8ee71470b92b84",
  );
  for (const action of ["approve", "signal"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "behavior:team-a-*" }),
      Error,
      'is not allowed on "model:team-a-*"; a behavior entry can allow only read, run',
    );
  }
  for (const action of ["write", "tag", "admin"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "model:*" }),
      Error,
      "is not allowed",
    );
  }
});

Deno.test("Ceiling.allows: a behavior entry matches the behavior's name as written, and no other kind", () => {
  const c = ceiling({ actions: ["read", "run"], resource: "model:@acme/*" });
  assertEquals(c.allows("run", { kind: "model", name: "@acme/web" }), true);
  assertEquals(c.allows("run", { kind: "model", name: "web" }), false);
  assertEquals(c.allows("read", { kind: "data", name: "@acme/web" }), false);
  assertEquals(
    c.allows("run", { kind: "workflow", name: "@acme/web" }),
    false,
  );
  assertEquals(
    ceilingWithin(
      ceiling({ actions: ["read"], resource: "model:@acme/*" }),
      c,
    ),
    false,
  );
});

Deno.test("Ceiling.parse: a data entry sorts and digests beside workflow entries", async () => {
  const c = ceiling(
    { actions: ["run", "read"], resource: "workflow:@acme/deploy" },
    { actions: ["read", "read"], resource: "data:team-a-*" },
  );
  assertEquals(
    c.canonical(),
    '{"ceiling":[{"actions":["read"],"resource":"data:team-a-*"},{"actions":["read","run"],"resource":"workflow:@acme/deploy"}],"version":1}',
  );
  assertEquals(
    await c.digest(),
    "sha256:21ff2e6dfcb75c6e6cfd66a1b8e71ec36787626960eac485a2712b0088e672ee",
  );
});

Deno.test("Ceiling.parse: a data entry allows read and nothing else", () => {
  for (const action of ["run", "approve", "signal"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "data:team-a-*" }),
      Error,
      'is not allowed on "data:team-a-*"; a data entry can allow only read',
    );
  }
  for (const action of ["write", "tag", "admin"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "data:*" }),
      Error,
      "is not allowed",
    );
  }
});

Deno.test("Ceiling.allows: a data entry reaches only data it matches, and a workflow entry no data", () => {
  const c = ceiling(
    { actions: ["read"], resource: "data:team-a-*" },
    { actions: ["read", "run"], resource: "workflow:*" },
  );
  assertEquals(c.allows("read", { kind: "data", name: "team-a-x" }), true);
  assertEquals(c.allows("read", { kind: "data", name: "team-b-x" }), false);
  assertEquals(c.allows("write", { kind: "data", name: "team-a-x" }), false);
  assertEquals(c.allows("read", { kind: "model", name: "team-a-x" }), false);
  assertEquals(c.allowsSomewhere("read", "data"), true);
  assertEquals(c.allowsSomewhere("write", "data"), false);
  const workflowsOnly = ceiling({ actions: ["read"], resource: "workflow:*" });
  assertEquals(
    workflowsOnly.allows("read", { kind: "data", name: "team-a-x" }),
    false,
  );
  assertEquals(workflowsOnly.allowsSomewhere("read", "data"), false);
  assertEquals(c.overlaps("read", { kind: "data", pattern: "team-*" }), true);
  assertEquals(c.overlaps("read", { kind: "data", pattern: "ops-*" }), false);
});

Deno.test("ceilingWithin: adding or widening a data entry is a widening", () => {
  const workflows = ceiling({ actions: ["read"], resource: "workflow:*" });
  const narrow = ceiling(
    { actions: ["read"], resource: "workflow:*" },
    { actions: ["read"], resource: "data:team-a-b" },
  );
  const wide = ceiling(
    { actions: ["read"], resource: "workflow:*" },
    { actions: ["read"], resource: "data:team-a-*" },
  );
  assertEquals(ceilingWithin(workflows, narrow), false);
  assertEquals(ceilingWithin(narrow, wide), false);
  assertEquals(ceilingWithin(wide, narrow), true);
  assertEquals(ceilingWithin(narrow, workflows), true);
  assertEquals(
    wide.intersect(narrow).canonical(),
    narrow.canonical(),
  );
});

Deno.test("Ceiling.parse: refuses methods, unknown keys and an unknown version", () => {
  assertThrows(() =>
    Ceiling.parse({
      version: 1,
      ceiling: [{ actions: ["run"], resource: "workflow:*", methods: ["x"] }],
    })
  );
  assertThrows(() => Ceiling.parse({ version: 1, ceiling: [], extra: true }));
  assertThrows(
    () => Ceiling.parse({ version: 2, ceiling: [] }),
    Error,
    "not supported",
  );
  assertThrows(() => Ceiling.parse([]));
  assertThrows(() =>
    Ceiling.parse({
      version: 1,
      ceiling: [{ actions: [], resource: "workflow:*" }],
    })
  );
});

Deno.test("Ceiling.parse: refuses bad selectors and unbounded input", () => {
  assertThrows(() => ceiling({ actions: ["run"], resource: "workflow:a*b" }));
  assertThrows(() => ceiling({ actions: ["run"], resource: "workflow:" }));
  assertThrows(() =>
    ceiling({ actions: ["run"], resource: "workflow:\uD800" })
  );
  assertThrows(() =>
    ceiling({ actions: ["run"], resource: `workflow:${"a".repeat(600)}` })
  );
  assertThrows(() =>
    ceiling(
      ...Array.from(
        { length: MAX_CEILING_ENTRIES + 1 },
        (_, i) => ({ actions: ["run"], resource: `workflow:w${i}` }),
      ),
    )
  );
});

Deno.test("Ceiling.allows: an action is literal, so run does not allow approve or signal", () => {
  const c = ceiling({ actions: ["run"], resource: "workflow:@acme/*" });
  const deploy = { kind: "workflow", name: "@acme/deploy" } as const;
  assertEquals(c.allows("run", deploy), true);
  assertEquals(c.allows("approve", deploy), false);
  assertEquals(c.allows("signal", deploy), false);
  assertEquals(c.allows("read", deploy), false);
  assertEquals(
    c.allows("run", { kind: "workflow", name: "@other/deploy" }),
    false,
  );
  assertEquals(c.allows("write", deploy), false);
});

Deno.test("Ceiling.parse: a workspace entry allows read and nothing else", () => {
  const c = ceiling({ actions: ["read"], resource: "workspace:data-*" });
  assertEquals(c.toDocument().ceiling, [{
    actions: ["read"],
    resource: "workspace:data-*",
  }]);
  for (const action of ["run", "approve", "signal"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "workspace:data-*" }),
      Error,
      'is not allowed on "workspace:data-*"; a workspace entry can allow only read',
    );
  }
  for (const action of ["write", "admin"]) {
    assertThrows(
      () => ceiling({ actions: [action], resource: "workspace:*" }),
      Error,
      "is not allowed",
    );
  }
});

Deno.test("Ceiling.allows: a workspace entry reaches only workspaces, and a workflow entry only workflows", () => {
  const c = ceiling(
    { actions: ["read"], resource: "workspace:data-*" },
    { actions: ["read", "run"], resource: "workflow:*" },
  );
  assertEquals(c.allows("read", { kind: "workspace", name: "data-x" }), true);
  assertEquals(c.allows("read", { kind: "workspace", name: "ops-x" }), false);
  assertEquals(c.allows("run", { kind: "workspace", name: "data-x" }), false);
  assertEquals(c.allows("read", { kind: "workflow", name: "data-x" }), true);
  assertEquals(c.allowsSomewhere("read", "workspace"), true);
  assertEquals(c.allowsSomewhere("run", "workspace"), false);
  const workflowsOnly = ceiling({ actions: ["read"], resource: "workflow:*" });
  assertEquals(
    workflowsOnly.allows("read", { kind: "workspace", name: "data-x" }),
    false,
  );
  assertEquals(
    ceiling({ actions: ["read"], resource: "workspace:data-x" }).isWithin(
      workflowsOnly,
    ),
    false,
  );
});

Deno.test("Ceiling.allows: the empty ceiling allows nothing", () => {
  const c = Ceiling.empty();
  assertEquals(c.allows("read", { kind: "workflow", name: "anything" }), false);
  assertEquals(c.allowsSomewhere("read", "workflow"), false);
});

Deno.test("ceilingWithin: tells narrowing from widening", () => {
  const consented = ceiling({
    actions: ["read", "run"],
    resource: "workflow:a*",
  });
  const narrower = ceiling({ actions: ["read"], resource: "workflow:ab" });
  const widerAction = ceiling({
    actions: ["approve"],
    resource: "workflow:ab",
  });
  const widerResource = ceiling({ actions: ["read"], resource: "workflow:b" });
  const widerPattern = ceiling({ actions: ["read"], resource: "workflow:*" });
  assertEquals(ceilingWithin(consented, consented), true);
  assertEquals(ceilingWithin(consented, narrower), true);
  assertEquals(ceilingWithin(consented, Ceiling.empty()), true);
  assertEquals(ceilingWithin(consented, widerAction), false);
  assertEquals(ceilingWithin(consented, widerResource), false);
  assertEquals(ceilingWithin(consented, widerPattern), false);
});

Deno.test("ceilingWithin: an exact selector does not cover a wildcard that starts with it", () => {
  assertEquals(
    ceilingWithin(
      ceiling({ actions: ["read"], resource: "workflow:a" }),
      ceiling({ actions: ["read"], resource: "workflow:a*" }),
    ),
    false,
  );
});

Deno.test("Ceiling.intersect: keeps the narrower selector and the shared actions, and drops what only one allows", () => {
  const wide = Ceiling.parse({
    version: 1,
    ceiling: [
      { actions: ["read", "run"], resource: "workflow:*" },
      { actions: ["read"], resource: "workspace:*" },
    ],
  });
  const narrow = Ceiling.parse({
    version: 1,
    ceiling: [
      { actions: ["read", "approve"], resource: "workflow:deploy" },
      { actions: ["run"], resource: "workflow:build*" },
    ],
  });
  assertEquals(
    wide.intersect(narrow).toDocument(),
    {
      version: 1,
      ceiling: [
        { actions: ["run"], resource: "workflow:build*" },
        { actions: ["read"], resource: "workflow:deploy" },
      ],
    },
  );
  assertEquals(
    narrow.intersect(wide).canonical(),
    wide.intersect(narrow).canonical(),
  );
});

Deno.test("Ceiling.intersect: disjoint selectors leave the empty ceiling", () => {
  const a = ceiling({ actions: ["read"], resource: "workflow:a*" });
  const b = ceiling({ actions: ["read"], resource: "workflow:b" });
  assert(a.intersect(b).equals(Ceiling.empty()));
  assert(a.intersect(Ceiling.empty()).equals(Ceiling.empty()));
});
