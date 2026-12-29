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
import fc from "fast-check";
import {
  type DatastoreTarget,
  isSameDatastoreTarget,
} from "./datastore_target.ts";

const BASE: DatastoreTarget = {
  type: "@swamp/s3-datastore",
  datastorePath: "s3://bucket/a",
  config: { bucket: "bucket", prefix: "a", tags: ["x", "y"] },
};

Deno.test("isSameDatastoreTarget: ignores key order, undefined members and an empty namespace", () => {
  assertEquals(
    isSameDatastoreTarget(BASE, {
      ...BASE,
      namespace: "",
      config: {
        tags: ["x", "y"],
        endpoint: undefined,
        prefix: "a",
        bucket: "bucket",
      },
    }),
    true,
  );
});

Deno.test("isSameDatastoreTarget: any other difference is another target", () => {
  const others: Partial<DatastoreTarget>[] = [
    { type: "@swamp/gcs-datastore" },
    { datastorePath: "s3://bucket/b" },
    { namespace: "infra" },
    { config: { ...BASE.config, prefix: "b" } },
    { config: { ...BASE.config, endpoint: "http://other" } },
    { config: { ...BASE.config, tags: ["y", "x"] } },
  ];
  for (const other of others) {
    assertEquals(
      isSameDatastoreTarget(BASE, { ...BASE, ...other }),
      false,
      JSON.stringify(other),
    );
  }
});

const config = fc.dictionary(fc.string(), fc.jsonValue());
const target = (value: Record<string, unknown>): DatastoreTarget => ({
  ...BASE,
  config: value,
});

Deno.test("isSameDatastoreTarget: property: reordered keys never change the answer", () => {
  fc.assert(
    fc.property(config, (value) => {
      const reversed = Object.fromEntries(Object.entries(value).reverse());
      return isSameDatastoreTarget(target(value), target(reversed));
    }),
  );
});

Deno.test("isSameDatastoreTarget: property: symmetric, and agrees with the JSON values", () => {
  fc.assert(
    fc.property(config, config, (a, b) => {
      const same = isSameDatastoreTarget(target(a), target(b));
      assertEquals(isSameDatastoreTarget(target(b), target(a)), same);
      if (JSON.stringify(a) === JSON.stringify(b)) assertEquals(same, true);
    }),
  );
});
