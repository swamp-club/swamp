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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  createServerTokenHolderDeps,
  createServerTokenResolutionLookup,
  findShadowedLiveToken,
  resolveServerToken,
  type ServerTokenHolderDeps,
  serverTokenTargetRefusal,
} from "./token_holders.ts";

const NOW = Date.parse("2026-12-30T00:00:00.000Z");
const EMPTY = "00000000-0000-4000-8000-000000000001";
const OLD = "19eef352-6e8b-4bcf-92ad-5ec2c193e419";

function record(overrides: Record<string, unknown> = {}) {
  return {
    name: "my-ui",
    state: "active",
    principalId: "user:me",
    principalEmail: "me@example.com",
    createdAt: "2026-08-07T00:00:00.000Z",
    expiresAt: "2027-08-07T00:00:00.000Z",
    vaultName: "_token-secrets",
    secretKey: "server-token-my-ui",
    ...overrides,
  };
}

/** the first definition is the one login with its name reaches */
function makeDeps(
  definitions: Array<{ id: string; name: string }>,
  records: Record<string, unknown>,
  overrides: Partial<ServerTokenHolderDeps> = {},
): ServerTokenHolderDeps {
  return {
    findByName: (name) =>
      Promise.resolve(
        (definitions.find((d) => d.name === name) ?? null) as Awaited<
          ReturnType<ServerTokenHolderDeps["findByName"]>
        >,
      ),
    findById: (id) =>
      Promise.resolve(
        (definitions.find((d) => d.id === id) ?? null) as Awaited<
          ReturnType<ServerTokenHolderDeps["findById"]>
        >,
      ),
    readRecord: (id) => Promise.resolve(records[id] ?? null),
    listDefinitionIds: () => Promise.resolve(Object.keys(records)),
    now: () => NOW,
    ...overrides,
  };
}

const PAIR = [{ id: EMPTY, name: "my-ui" }, { id: OLD, name: "my-ui" }];

Deno.test("resolveServerToken: a name reaches the record behind an empty definition", async () => {
  assertEquals(
    await resolveServerToken(makeDeps(PAIR, { [OLD]: record() }), "my-ui"),
    { kind: "found", id: OLD, name: "my-ui", resolution: "shadowed" },
  );
});

Deno.test("resolveServerToken: an id means its own definition, whichever the name reaches", async () => {
  const deps = makeDeps(PAIR, { [OLD]: record(), [EMPTY]: record() });
  assertEquals(await resolveServerToken(deps, OLD), {
    kind: "found",
    id: OLD,
    name: "my-ui",
    resolution: "shadowed",
  });
  assertEquals(await resolveServerToken(deps, EMPTY), {
    kind: "found",
    id: EMPTY,
    name: "my-ui",
    resolution: "current",
  });
});

Deno.test("resolveServerToken: the token login reaches is found with an empty or failing catalog", async () => {
  const definitions = [{ id: OLD, name: "my-ui" }];
  for (
    const listDefinitionIds of [
      () => Promise.resolve([]),
      () => Promise.reject(new Error("catalog unavailable")),
    ]
  ) {
    const deps = makeDeps(definitions, { [OLD]: record() }, {
      listDefinitionIds,
    });
    assertEquals(
      await resolveServerToken(deps, "my-ui"),
      { kind: "found", id: OLD, name: "my-ui", resolution: "current" },
    );
  }
});

Deno.test("resolveServerToken: a record that cannot be read is an error, not a missing token", async () => {
  const deps = makeDeps([{ id: OLD, name: "my-ui" }], {}, {
    readRecord: () => Promise.reject(new Error("unreadable")),
  });
  await assertRejects(
    () => resolveServerToken(deps, "my-ui"),
    Error,
    "unreadable",
  );
});

Deno.test("resolveServerToken: a record that does not parse is left to the method to report", async () => {
  const deps = makeDeps([{ id: OLD, name: "my-ui" }], { [OLD]: { bad: true } });
  assertEquals((await resolveServerToken(deps, "my-ui")).kind, "found");
});

Deno.test("resolveServerToken: a definition with no record anywhere is missing", async () => {
  assertEquals(await resolveServerToken(makeDeps(PAIR, {}), "my-ui"), {
    kind: "missing",
  });
  assertEquals(
    await resolveServerToken(makeDeps([], {}), crypto.randomUUID()),
    { kind: "missing" },
  );
});

Deno.test("resolveServerToken: a record without a definition is orphaned, by name and by id", async () => {
  const deps = makeDeps([], { [OLD]: record() });
  assertEquals((await resolveServerToken(deps, "my-ui")).kind, "orphaned");
  assertEquals((await resolveServerToken(deps, OLD)).kind, "orphaned");
});

