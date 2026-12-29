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
import { assertEquals, assertNotEquals } from "@std/assert";
import { type LifecycleTrigger, signalTriggerPosition } from "./lifecycle.ts";
import {
  parseChainTags,
  TRIGGER_CHAIN_TAG,
  TRIGGER_DEPTH_TAG,
  TRIGGER_EVENT_TAG,
  TRIGGER_TAG,
  triggerEventId,
  triggerId,
  triggerLabel,
  triggerRunTags,
  trustedRunChain,
  wokenChainTags,
} from "./lifecycle_trigger_firing.ts";

Deno.test("triggerId: the same declaration gives the same id whatever the order of in, and another declaration another id", () => {
  const a = { on: { schedule: "0 9 * * *" }, in: ["a", "b"], run: "remind" };
  const reordered = { ...a, in: ["b", "a"] };
  assertEquals(triggerId(a), triggerId(reordered));
  assertNotEquals(triggerId(a), triggerId({ ...a, run: "other" }));
  assertEquals(triggerId(a).length, 8);
});

Deno.test("triggerId: a run trigger keeps the id its stored claims are keyed by", () => {
  assertEquals(
    [
      {
        on: { schedule: "0 9 * * *" },
        in: ["review", "draft"],
        run: "remind",
      },
      { on: { transition: { to: "approved" } }, run: "close" },
      {
        on: {
          transition: {
            type: "@acme/release",
            to: "shipped",
            target: "${{ self.name }}",
          },
        },
        in: ["approved"],
        run: "close",
      },
    ].map(triggerId),
    ["3074cbaf", "a021a3ca", "46ecc543"],
  );
});

Deno.test("triggerId: a signal's workflow, key and scope tell two triggers apart, but not its payload", () => {
  const on = { transition: { to: "approved" } };
  const signal = {
    workflow: "deploy",
    key: "ready",
    scope: "${{ self.name }}",
    payload: { a: 1, b: { c: 2, d: 3 } },
  };
  const id = triggerId({ on, signal });
  assertEquals(
    triggerId({
      on,
      signal: { ...signal, payload: { a: 2 } },
    }),
    id,
  );
  const others = [
    { ...signal, workflow: "other" },
    { ...signal, key: "other" },
    { ...signal, scope: undefined },
  ].map((other) => triggerId({ on, signal: other }));
  assertEquals(
    new Set([id, ...others, triggerId({ on, run: "deploy" })]).size,
    5,
  );
  assertEquals(
    triggerLabel({ on, signal }),
    "self reaching approved -> signal deploy/ready",
  );
});

Deno.test("triggerEventId: signal triggers on one event differ by position, the first keeps the plain id, and an edited signal keeps its own", () => {
  const on = { transition: { to: "approved" } };
  const signal = { workflow: "deploy", key: "ready" };
  const first: LifecycleTrigger = { on, signal };
  const second: LifecycleTrigger = { on, signal: { ...signal, key: "other" } };
  const elsewhere: LifecycleTrigger = {
    on: { transition: { to: "draft" } },
    signal,
  };
  const ids = (triggers: LifecycleTrigger[]) => {
    return triggers.map((t) =>
      triggerEventId(t, signalTriggerPosition({ triggers }, t))
    );
  };
  const run: LifecycleTrigger = { on, run: "close" };
  const [, a, , b] = ids([run, first, elsewhere, second]);
  assertEquals(a, triggerEventId(first));
  assertNotEquals(a, b);
  const edited = { on, signal: { ...signal, workflow: "renamed" } };
  assertEquals(ids([first, edited]), [a, b]);
});

