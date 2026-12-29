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

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { InMemorySignalWaitStore } from "./signal_wait_store_test_helpers.ts";
import {
  holdEarlySignal,
  listHeldPendingSignals,
  MAX_UNCLAIMED_PENDING_SCOPES,
} from "./early_signal.ts";
import {
  decodePendingRecord,
  encodePendingRecord,
  PENDING_SIGNAL_LAPSE_GRACE_MS,
  pendingAddressFromKey,
  pendingAddressOf,
  type PendingLapse,
  pendingRecordKey,
  type PendingSignal,
} from "./pending_signal.ts";
import { sweepPendingSignals } from "./signal_wait_cleanup.ts";
import { cancelledOutcome } from "./signal_wait_records.ts";
import {
  claimWaitKey,
  decodeWaitKeyRecord,
  encodeWaitKeyRecord,
  findKeyHolder,
  releaseKeyClaims,
  waitKeyAddressFromKey,
  waitKeyAddressOf,
  type WaitKeyClaim,
  waitKeyRecordKey,
  waitRefOfClaim,
} from "./wait_key_claim.ts";
import {
  isWaitScope,
  scopedWaitKey,
  scopeOfInputs,
  WAIT_SCOPE_MAX_LENGTH,
  waitScopeHash,
} from "./wait_scope.ts";

const WORKFLOW = "wf-change";
const KEY = "approved";
const NOW = new Date("2026-01-01T00:00:00.000Z");
const LATER = new Date("2026-01-01T01:00:00.000Z");

async function claim(
  store: InMemorySignalWaitStore,
  scope: string | undefined,
  now = NOW,
) {
  return await claimWaitKey(store, {
    workflowId: WORKFLOW,
    key: KEY,
    ...(scope !== undefined ? { scope } : {}),
    waitId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    jobName: "main",
    stepName: "review",
    deadline: LATER.toISOString(),
    acceptEarly: 600,
  }, now);
}

async function acquire(
  store: InMemorySignalWaitStore,
  scope: string | undefined,
): Promise<WaitKeyClaim> {
  const result = await claim(store, scope);
  assert(result.kind === "acquired", `got ${result.kind}`);
  return result.claim;
}

async function hold(
  store: InMemorySignalWaitStore,
  scope: string | undefined,
  now = NOW,
) {
  return await holdEarlySignal(store, {
    workflowId: WORKFLOW,
    key: KEY,
    ...(scope !== undefined ? { scope } : {}),
    payload: { verdict: "ship" },
    submittedBy: "bot",
    acceptEarly: 600,
  }, now);
}

function pendingFor(scope: string): PendingSignal {
  return {
    kind: "pending",
    workflowId: WORKFLOW,
    key: KEY,
    scope,
    slot: 1,
    number: 1,
    receiptId: crypto.randomUUID(),
    receivedAt: NOW.toISOString(),
    submittedBy: "bot",
    payload: { verdict: "ship" },
    acceptEarly: 600,
  };
}

function lapseFor(scope: string | undefined, number: number): PendingLapse {
  return {
    kind: "lapse",
    workflowId: WORKFLOW,
    key: KEY,
    ...(scope !== undefined ? { scope } : {}),
    slot: 1,
    number,
    recordedAt: NOW.toISOString(),
  };
}

const PAST_LAPSE_GRACE = new Date(
  NOW.getTime() + PENDING_SIGNAL_LAPSE_GRACE_MS + 1,
);

Deno.test("isWaitScope: takes printable text within the bound, spaces and any script included", () => {
  for (
    const scope of [
      "CHG-1042",
      " padded ",
      "a=b, c",
      "--flag",
      "変更-7",
      "🚀",
      "x".repeat(WAIT_SCOPE_MAX_LENGTH),
    ]
  ) assertEquals(isWaitScope(scope), true, JSON.stringify(scope));
});

Deno.test("isWaitScope: refuses empty, oversized, invisible and malformed text", () => {
  for (
    const scope of [
      "",
      "x".repeat(WAIT_SCOPE_MAX_LENGTH + 1),
      "a\nb",
      "a\u0000",
      "a\u001b[0m",
      "a\u200bb",
      "a\u202eb",
      "a\u2028b",
      "a\u2029b",
      "\ud800",
      "a\udc00b",
    ]
  ) assertEquals(isWaitScope(scope), false, JSON.stringify(scope));
});

Deno.test("scopeOfInputs: gives the input's exact string", () => {
  assertEquals(scopeOfInputs({ change: " CHG-1 " }, "change"), {
    ok: true,
    scope: " CHG-1 ",
  });
});

