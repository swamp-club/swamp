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
import { UserError } from "../../domain/errors.ts";
import { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import {
  type PromotionItemRead,
  promotionListing,
  PromotionRefusedError,
} from "./promotion_server.ts";
import {
  type PromotionServerReader,
  readPromotionServer,
} from "./read_promotion_server.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

function behavior(name: string): PromotionItem {
  return PromotionItem.behavior("test/dns", {
    id: crypto.randomUUID(),
    name,
    version: 1,
    tags: {},
    globalArguments: {},
  });
}

function read(item: PromotionItem, id: string): PromotionItemRead {
  return { ok: true, id, item, computed: [] };
}

function reader(
  overrides: Partial<PromotionServerReader> = {},
): PromotionServerReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    listBehaviors: () =>
      Promise.resolve(
        promotionListing([
          { id: ID, name: "dns", type: "test/dns" },
          { id: "other", name: "own", type: "test/dns" },
        ]),
      ),
    listWorkflows: () => Promise.resolve(promotionListing([])),
    listVaults: () =>
      Promise.resolve(
        promotionListing([
          { name: "prod", type: "local_encryption" },
          { name: "own", type: "local_encryption" },
        ]),
      ),
    listExtensions: () =>
      Promise.resolve(
        promotionListing([{ name: "@acme/edge", version: "2026.01.02.1" }]),
      ),
    readBehavior: (ref) => {
      reads.push(ref.id);
      return Promise.resolve(read(behavior(ref.name), ref.id));
    },
    readWorkflow: () => Promise.reject(new Error("no workflow is listed")),
    ...overrides,
  };
}

const WANTED = new Set([
  "behavior:dns",
  "vault:prod",
  "extension:@acme/edge",
  "workflow:gone",
]);

Deno.test("readPromotionServer: reads by the id listed and leaves the server's own alone", async () => {
  const server = reader();
  const { items, unreadable } = await readPromotionServer(server, WANTED);
  assertEquals(items.map(({ key }) => key), [
    "extension:@acme/edge",
    "vault:prod",
    "behavior:dns",
  ]);
  assertEquals(server.reads, [ID]);
  assertEquals(unreadable.size, 0);
});

Deno.test("readPromotionServer: a refused read marks its item with the serve's code", async () => {
  const { items, unreadable } = await readPromotionServer(
    reader({
      readBehavior: () =>
        Promise.reject(new PromotionRefusedError("no", "unauthorized")),
    }),
    WANTED,
  );
  assertEquals(items.length, 2);
  assertEquals([...unreadable], [["behavior:dns", {
    reason: "refused",
    code: "unauthorized",
    unresolved: [],
  }]]);
});

Deno.test("readPromotionServer: any other failure of a read stops", async () => {
  await assertRejects(
    () =>
      readPromotionServer(
        reader({
          readBehavior: () =>
            Promise.reject(new UserError("gone", "connection_lost")),
        }),
        WANTED,
      ),
    UserError,
    "gone",
  );
});

Deno.test("readPromotionServer: a listing that fails stops, a refusal too", async () => {
  for (
    const listing of [
      "listBehaviors",
      "listWorkflows",
      "listVaults",
      "listExtensions",
    ] as const
  ) {
    await assertRejects(
      () =>
        readPromotionServer(
          reader({
            [listing]: () =>
              Promise.reject(new PromotionRefusedError("no", "unauthorized")),
          }),
          WANTED,
        ),
      PromotionRefusedError,
    );
  }
});

Deno.test("readPromotionServer: a name held twice is never read and never an item", async () => {
  const twice = <T>(item: T) => promotionListing([item, item] as never[]);
  const server = reader({
    listBehaviors: () =>
      Promise.resolve(twice({ id: ID, name: "dns", type: "test/dns" })),
    listVaults: () =>
      Promise.resolve(twice({ name: "prod", type: "local_encryption" })),
    listExtensions: () =>
      Promise.resolve(twice({ name: "@acme/edge", version: "2026.01.02.1" })),
  });
  const { items, unreadable } = await readPromotionServer(server, WANTED);
  assertEquals(items, []);
  assertEquals(server.reads, []);
  assertEquals(
    [...unreadable].map(([key, { reason }]) => [key, reason]),
    [
      ["extension:@acme/edge", "duplicated"],
      ["vault:prod", "duplicated"],
      ["behavior:dns", "duplicated"],
    ],
  );
});

Deno.test("readPromotionServer: an item no promotion item can be made of is not comparable", async () => {
  const { unreadable } = await readPromotionServer(
    reader({
      listVaults: () =>
        Promise.resolve(promotionListing([{ name: "prod", type: " " }])),
      listExtensions: () =>
        Promise.resolve(
          promotionListing([{ name: "@acme/edge", version: "" }]),
        ),
    }),
    WANTED,
  );
  assertEquals(
    [...unreadable.values()].map(({ reason }) => reason),
    ["unparseable", "unparseable"],
  );
});

Deno.test("readPromotionServer: a workflow's step ids resolve against every item listed", async () => {
  let given: unknown;
  await readPromotionServer(
    reader({
      listWorkflows: () =>
        Promise.resolve(
          promotionListing([{ id: "w1", name: "nightly" }, {
            id: "w2",
            name: "own",
          }]),
        ),
      readWorkflow: (_ref, targets) => {
        given = targets;
        return Promise.resolve({
          ok: false,
          reason: "no_definition",
          unresolved: [],
        });
      },
    }),
    new Set(["workflow:nightly"]),
  );
  const targets = given as {
    behaviors: { name: string }[];
    workflows: { name: string }[];
  };
  assertEquals(targets.behaviors.map(({ name }) => name), ["dns", "own"]);
  assertEquals(targets.workflows.map(({ name }) => name), ["nightly", "own"]);
});

Deno.test("readPromotionServer: a refused listing says which it is, and for a denial the grant that lists it", async () => {
  for (
    const [method, kind, grant] of [
      ["listExtensions", "extensions", "behavior:*"],
      ["listVaults", "vaults", "vault:*"],
      ["listBehaviors", "behaviors", "behavior:*"],
      ["listWorkflows", "workflows", "workflow:*"],
    ] as const
  ) {
    const refused = (code: string) =>
      assertRejects(
        () =>
          readPromotionServer(
            reader({
              [method]: () =>
                Promise.reject(new PromotionRefusedError("said so", code)),
            }),
            WANTED,
          ),
        PromotionRefusedError,
      );
    const denied = await refused("unauthorized");
    assertEquals(denied.code, "unauthorized");
    assertStringIncludes(denied.message, `did not list its ${kind}`);
    assertStringIncludes(denied.message, `read on ${grant}`);
    assertStringIncludes(denied.message, "said so");
    const failed = await refused("search_failed");
    assertStringIncludes(failed.message, `did not list its ${kind}`);
    assertEquals(failed.message.includes("You need"), false);
  }
});