Deno.test("triggerLabel and triggerRunTags: name the trigger, its event and its depth", () => {
  const scheduled = { on: { schedule: "0 9 * * *" }, run: "remind" };
  const same = { on: { transition: { to: "approved" } }, run: "close" };
  const other = {
    on: { transition: { type: "@acme/release", to: "shipped" } },
    run: "close",
  };
  assertEquals(triggerLabel(scheduled), "schedule 0 9 * * * -> remind");
  assertEquals(triggerLabel(same), "self reaching approved -> close");
  assertEquals(triggerLabel(other), "@acme/release reaching shipped -> close");
  assertEquals(triggerRunTags(same, "v3", { id: "b1:v2", depth: 2 }), {
    [TRIGGER_TAG]: "self reaching approved -> close",
    [TRIGGER_EVENT_TAG]: "v3",
    [TRIGGER_DEPTH_TAG]: "2",
    [TRIGGER_CHAIN_TAG]: "b1:v2",
  });
});

Deno.test("parseChainTags: reads a chain only when both its id and a positive whole depth are tagged", () => {
  const tags = (chain?: string, depth?: string) => ({
    ...(chain !== undefined ? { [TRIGGER_CHAIN_TAG]: chain } : {}),
    ...(depth !== undefined ? { [TRIGGER_DEPTH_TAG]: depth } : {}),
  });
  assertEquals(parseChainTags(tags("b1:v2", "3")), { id: "b1:v2", depth: 3 });
  assertEquals(parseChainTags(undefined), undefined);
  assertEquals(parseChainTags({}), undefined);
  assertEquals(parseChainTags(tags(undefined, "3")), undefined);
  assertEquals(parseChainTags(tags("b1:v2")), undefined);
  assertEquals(parseChainTags(tags("", "3")), undefined);
  for (const depth of ["0", "-1", "1.5", "x", "", "99999999999999999999"]) {
    assertEquals(parseChainTags(tags("b1:v2", depth)), undefined, depth);
  }
});

Deno.test("trustedRunChain: only the trigger service's runs may name a chain; anyone else's chain tags are ignored", () => {
  const tags = {
    [TRIGGER_CHAIN_TAG]: "b1:v2",
    [TRIGGER_DEPTH_TAG]: "10",
  };
  assertEquals(trustedRunChain("service:lifecycle-trigger", tags), {
    id: "b1:v2",
    depth: 10,
  });
  for (
    const initiatedBy of [
      "user:alice",
      "ghost",
      "service:lifecycle-timer",
      "service:lifecycle-trigger ",
      undefined,
    ]
  ) {
    assertEquals(trustedRunChain(initiatedBy, tags), undefined, initiatedBy);
  }
});

Deno.test("trustedRunChain: a woken run's latest wake decides, whoever started it and whatever it is tagged", () => {
  const tags = {
    [TRIGGER_CHAIN_TAG]: "b1:v2",
    [TRIGGER_DEPTH_TAG]: "10",
  };
  const chain = { id: "b7:v1", depth: 3 };
  assertEquals(trustedRunChain("user:alice", tags, { chain }), chain);
  assertEquals(
    trustedRunChain("service:lifecycle-trigger", tags, { chain }),
    chain,
  );
  assertEquals(
    trustedRunChain("service:lifecycle-trigger", tags, {}),
    undefined,
  );
  assertEquals(trustedRunChain("user:alice", tags, {}), undefined);
});

Deno.test("wokenChainTags: a woken step is tagged with its chain, untagged once cleared, and an unwoken one keeps its tags", () => {
  const tags = {
    team: "ops",
    [TRIGGER_CHAIN_TAG]: "forged",
    [TRIGGER_DEPTH_TAG]: "1",
  };
  assertEquals(wokenChainTags(tags, undefined), tags);
  assertEquals(wokenChainTags(undefined, undefined), undefined);
  assertEquals(wokenChainTags(tags, { chain: { id: "b7:v1", depth: 3 } }), {
    team: "ops",
    [TRIGGER_CHAIN_TAG]: "b7:v1",
    [TRIGGER_DEPTH_TAG]: "3",
  });
  assertEquals(wokenChainTags(tags, {}), { team: "ops" });
  assertEquals(wokenChainTags(undefined, {}), {});
});
