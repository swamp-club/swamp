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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { ItemDigest } from "./item_digest.ts";
import { type PromotionState, promotionState } from "./promotion_diff.ts";
import {
  PROMOTION_ITEM_KINDS,
  PromotionItem,
  promotionItemKey,
  type PromotionItemKind,
} from "./promotion_item.ts";
import {
  drawPromotionPlan,
  type PromotionAction,
  type PromotionHold,
  type PromotionPlan,
  type PromotionPlanInput,
} from "./promotion_plan.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

/** a lower value is an older version of an extension */
const VALUES = ["a", "b", "c"] as const;
type Value = typeof VALUES[number];

function makeItem(
  kind: PromotionItemKind,
  name: string,
  value: Value,
  type = "command/shell",
): PromotionItem {
  switch (kind) {
    case "extension":
      return PromotionItem.extension(
        name,
        `2026.01.02.${VALUES.indexOf(value) + 9}`,
      );
    case "vault":
      return PromotionItem.vault(`@acme/${value}`, name);
    case "behavior":
      return PromotionItem.behavior(type, {
        id: ID,
        name,
        version: 1,
        description: value,
      });
    case "workflow": {
      const result = PromotionItem.workflow({
        id: ID,
        name,
        description: value,
        ...(value === "a" ? {} : { trigger: { schedule: "0 3 * * *" } }),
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
  }
}

const MAYBE: readonly (Value | undefined)[] = [undefined, ...VALUES];
const HOLDS: readonly (PromotionHold | undefined)[] = [
  undefined,
  "vault_rule",
  "type_not_loaded",
  "vault_needs_config",
  "unresolved_step_id",
];
const FLAGS = [false, true];

const ACTIONS: Record<
  PromotionItemKind,
  { create: PromotionAction; change: PromotionAction }
> = {
  extension: { create: "pull", change: "pull" },
  vault: { create: "create", change: "none" },
  behavior: { create: "create_and_edit", change: "edit" },
  workflow: { create: "create_and_edit", change: "edit" },
};

const WITHOUT_SEND: readonly (PromotionState | undefined)[] = [
  "new",
  "changed",
];
const WITH_SEND: readonly (PromotionState | undefined)[] = [
  "conflict",
  "removed_there",
];

interface Combination {
  kind: PromotionItemKind;
  local: Value | undefined;
  sent: Value | undefined;
  server: Value | undefined;
  hold: PromotionHold | undefined;
  unreadable: boolean;
  otherType: boolean;
  send: boolean;
}

function* combinations(): Generator<Combination> {
  for (const kind of PROMOTION_ITEM_KINDS) {
    for (const local of MAYBE) {
      for (const sent of MAYBE) {
        for (const server of MAYBE) {
          for (const hold of HOLDS) {
            for (const unreadable of FLAGS) {
              for (const otherType of kind === "behavior" ? FLAGS : [false]) {
                for (const send of FLAGS) {
                  yield {
                    kind,
                    local,
                    sent,
                    server,
                    hold,
                    unreadable,
                    otherType,
                    send,
                  };
                }
              }
            }
          }
        }
      }
    }
  }
}

Deno.test("drawPromotionPlan property: every combination is sent, refused and counted by the rules", () => {
  for (const combination of combinations()) {
    const { kind, hold, unreadable, otherType, send } = combination;
    const said = JSON.stringify(combination);
    const key = promotionItemKey(kind, "x");
    const build = (value: Value | undefined, type?: string) =>
      value && makeItem(kind, "x", value, type);
    const local = build(combination.local);
    const sent = build(combination.sent);
    const server = build(
      combination.server,
      otherType ? "swamp/echo" : undefined,
    );
    const digest = (item: PromotionItem | undefined) =>
      item && ItemDigest.of(item);
    const plan = drawPromotionPlan({
      local: {
        items: local ? [local] : [],
        held: new Map(hold ? [[key, hold]] : []),
        dependencies: new Map(),
      },
      sent: new Map(sent ? [[key, ItemDigest.of(sent)]] : []),
      server: {
        items: server ? [server] : [],
        unreadable: new Set(unreadable ? [key] : []),
      },
      send: new Set(send ? [key] : []),
    });
    const refusal = plan.refusedSends.find((refused) => refused.key === key);

    const isLocal = local !== undefined || hold !== undefined;
    if (!isLocal && sent === undefined) {
      assertEquals(plan.items, [], said);
      assertEquals(refusal?.reason, send ? "unknown_item" : undefined, said);
      continue;
    }
    assertEquals(plan.items.length, 1, said);
    const [item] = plan.items;

    const known = (local !== undefined || hold === undefined) &&
      !(unreadable && isLocal);
    const state = !known
      ? undefined
      : unreadable
      ? "removed_here"
      : promotionState({
        local: digest(local),
        sent: digest(sent),
        server: digest(server),
      });
    assertEquals(item.state, state, said);

    const exists = unreadable || server !== undefined;
    const blocked = !known ||
      (hold !== undefined &&
        !(exists && (hold === "vault_needs_config" ||
          (hold === "type_not_loaded" && kind === "vault" &&
            local !== undefined)))) ||
      (exists && (
        kind === "vault" || otherType ||
        (kind === "extension" && combination.local! <= combination.server!)
      ));
    const isSent = !blocked &&
      (WITHOUT_SEND.includes(state) || (send && WITH_SEND.includes(state)));
    assertEquals(
      item.action,
      isSent ? ACTIONS[kind][exists ? "change" : "create"] : "none",
      said,
    );
    assertEquals(
      item.reason === undefined,
      isSent || state === "in_sync",
      said,
    );
    assertEquals(
      item.addsSchedule,
      isSent && kind === "workflow" && combination.local !== "a" &&
        (combination.server ?? "a") === "a",
      said,
    );
    const unchanged = combination.local !== undefined &&
      combination.local === combination.sent;
    assertEquals(
      item.unsentChange,
      isLocal && !isSent && state !== "in_sync" && !unchanged,
      said,
    );
    assertEquals(
      refusal === undefined,
      !send || (isSent && WITH_SEND.includes(state)),
      said,
    );
  }
});

const arbSide = fc.dictionary(
  fc.constantFrom("a", "b", "c"),
  fc.constantFrom(...VALUES),
);
const arbItems = fc.tuple(...PROMOTION_ITEM_KINDS.map(() => arbSide)).map(
  (sides) =>
    sides.flatMap((side, index) =>
      Object.entries(side).map(([name, value]) =>
        makeItem(PROMOTION_ITEM_KINDS[index], name, value)
      )
    ),
);
const ALL_KEYS = PROMOTION_ITEM_KINDS.flatMap((kind) =>
  ["a", "b", "c"].map((name) => promotionItemKey(kind, name))
);
const arbKeys = fc.subarray(ALL_KEYS).map((keys) => new Set(keys));
const arbInput: fc.Arbitrary<PromotionPlanInput> = fc.record({
  local: fc.record({
    items: arbItems,
    held: fc.constant(new Map<string, PromotionHold>()),
    dependencies: fc.dictionary(
      fc.constantFrom("a", "b", "c"),
      fc.subarray(["a", "b", "c"]),
    ).map((edges) => new Map(Object.entries(edges))),
  }),
  sent: arbItems.map((items) =>
    new Map(items.map((item) => [item.key, ItemDigest.of(item)]))
  ),
  server: fc.record({
    items: arbItems,
    unreadable: fc.oneof(fc.constant(new Set<string>()), arbKeys),
  }),
  send: arbKeys,
});

function applied(
  input: PromotionPlanInput,
  plan: PromotionPlan,
): PromotionPlanInput {
  const local = new Map(input.local.items.map((item) => [item.key, item]));
  const server = new Map(input.server.items.map((item) => [item.key, item]));
  const sent = new Map(input.sent);
  for (const { key, action, state } of plan.items) {
    if (action !== "none") server.set(key, local.get(key)!);
    if (action === "none" && state !== "in_sync") continue;
    const item = local.get(key);
    if (item) sent.set(key, ItemDigest.of(item));
    else sent.delete(key);
  }
  return {
    ...input,
    sent,
    server: { ...input.server, items: [...server.values()] },
    send: new Set(),
  };
}

Deno.test("drawPromotionPlan property: a send followed by a plan is in sync, and the rest is as it was", () => {
  fc.assert(fc.property(arbInput, (input) => {
    const before = drawPromotionPlan(input);
    const after = new Map(
      drawPromotionPlan(applied(input, before)).items
        .map((item) => [item.key, item]),
    );
    for (const item of before.items) {
      const next = after.get(item.key);
      if (next === undefined) assertEquals(item.state, "in_sync");
      else {
        assertEquals(
          next.state,
          item.action === "none" ? item.state : "in_sync",
        );
        assertEquals(next.action, "none");
      }
    }
  }));
});

Deno.test("drawPromotionPlan property: every send key is sent or refused and never both", () => {
  fc.assert(fc.property(arbInput, (input) => {
    const plan = drawPromotionPlan(input);
    const refused = plan.refusedSends.map(({ key }) => key);
    const sent = plan.items
      .filter((item) =>
        item.action !== "none" && WITH_SEND.includes(item.state)
      )
      .map(({ key }) => key);
    assertEquals([...refused, ...sent].sort(), [...input.send].sort());
  }));
});

Deno.test("PromotionPlan property: equality holds for the same input in any order and sees a digest change on either side", () => {
  fc.assert(
    fc.property(
      arbInput,
      fc.constantFrom("local" as const, "server" as const),
      fc.nat(),
      fc.constantFrom(...VALUES),
      (input, side, pick, value) => {
        const plan = drawPromotionPlan(input);
        assert(plan.equals(drawPromotionPlan({
          ...input,
          local: { ...input.local, items: input.local.items.toReversed() },
          server: { ...input.server, items: input.server.items.toReversed() },
        })));

        const items = [...input[side].items];
        if (items.length === 0) return;
        const index = pick % items.length;
        const { key, kind, name } = items[index];
        const changed = makeItem(kind, name, value);
        const isListed = plan.items.some((item) => item.key === key) &&
          !(side === "server" && input.server.unreadable.has(key));
        const same = items[index].equals(changed) || !isListed;
        items[index] = changed;
        const other = drawPromotionPlan({
          ...input,
          [side]: { ...input[side], items },
        });
        assertEquals(plan.equals(other), same);
        assertEquals(other.equals(plan), same);
      },
    ),
  );
});

Deno.test("drawPromotionPlan property: kinds are in order and an extension's dependencies precede it outside a cycle", () => {
  fc.assert(fc.property(arbInput, (input) => {
    const plan = drawPromotionPlan(input);
    const kinds = plan.items.map(({ kind }) =>
      PROMOTION_ITEM_KINDS.indexOf(kind)
    );
    assertEquals(kinds, kinds.toSorted());

    const { dependencies } = input.local;
    const names = plan.items.filter(({ kind }) => kind === "extension")
      .map(({ name }) => name);
    const reaches = (from: string, to: string, seen = new Set<string>()) =>
      (dependencies.get(from) ?? []).some((name): boolean => {
        if (name === to) return true;
        if (seen.has(name)) return false;
        seen.add(name);
        return reaches(name, to, seen);
      });
    for (const [dependent, needs] of dependencies) {
      for (const dependency of needs) {
        if (!names.includes(dependent) || !names.includes(dependency)) continue;
        if (reaches(dependency, dependent)) continue;
        assert(names.indexOf(dependency) < names.indexOf(dependent));
      }
    }
  }));
});
