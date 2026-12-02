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
import { UserError } from "../errors.ts";
import { ItemDigest } from "./item_digest.ts";
import { PromotionItem } from "./promotion_item.ts";
import {
  drawPromotionPlan,
  type PlannedItem,
  type PromotionHold,
  type PromotionPlanInput,
  type SendRefusalReason,
} from "./promotion_plan.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

function behavior(description: string, type = "command/shell", name = "edge") {
  return PromotionItem.behavior(type, {
    id: ID,
    name,
    version: 1,
    description,
  });
}

function workflow(trigger?: Record<string, unknown>, description = "") {
  const result = PromotionItem.workflow({
    id: ID,
    name: "release",
    description,
    ...(trigger ? { trigger } : {}),
    jobs: [{
      name: "j",
      steps: [{
        name: "s",
        task: {
          type: "model_method",
          modelIdOrName: "edge",
          methodName: "run",
        },
      }],
    }],
  }, { behaviors: [], workflows: [] });
  assert(result.ok);
  return result.item;
}

const extension = PromotionItem.extension;
const vault = PromotionItem.vault;

interface Given {
  local?: PromotionItem[];
  sent?: PromotionItem[];
  server?: PromotionItem[];
  held?: Record<string, PromotionHold>;
  dependencies?: Record<string, string[]>;
  unreadable?: string[];
  send?: string[];
}

function inputOf(given: Given): PromotionPlanInput {
  return {
    local: {
      items: given.local ?? [],
      held: new Map(Object.entries(given.held ?? {})),
      dependencies: new Map(Object.entries(given.dependencies ?? {})),
    },
    sent: new Map(
      (given.sent ?? []).map((item) => [item.key, ItemDigest.of(item)]),
    ),
    server: {
      items: given.server ?? [],
      unreadable: new Set(given.unreadable ?? []),
    },
    send: new Set(given.send ?? []),
  };
}

const draw = (given: Given) => drawPromotionPlan(inputOf(given));

const A = behavior("a");
const B = behavior("b");
const C = behavior("c");
const OTHER_TYPE = behavior("b", "swamp/echo");
const V1 = extension("@acme/tools", "2026.01.02.1");
const V2 = extension("@acme/tools", "2026.01.02.2");
const V10 = extension("@acme/tools", "2026.01.02.10");
const MAIN = vault("local_encryption", "main");
const MAIN_OTHER = vault("@acme/vault", "main");

type Expected = Partial<
  Pick<
    PlannedItem,
    "state" | "action" | "reason" | "unsentChange" | "addsSchedule"
  >
>;