Deno.test("scopeOfInputs: a refusal says why and never echoes the value", () => {
  const cases: [Record<string, unknown> | undefined, string][] = [
    [undefined, "no value"],
    [{}, "no value"],
    [{ change: null }, "no value"],
    [{ change: 4242 }, "not a string"],
    [{ change: "" }, "must be 1 to"],
    [{ change: "secret\nvalue" }, "must be 1 to"],
  ];
  for (const [inputs, reason] of cases) {
    const read = scopeOfInputs(inputs, "change");
    assert(!read.ok);
    assert(read.reason.includes(reason), read.reason);
    assert(!read.reason.includes("secret") && !read.reason.includes("4242"));
  }
  const inherited = scopeOfInputs({}, "toString");
  assert(!inherited.ok && inherited.reason.includes("no value"));
});

Deno.test("scoped store paths: a scope adds one hashed segment, and no other text parses as one", () => {
  const at = scopedWaitKey({ workflowId: WORKFLOW, key: KEY, scope: "CHG/1" });
  const hash = waitScopeHash("CHG/1");
  assertEquals(
    waitKeyRecordKey({ ...at, generation: 2 }),
    `wait-keys/${WORKFLOW}/${KEY}/s-${hash}/2`,
  );
  assertEquals(
    pendingRecordKey({ ...at, slot: 3, number: 4 }),
    `wait-pending/${WORKFLOW}/${KEY}/s-${hash}/3/4`,
  );
  for (
    const segment of [hash, `s-${hash}0`, `s-${hash.toUpperCase()}`, "s-", "x"]
  ) {
    assertEquals(
      waitKeyAddressFromKey(`wait-keys/${WORKFLOW}/${KEY}/${segment}/1`),
      undefined,
      segment,
    );
    assertEquals(
      pendingAddressFromKey(`wait-pending/${WORKFLOW}/${KEY}/${segment}/1/1`),
      undefined,
      segment,
    );
  }
});

Deno.test("scoped records: one read at another scope's path, or at the unscoped path, is unreadable", async () => {
  const store = new InMemorySignalWaitStore();
  const held = await acquire(store, "a");
  const bytes = encodeWaitKeyRecord(held);
  const own = waitKeyAddressOf(held);
  assertEquals(decodeWaitKeyRecord(bytes, own), {
    kind: "found",
    record: held,
  });
  const pending = pendingFor("a");
  const pendingBytes = encodePendingRecord(pending);
  assertEquals(decodePendingRecord(pendingBytes, pendingAddressOf(pending)), {
    kind: "found",
    record: pending,
  });
  for (const scopeHash of [waitScopeHash("b"), undefined]) {
    assertEquals(
      decodeWaitKeyRecord(bytes, { ...own, scopeHash }).kind,
      "unreadable",
    );
    assertEquals(
      decodePendingRecord(pendingBytes, {
        ...pendingAddressOf(pending),
        scopeHash,
      }).kind,
      "unreadable",
    );
  }
});

Deno.test("claimWaitKey: each scope of a key is held on its own, beside the unscoped key", async () => {
  const store = new InMemorySignalWaitStore();
  const held = new Map<string | undefined, WaitKeyClaim>();
  for (const scope of [undefined, "a", "A", "a "]) {
    const won = await acquire(store, scope);
    assertEquals(won.generation, 1);
    assertEquals(won.scope, scope);
    held.set(scope, won);
  }
  for (const [scope, won] of held) {
    const again = await claim(store, scope);
    assert(again.kind === "held");
    assertEquals(again.claim.waitId, won.waitId);
    assertEquals(
      await findKeyHolder(
        store,
        scopedWaitKey({ workflowId: WORKFLOW, key: KEY, scope }),
      ),
      { kind: "held", claim: won },
    );
  }
});

Deno.test("releaseKeyClaims: collecting one scope's run leaves every other scope held, and keeps the released scope in its record", async () => {
  const store = new InMemorySignalWaitStore();
  const a = await acquire(store, "a");
  const b = await acquire(store, "b");
  const bare = await acquire(store, undefined);
  await store.settle(cancelledOutcome(waitRefOfClaim(a), NOW));
  const { removed } = await releaseKeyClaims(
    store,
    (claim) => claim.waitId === a.waitId,
    NOW,
  );
  assertEquals(removed, 1);
  for (const still of [b, bare]) {
    const at = waitKeyAddressOf(still);
    assertEquals((await findKeyHolder(store, at)).kind, "held");
  }
  const released = await store.highestKeyRecord(waitKeyAddressOf(a));
  assert(released.kind === "found" && released.record.kind === "release");
  assertEquals(released.record.scope, "a");
  assertEquals((await acquire(store, "a")).generation, 3);
});

