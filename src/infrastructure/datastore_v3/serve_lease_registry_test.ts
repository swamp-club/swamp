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
import { modelPartition } from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  dropUnconfirmedServeLease,
  heldServeLeaseOf,
  holdServeLease,
  leaseLockKeyOfPartition,
  raisedFloor,
  raiseServeLeaseFloor,
  resetServeLeasesForTesting,
  shortestServeLeaseLeftMs,
} from "./serve_lease_registry.ts";

Deno.test("raisedFloor: a landed version raises its name's mark, adds a new name, and never lowers one (swamp-club#4121)", () => {
  assertEquals(
    raisedFloor(
      [{ name: "vpc", highWater: 3, removed: [[1, 1]] }, {
        name: "subnet",
        highWater: 9,
      }],
      [
        { name: "vpc", version: 4 },
        { name: "subnet", version: 2 },
        { name: "igw", version: 1 },
      ],
    ),
    [
      { name: "vpc", highWater: 4, removed: [[1, 1]] },
      { name: "subnet", highWater: 9 },
      { name: "igw", highWater: 1 },
    ],
  );
});

Deno.test("raiseServeLeaseFloor: raises only the lease still held under that id", () => {
  resetServeLeasesForTesting();
  const root = "/checkout/root";
  const partition = modelPartition();
  const lockKey = leaseLockKeyOfPartition(partition)!;
  holdServeLease(root, lockKey, {
    leaseId: "lease-1",
    fence: 2,
    floor: [{ name: "vpc", highWater: 3 }],
  });
  raiseServeLeaseFloor(root, partition, "lease-0", [
    { name: "vpc", version: 9 },
  ]);
  assertEquals(heldServeLeaseOf(root, partition)?.floor, [
    { name: "vpc", highWater: 3 },
  ]);
  raiseServeLeaseFloor(root, partition, "lease-1", [
    { name: "vpc", version: 4 },
  ]);
  assertEquals(heldServeLeaseOf(root, partition)?.floor, [
    { name: "vpc", highWater: 4 },
  ]);
  resetServeLeasesForTesting();
});

Deno.test("dropUnconfirmedServeLease: forgets only that lease while it is unconfirmed (swamp-club#4167)", () => {
  resetServeLeasesForTesting();
  const root = "/checkout/root";
  const partition = modelPartition();
  const lockKey = leaseLockKeyOfPartition(partition)!;
  const lease = { leaseId: "lease-1", fence: 2, floor: [] };
  try {
    holdServeLease(root, lockKey, lease);
    dropUnconfirmedServeLease(root, partition, "lease-1");
    assertEquals(heldServeLeaseOf(root, partition)?.leaseId, "lease-1");

    holdServeLease(root, lockKey, { ...lease, unconfirmed: true });
    dropUnconfirmedServeLease(root, partition, "lease-2");
    assertEquals(heldServeLeaseOf(root, partition)?.leaseId, "lease-1");

    raiseServeLeaseFloor(root, partition, "lease-1", [
      { name: "vpc", version: 1 },
    ]);
    assertEquals(heldServeLeaseOf(root, partition)?.unconfirmed, true);

    dropUnconfirmedServeLease(root, partition, "lease-1");
    assertEquals(heldServeLeaseOf(root, partition), undefined);

    holdServeLease(root, lockKey, { ...lease, unconfirmed: true });
    holdServeLease(root, lockKey, lease);
    dropUnconfirmedServeLease(root, partition, "lease-1");
    assertEquals(heldServeLeaseOf(root, partition)?.unconfirmed, undefined);
    assertEquals(heldServeLeaseOf(root, partition)?.leaseId, "lease-1");
  } finally {
    resetServeLeasesForTesting();
  }
});

Deno.test("shortestServeLeaseLeftMs: the least time left of a root's leases, read afresh, kept over a raised floor, and undefined when none ends", () => {
  resetServeLeasesForTesting();
  const root = "/checkout/root";
  const partition = modelPartition();
  const lockKey = leaseLockKeyOfPartition(partition)!;
  const lease = (leaseId: string) => ({ leaseId, fence: 1, floor: [] });
  try {
    assertEquals(shortestServeLeaseLeftMs(root), undefined);
    holdServeLease(root, "no-deadline", lease("a"));
    holdServeLease(root, "lapsed-timer", {
      ...lease("b"),
      remainingMs: () => undefined,
    });
    assertEquals(shortestServeLeaseLeftMs(root), undefined);
    let left = 4_000;
    holdServeLease(root, lockKey, { ...lease("c"), remainingMs: () => left });
    holdServeLease(root, "longer", {
      ...lease("d"),
      remainingMs: () => 9_000,
    });
    holdServeLease(`${root}-other`, lockKey, {
      ...lease("e"),
      remainingMs: () => 1,
    });
    raiseServeLeaseFloor(root, partition, "c", [{ name: "vpc", version: 1 }]);
    assertEquals(shortestServeLeaseLeftMs(root), 4_000);
    left = 12_000;
    assertEquals(shortestServeLeaseLeftMs(root), 9_000);
  } finally {
    resetServeLeasesForTesting();
  }
});