const CASES: [string, Given, Expected, string?][] = [
  ["a new behavior is created and edited", { local: [A] }, {
    state: "new",
    action: "create_and_edit",
  }],
  ["a changed behavior is edited", { local: [B], sent: [A], server: [A] }, {
    state: "changed",
    action: "edit",
  }],
  ["a behavior in sync has nothing to send", { local: [A], server: [A] }, {
    state: "in_sync",
  }],
  ["one removed on both sides stays in the plan", { sent: [A] }, {
    state: "in_sync",
  }],
  ["one removed here is a notice", { sent: [A], server: [A] }, {
    state: "removed_here",
    reason: "removed_here",
  }],
  ["one removed there is a notice", { local: [A], sent: [A] }, {
    state: "removed_there",
    reason: "removed_there",
  }],
  ["one removed there is created again by --send", {
    local: [A],
    sent: [A],
    send: [A.key],
  }, { state: "removed_there", action: "create_and_edit" }],
  ["a server change is a notice", { local: [A], sent: [A], server: [B] }, {
    state: "server_changed",
    reason: "server_changed",
  }],
  ["a conflict is the user's change not sent", {
    local: [B],
    sent: [A],
    server: [C],
  }, { state: "conflict", reason: "conflict", unsentChange: true }],
  ["a conflict is edited by --send", {
    local: [B],
    sent: [A],
    server: [C],
    send: [B.key],
  }, { state: "conflict", action: "edit" }],
  ["a conflict removed on the server is created by --send", {
    local: [B],
    sent: [A],
    send: [B.key],
  }, { state: "conflict", action: "create_and_edit" }],
  ["a behavior of another type on the server", {
    local: [OTHER_TYPE],
    sent: [A],
    server: [A],
  }, { state: "changed", reason: "type_differs", unsentChange: true }],
  ["another type is the reason before the vault rule and the conflict", {
    local: [OTHER_TYPE],
    server: [A],
    held: { [A.key]: "vault_rule" },
  }, { state: "conflict", reason: "type_differs", unsentChange: true }],
  ["a changed behavior the vault rule refuses", {
    local: [B],
    sent: [A],
    server: [A],
    held: { [A.key]: "vault_rule" },
  }, { state: "changed", reason: "vault_rule", unsentChange: true }],
  ["a refused behavior removed there and unchanged here is a notice", {
    local: [A],
    sent: [A],
    held: { [A.key]: "vault_rule" },
  }, { state: "removed_there", reason: "vault_rule" }],
  ["a refused behavior in sync has nothing to send", {
    local: [A],
    server: [A],
    held: { [A.key]: "vault_rule" },
  }, { state: "in_sync" }],
  ["a server change shows before the vault rule", {
    local: [A],
    sent: [A],
    server: [B],
    held: { [A.key]: "vault_rule" },
  }, { state: "server_changed", reason: "server_changed" }],
  ["one never sent that cannot be compared", {
    local: [A],
    unreadable: [A.key],
  }, { state: undefined, reason: "cannot_compare", unsentChange: true }],
  ["one changed here that cannot be compared", {
    local: [B],
    sent: [A],
    unreadable: [A.key],
  }, { state: undefined, reason: "cannot_compare", unsentChange: true }],
  ["one unchanged here that cannot be compared is a notice", {
    local: [A],
    sent: [A],
    unreadable: [A.key],
  }, { state: undefined, reason: "cannot_compare" }],
  ["one listed and not comparable is not comparable", {
    local: [B],
    sent: [A],
    server: [A],
    unreadable: [A.key],
  }, { state: undefined, reason: "cannot_compare", unsentChange: true }],
  ["the vault rule is the reason when the server side is unknown too", {
    local: [A],
    unreadable: [A.key],
    held: { [A.key]: "vault_rule" },
  }, { state: undefined, reason: "vault_rule", unsentChange: true }],
  ["one removed here that cannot be compared is there still", {
    sent: [A],
    unreadable: [A.key],
  }, { state: "removed_here", reason: "removed_here" }],
  ["a workflow whose step ids do not resolve", {
    held: { "workflow:release": "unresolved_step_id" },
    sent: [workflow()],
    server: [workflow()],
  }, {
    state: undefined,
    reason: "unresolved_step_id",
    unsentChange: true,
  }, "workflow:release"],
  ["a new extension is pulled", { local: [V1] }, {
    state: "new",
    action: "pull",
  }],
  ["a newer extension is pulled", {
    local: [V10],
    sent: [V2],
    server: [V2],
  }, { state: "changed", action: "pull" }],
  ["an older extension", { local: [V1], sent: [V2], server: [V2] }, {
    state: "changed",
    reason: "server_version_newer",
    unsentChange: true,
  }],
  ["a newer extension in conflict waits for --send", {
    local: [V2],
    server: [V1],
  }, { state: "conflict", reason: "conflict", unsentChange: true }],
  ["a newer extension in conflict is pulled by --send", {
    local: [V2],
    server: [V1],
    send: [V1.key],
  }, { state: "conflict", action: "pull" }],
  ["an older extension in conflict", { local: [V1], server: [V2] }, {
    state: "conflict",
    reason: "server_version_newer",
    unsentChange: true,
  }],
  ["an extension whose version here is not a CalVer", {
    local: [extension("@acme/tools", "1.0.0")],
    server: [V1],
  }, { state: "conflict", reason: "cannot_compare", unsentChange: true }],
  ["an extension whose version there is not a CalVer", {
    local: [V1],
    server: [extension("@acme/tools", "latest")],
  }, { state: "conflict", reason: "cannot_compare", unsentChange: true }],
  ["two spellings of one version", {
    local: [extension("@acme/tools", "2026.01.02.01")],
    server: [V1],
  }, { state: "conflict", reason: "cannot_compare", unsentChange: true }],
  ["an extension the server lacks needs no comparison", {
    local: [extension("@acme/tools", "1.0.0")],
  }, { state: "new", action: "pull" }],
  ["a new vault is created", { local: [MAIN] }, {
    state: "new",
    action: "create",
  }],
  ["a new vault whose type needs config", {
    local: [MAIN],
    held: { [MAIN.key]: "vault_needs_config" },
  }, { state: "new", reason: "vault_needs_config", unsentChange: true }],
  ["an existing vault is never edited", {
    local: [MAIN_OTHER],
    sent: [MAIN],
    server: [MAIN],
    held: { [MAIN.key]: "vault_needs_config" },
  }, { state: "changed", reason: "existing_vault", unsentChange: true }],
  ["a vault that exists needs no config", {
    local: [MAIN],
    unreadable: [MAIN.key],
    held: { [MAIN.key]: "vault_needs_config" },
  }, { state: undefined, reason: "cannot_compare", unsentChange: true }],
  ["a new vault whose type is not loaded", {
    local: [MAIN],
    held: { [MAIN.key]: "type_not_loaded" },
  }, { state: "new", reason: "type_not_loaded", unsentChange: true }],
  ["a vault that exists needs no loaded type", {
    local: [MAIN_OTHER],
    sent: [MAIN],
    server: [MAIN],
    held: { [MAIN.key]: "type_not_loaded" },
  }, { state: "changed", reason: "existing_vault", unsentChange: true }],
  ["a vault of a renamed type is in sync with the current one", {
    local: [vault("aws", "main")],
    server: [vault("@swamp/aws-sm", "main")],
  }, { state: "in_sync" }],
  ["a vault of the current type is in sync with a renamed one", {
    local: [vault("@swamp/azure-kv", "main")],
    server: [vault("azure", "main")],
  }, { state: "in_sync" }],
  ["a new item whose name the server refuses is blocked", {
    local: [A],
    held: { [A.key]: "name_refused" },
  }, { state: "new", reason: "name_refused", unsentChange: true }],
  ["an item the server has is edited whatever its name", {
    local: [B],
    sent: [A],
    server: [A],
    held: { [A.key]: "name_refused" },
  }, { state: "changed", action: "edit" }],
  ["a new workflow with a schedule adds one", {
    local: [workflow({ schedule: "0 3 * * *" })],
  }, { state: "new", action: "create_and_edit", addsSchedule: true }],
  ["an edit that brings a schedule adds one", {
    local: [workflow({ schedule: "0 3 * * *" })],
    sent: [workflow()],
    server: [workflow()],
  }, { state: "changed", action: "edit", addsSchedule: true }],
  ["a server trigger without a schedule has none", {
    local: [workflow({ schedule: "0 3 * * *" })],
    sent: [workflow({ inputs: { a: 1 } })],
    server: [workflow({ inputs: { a: 1 } })],
  }, { state: "changed", action: "edit", addsSchedule: true }],
  ["an edit that changes a schedule adds none", {
    local: [workflow({ schedule: "0 4 * * *" })],
    sent: [workflow({ schedule: "0 3 * * *" })],
    server: [workflow({ schedule: "0 3 * * *" })],
  }, { state: "changed", action: "edit" }],
  ["an edit that removes a schedule adds none", {
    local: [workflow()],
    sent: [workflow({ schedule: "0 3 * * *" })],
    server: [workflow({ schedule: "0 3 * * *" })],
  }, { state: "changed", action: "edit" }],
  ["a workflow that is not sent adds no schedule", {
    local: [workflow({ schedule: "0 3 * * *" })],
    server: [workflow()],
  }, { state: "conflict", reason: "conflict", unsentChange: true }],
];

