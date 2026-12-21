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
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import { FileSystemControlPlaneStore } from "../infrastructure/persistence/fs_control_plane_store.ts";
import {
  claimWebhookDelivery,
  findWebhookDelivery,
  reapWebhookDeliveryClaims,
  releaseWebhookDelivery,
  WEBHOOK_DELIVERY_CLAIM_TTL_MS,
  WEBHOOK_DELIVERY_CLAIMS_PREFIX,
  webhookDeliveryClaimKey,
} from "./webhook_delivery_claims.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

function memoryStore(atomic = true): ControlPlaneStore & {
  records: Map<string, Uint8Array>;
} {
  const records = new Map<string, Uint8Array>();
  const store = {
    records,
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
    ...(atomic
      ? {
        putIfAbsent: (key: string, data: Uint8Array) => {
          if (records.has(key)) return Promise.resolve(false);
          records.set(key, data);
          return Promise.resolve(true);
        },
      }
      : {}),
  };
  return store as ControlPlaneStore & { records: Map<string, Uint8Array> };
}

async function withFsStore(
  fn: (store: FileSystemControlPlaneStore) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_delivery_claims_" });
  try {
    await fn(new FileSystemControlPlaneStore(dir));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("webhookDeliveryClaimKey: the same route and body share a key, and either one differing changes it", async () => {
  const key = await webhookDeliveryClaimKey("/hooks/gh", bytes("{}"));
  assertEquals(key.startsWith(WEBHOOK_DELIVERY_CLAIMS_PREFIX), true);
  assertEquals(await webhookDeliveryClaimKey("/hooks/gh", bytes("{}")), key);
  assertNotEquals(
    await webhookDeliveryClaimKey("/hooks/other", bytes("{}")),
    key,
  );
  assertNotEquals(
    await webhookDeliveryClaimKey("/hooks/gh", bytes("{ }")),
    key,
  );
});

Deno.test("claimWebhookDelivery: the first delivery is claimed and a repeat is a duplicate naming the first run", async () => {
  await withFsStore(async (store) => {
    const first = await claimWebhookDelivery(
      store,
      "/hooks/gh",
      bytes('{"a":1}'),
      "run-1",
    );
    assertEquals(first.kind, "claimed");
    assertEquals(
      await claimWebhookDelivery(store, "/hooks/gh", bytes('{"a":1}'), "run-2"),
      { kind: "duplicate", runId: "run-1" },
    );
  });
});

Deno.test("claimWebhookDelivery: two identical deliveries at once claim one", async () => {
  await withFsStore(async (store) => {
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        claimWebhookDelivery(store, "/hooks/gh", bytes("same"), `run-${n}`)
      ),
    );
    assertEquals(results.filter((r) => r.kind === "claimed").length, 1);
  });
});

Deno.test("claimWebhookDelivery: a store without putIfAbsent still refuses a repeat", async () => {
  const store = memoryStore(false);
  assertEquals(
    (await claimWebhookDelivery(store, "/hooks/gh", bytes("x"), "run-1")).kind,
    "claimed",
  );
  assertEquals(
    await claimWebhookDelivery(store, "/hooks/gh", bytes("x"), "run-2"),
    { kind: "duplicate", runId: "run-1" },
  );
});

Deno.test("releaseWebhookDelivery: a released claim lets the same delivery be claimed again", async () => {
  const store = memoryStore();
  const first = await claimWebhookDelivery(
    store,
    "/hooks/gh",
    bytes("x"),
    "run-1",
  );
  if (first.kind !== "claimed") throw new Error("expected a claim");
  await releaseWebhookDelivery(store, first.key);
  assertEquals(
    (await claimWebhookDelivery(store, "/hooks/gh", bytes("x"), "run-2")).kind,
    "claimed",
  );
});

Deno.test("reapWebhookDeliveryClaims: removes claims past the window and unreadable ones, and keeps the rest", async () => {
  const store = memoryStore();
  const now = new Date("2026-12-20T12:00:00.000Z");
  const old = new Date(now.getTime() - WEBHOOK_DELIVERY_CLAIM_TTL_MS - 1);
  const recent = new Date(now.getTime() - WEBHOOK_DELIVERY_CLAIM_TTL_MS + 1);
  await claimWebhookDelivery(store, "/hooks/gh", bytes("old"), "r1", old);
  await claimWebhookDelivery(store, "/hooks/gh", bytes("new"), "r2", recent);
  store.records.set(`${WEBHOOK_DELIVERY_CLAIMS_PREFIX}x/y`, bytes("not json"));
  store.records.set("pending-runs/keep", bytes("{}"));
  assertEquals(await reapWebhookDeliveryClaims(store, now), 2);
  assertEquals(
    [...store.records.keys()].sort(),
    [
      await webhookDeliveryClaimKey("/hooks/gh", bytes("new")),
      "pending-runs/keep",
    ].sort(),
  );
  assertEquals(
    (await claimWebhookDelivery(store, "/hooks/gh", bytes("old"), "r3", now))
      .kind,
    "claimed",
  );
});

Deno.test("reapWebhookDeliveryClaims: a delete that fails skips that claim and reaps the rest", async () => {
  const store = memoryStore();
  const now = new Date("2026-12-20T12:00:00.000Z");
  const old = new Date(now.getTime() - WEBHOOK_DELIVERY_CLAIM_TTL_MS - 1);
  await claimWebhookDelivery(store, "/hooks/gh", bytes("a"), "r1", old);
  await claimWebhookDelivery(store, "/hooks/gh", bytes("b"), "r2", old);
  const stuck = await webhookDeliveryClaimKey("/hooks/gh", bytes("a"));
  const realDelete = store.delete;
  store.delete = (key) =>
    key === stuck
      ? Promise.reject(new Error("unreachable"))
      : realDelete.call(store, key);
  assertEquals(await reapWebhookDeliveryClaims(store, now), 1);
  assertEquals([...store.records.keys()], [stuck]);
});

Deno.test("claimWebhookDelivery: a claim past the window gives way even before it is reaped", async () => {
  for (const atomic of [true, false]) {
    const store = memoryStore(atomic);
    const now = new Date("2026-12-20T12:00:00.000Z");
    const old = new Date(now.getTime() - WEBHOOK_DELIVERY_CLAIM_TTL_MS - 1);
    await claimWebhookDelivery(store, "/hooks/gh", bytes("x"), "r1", old);
    assertEquals(
      await findWebhookDelivery(store, "/hooks/gh", bytes("x"), now),
      undefined,
    );
    assertEquals(
      (await claimWebhookDelivery(store, "/hooks/gh", bytes("x"), "r2", now))
        .kind,
      "claimed",
    );
    assertEquals(
      await findWebhookDelivery(store, "/hooks/gh", bytes("x"), now),
      { runId: "r2" },
    );
  }
});