Deno.test("resolveServerToken: a record whose definition was renamed does not count for the old name", async () => {
  const deps = makeDeps([{ id: OLD, name: "renamed" }], { [OLD]: record() });
  assertEquals((await resolveServerToken(deps, "my-ui")).kind, "missing");
});

Deno.test("serverTokenTargetRefusal: an ambiguous name lists ids within the length serve sends a client", async () => {
  const ids = Array.from({ length: 5 }, () => crypto.randomUUID()).sort();
  const deps = makeDeps(
    ids.map((id) => ({ id, name: "my-ui" })),
    Object.fromEntries(ids.map((id) => [id, record()])),
  );
  const target = await resolveServerToken(deps, "my-ui");
  assertEquals(target.kind, "ambiguous");
  if (target.kind !== "ambiguous") return;
  const { code, message } = serverTokenTargetRefusal(target, "my-ui");
  assertEquals(code, "token_ambiguous");
  assertStringIncludes(message, `${ids[0]} (user:me, expires 2027-08-07`);
  assertStringIncludes(message, "and 2 more");
  assertEquals(message.length < 512, true, `${message.length} characters`);
});

Deno.test("findShadowedLiveToken: finds only a live token login does not reach", async () => {
  assertEquals(
    (await findShadowedLiveToken(
      makeDeps(PAIR, { [OLD]: record(), [EMPTY]: record() }),
      "my-ui",
    ))?.definitionId,
    OLD,
  );
  for (
    const records of [
      { [EMPTY]: record() },
      { [OLD]: record({ state: "revoked" }) },
      { [OLD]: record({ expiresAt: "2026-12-29T00:00:00.000Z" }) },
    ]
  ) {
    assertEquals(
      await findShadowedLiveToken(makeDeps(PAIR, records), "my-ui"),
      undefined,
    );
  }
});

Deno.test("createServerTokenResolutionLookup: tells current, shadowed and orphaned apart, and leaves a failed read unmarked", async () => {
  const lookup = createServerTokenResolutionLookup(makeDeps(PAIR, {}));
  assertEquals(await lookup(EMPTY, "my-ui"), "current");
  assertEquals(await lookup(OLD, "my-ui"), "shadowed");
  assertEquals(await lookup(crypto.randomUUID(), "my-ui"), "orphaned");

  const failing = createServerTokenResolutionLookup(
    makeDeps(PAIR, {}, {
      findByName: () => Promise.reject(new Error("unreadable")),
    }),
  );
  assertEquals(await failing(EMPTY, "my-ui"), undefined);
});

Deno.test("resolveServerToken and findShadowedLiveToken: one unreadable record does not hide the others", async () => {
  const corrupt = "00000000-0000-4000-8000-0000000000aa";
  const definitions = [...PAIR, { id: corrupt, name: "my-ui" }];
  const records: Record<string, unknown> = {
    [OLD]: record(),
    [EMPTY]: record(),
  };
  const deps = makeDeps(definitions, records, {
    listDefinitionIds: () => Promise.resolve([corrupt, OLD, EMPTY]),
    readRecord: (id) =>
      id === corrupt
        ? Promise.reject(new Error("unreadable"))
        : Promise.resolve(records[id]),
  });
  assertEquals(
    (await findShadowedLiveToken(deps, "my-ui"))?.definitionId,
    OLD,
  );
  assertEquals((await resolveServerToken(deps, "my-ui")).kind, "ambiguous");
});

Deno.test("createServerTokenResolutionLookup: a record whose definition was renamed is left unmarked", async () => {
  const lookup = createServerTokenResolutionLookup(
    makeDeps([{ id: OLD, name: "renamed" }], {}),
  );
  assertEquals(await lookup(OLD, "my-ui"), undefined);
});

Deno.test("createServerTokenHolderDeps: a current record that is not JSON is left to the method to report", async () => {
  const deps = createServerTokenHolderDeps(
    {
      definitionRepo: {
        findByName: () => Promise.resolve({ id: OLD, name: "my-ui" }),
      },
      unifiedDataRepo: {
        namespace: "",
        getContent: () => Promise.resolve(new TextEncoder().encode("{oops")),
      },
      dataQueryService: { query: () => Promise.resolve([]) },
    } as unknown as Parameters<typeof createServerTokenHolderDeps>[0],
  );
  assertEquals(
    await resolveServerToken(deps, "my-ui"),
    { kind: "found", id: OLD, name: "my-ui", resolution: "current" },
  );
});