for (const [name, given, expected, key] of CASES) {
  Deno.test(`drawPromotionPlan: ${name}`, () => {
    const plan = draw(given);
    assertEquals(plan.items.length, 1);
    const [{ state, action, reason, unsentChange, addsSchedule }] = plan.items;
    assertEquals({ state, action, reason, unsentChange, addsSchedule }, {
      state: undefined,
      action: "none",
      reason: undefined,
      unsentChange: false,
      addsSchedule: false,
      ...expected,
    });
    if (key) assertEquals(plan.items[0].key, key);
    assertEquals(plan.refusedSends, []);
  });
}

const REFUSALS: [string, Given, SendRefusalReason][] = [
  ["an unknown key", { send: ["behavior:none"] }, "unknown_item"],
  ["a key of no kind", { send: ["edge"] }, "unknown_item"],
  ["the server's own item", { server: [A], send: [A.key] }, "unknown_item"],
  ["a new item", { local: [A], send: [A.key] }, "not_sendable_state"],
  ["an item in sync", {
    local: [A],
    server: [A],
    send: [A.key],
  }, "not_sendable_state"],
  ["a changed item", {
    local: [B],
    sent: [A],
    server: [A],
    send: [A.key],
  }, "not_sendable_state"],
  ["one removed here", {
    sent: [A],
    server: [A],
    send: [A.key],
  }, "not_sendable_state"],
  ["a server change", {
    local: [A],
    sent: [A],
    server: [B],
    send: [A.key],
  }, "not_sendable_state"],
  ["one that cannot be compared", {
    local: [A],
    unreadable: [A.key],
    send: [A.key],
  }, "cannot_compare"],
  ["a behavior of another type", {
    local: [OTHER_TYPE],
    server: [A],
    send: [A.key],
  }, "type_differs"],
  ["a changed behavior of another type", {
    local: [OTHER_TYPE],
    sent: [A],
    server: [A],
    send: [A.key],
  }, "type_differs"],
  ["a behavior the vault rule refuses", {
    local: [A],
    sent: [A],
    held: { [A.key]: "vault_rule" },
    send: [A.key],
  }, "vault_rule"],
  ["an existing vault", {
    local: [MAIN_OTHER],
    server: [MAIN],
    send: [MAIN.key],
  }, "existing_vault"],
  ["a vault that needs config", {
    local: [MAIN],
    sent: [MAIN],
    held: { [MAIN.key]: "vault_needs_config" },
    send: [MAIN.key],
  }, "vault_needs_config"],
  ["an extension older than the server's", {
    local: [V1],
    server: [V2],
    send: [V1.key],
  }, "server_version_newer"],
  ["an extension whose versions cannot be compared", {
    local: [extension("@acme/tools", "1.0.0")],
    server: [V2],
    send: [V1.key],
  }, "cannot_compare"],
  ["a workflow whose step ids do not resolve", {
    held: { "workflow:release": "unresolved_step_id" },
    send: ["workflow:release"],
  }, "unresolved_step_id"],
];