Deno.test("holdEarlySignal: a signal is held for its own scope, and only that scope's wait finds it", async () => {
  const store = new InMemorySignalWaitStore();
  assertEquals((await hold(store, "a")).kind, "pending");
  assertEquals((await hold(store, "a")).kind, "already_pending");
  assertEquals((await hold(store, "b")).kind, "pending");
  assertEquals(
    (await listHeldPendingSignals(store, NOW)).map((h) => h.scope).sort(),
    ["a", "b"],
  );
  await acquire(store, "a");
  const held = await hold(store, "a");
  assert(held.kind === "held", held.kind);
  assertEquals(held.claim.scope, "a");
  assertEquals((await hold(store, "b")).kind, "already_pending");
});

async function fillToCap(store: InMemorySignalWaitStore): Promise<void> {
  for (let n = 0; n < MAX_UNCLAIMED_PENDING_SCOPES; n++) {
    await store.createPendingRecord(pendingFor(`made-up-${n}`));
  }
}

Deno.test("holdEarlySignal: past the limit a new scoped signal is refused and nothing is stored, alike for a scope with a past run and one without", async () => {
  const store = new InMemorySignalWaitStore();
  const ran = await acquire(store, "ran-before");
  await store.settle(cancelledOutcome(waitRefOfClaim(ran), NOW));
  const open = await acquire(store, "open");
  await fillToCap(store);
  const before = store.pendingRecords.size;
  assertEquals(await hold(store, "ran-before"), { kind: "too_many_pending" });
  assertEquals(await hold(store, "never-ran"), { kind: "too_many_pending" });
  assertEquals(store.pendingRecords.size, before);
  // an open wait, a scope already held and the unscoped key are not refused
  const reached = await hold(store, "open");
  assert(reached.kind === "held");
  assertEquals(reached.claim.waitId, open.waitId);
  assertEquals((await hold(store, "made-up-0")).kind, "already_pending");
  assertEquals((await hold(store, undefined)).kind, "pending");
});

Deno.test("holdEarlySignal: a scope a wait has claimed does not count towards the limit", async () => {
  const store = new InMemorySignalWaitStore();
  await fillToCap(store);
  assertEquals((await hold(store, "one-more")).kind, "too_many_pending");
  await acquire(store, "made-up-0");
  assertEquals((await hold(store, "one-more")).kind, "pending");
});

Deno.test("sweepPendingSignals: a day-old lapse is removed only for a scope no wait has claimed", async () => {
  const store = new InMemorySignalWaitStore();
  const claimed = await acquire(store, "claimed");
  await store.settle(cancelledOutcome(waitRefOfClaim(claimed), NOW));
  await store.createPendingRecord(lapseFor("free", 2));
  await store.createPendingRecord(lapseFor("claimed", 2));
  await store.createPendingRecord(lapseFor(undefined, 2));
  await sweepPendingSignals(store, NOW);
  assertEquals((await store.listPendingAddresses()).length, 3);
  await sweepPendingSignals(store, PAST_LAPSE_GRACE);
  assertEquals(
    new Set((await store.listPendingAddresses()).map((at) => at.scopeHash)),
    new Set([waitScopeHash("claimed"), undefined]),
  );
});

Deno.test("sweepPendingSignals: a signal stored above a lapse while the sweep removes it survives", async () => {
  class Racing extends InMemorySignalWaitStore {
    armed = false;
    override async removePendingRecord(
      at: Parameters<InMemorySignalWaitStore["removePendingRecord"]>[0],
    ): Promise<void> {
      if (this.armed) {
        this.armed = false;
        assertEquals((await hold(this, "a", PAST_LAPSE_GRACE)).kind, "pending");
      }
      await super.removePendingRecord(at);
    }
  }
  const store = new Racing();
  await store.createPendingRecord(lapseFor("a", 2));
  store.armed = true;
  await sweepPendingSignals(store, PAST_LAPSE_GRACE);
  const held = await listHeldPendingSignals(store, PAST_LAPSE_GRACE);
  assertEquals(held.map((h) => h.scope), ["a"]);
});

Deno.test("waitScopeHash: text that only looks the same is another scope", () => {
  assertNotEquals(waitScopeHash("\u00e9"), waitScopeHash("e\u0301"));
  assertNotEquals(waitScopeHash("CHG-1"), waitScopeHash("chg-1"));
});