for (const [name, given, reason] of REFUSALS) {
  Deno.test(`drawPromotionPlan: refuses --send of ${name}`, () => {
    const plan = draw(given);
    assertEquals(plan.refusedSends, [{ key: given.send![0], reason }]);
  });
}

Deno.test("drawPromotionPlan: orders by kind, and extensions dependencies first", () => {
  const plan = draw({
    local: [
      workflow(),
      behavior("z", "command/shell", "z"),
      behavior("a", "command/shell", "a"),
      MAIN,
      extension("@acme/a", "2026.01.02.1"),
      extension("@acme/b", "2026.01.02.1"),
      extension("@acme/c", "2026.01.02.1"),
    ],
    sent: [extension("@acme/gone", "2026.01.02.1")],
    server: [extension("@acme/b", "2026.01.02.1")],
    dependencies: { "@acme/a": ["@acme/b"], "@acme/b": ["@acme/c"] },
  });
  assertEquals(plan.items.map(({ key }) => key), [
    "extension:@acme/c",
    "extension:@acme/b",
    "extension:@acme/a",
    "extension:@acme/gone",
    "vault:main",
    "behavior:a",
    "behavior:z",
    "workflow:release",
  ]);
});

Deno.test("drawPromotionPlan: gives each side's digest", () => {
  const [item] = draw({ local: [B], sent: [A], server: [C] }).items;
  assertEquals(item.localDigest?.value, ItemDigest.of(B).value);
  assertEquals(item.serverDigest?.value, ItemDigest.of(C).value);
});

Deno.test("drawPromotionPlan: refuses an item given twice, by name, and a key of no kind", () => {
  for (const given of [{ local: [A, B] }, { server: [A, B] }]) {
    assertThrows(() => draw(given), UserError, A.key);
  }
  assertThrows(() => draw({ held: { edge: "vault_rule" } }), UserError, "edge");
});

Deno.test("drawPromotionPlan: takes two server items of one name that cannot be compared", () => {
  const plan = draw({ local: [A], server: [B, C], unreadable: [A.key] });
  assertEquals(plan.items[0].reason, "cannot_compare");
});

Deno.test("PromotionPlan.equals: a conflict whose server side changed again is another plan", () => {
  const given = { local: [B], sent: [A] };
  const shown = draw({ ...given, server: [C] });
  assert(shown.equals(draw({ ...given, server: [C] })));
  const again = draw({ ...given, server: [behavior("d")] });
  assertEquals(again.items[0].reason, "conflict");
  assert(!shown.equals(again));
});

Deno.test("PromotionPlan.equals: a new item of the server's own is the same plan", () => {
  const given = { local: [A], server: [A] };
  assert(draw(given).equals(draw({ ...given, server: [A, MAIN] })));
});

Deno.test("PromotionPlan.equals: a refused send is another plan", () => {
  assert(!draw({}).equals(draw({ send: ["behavior:none"] })));
});
