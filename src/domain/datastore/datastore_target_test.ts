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
import fc from "fast-check";
import {
  datastoreLocationKey,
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

const S3 = "@swamp/s3-datastore";
const location = (config: Record<string, unknown>, type = S3) =>
  datastoreLocationKey(type, config);

Deno.test("datastoreLocationKey: tuning settings and an empty prefix do not change a bucket's location", () => {
  const key = location({ bucket: "b", endpoint: "http://one" });
  assertEquals(
    location({
      endpoint: "http://one",
      bucket: "b",
      prefix: "",
      pullConcurrency: 4,
      region: "eu-west-1",
    }),
    key,
  );
});

Deno.test("datastoreLocationKey: another bucket, prefix, endpoint or type is another location", () => {
  const base = { bucket: "b", prefix: "p", endpoint: "http://one" };
  const key = location(base);
  for (
    const other of [
      location({ ...base, bucket: "c" }),
      location({ ...base, prefix: "q" }),
      location({ ...base, endpoint: "http://two" }),
      location(base, "@swamp/gcs-datastore"),
    ]
  ) assertNotEquals(other, key);
  assertNotEquals(
    location({ bucket: "b", apiEndpoint: "http://1" }, "@swamp/gcs-datastore"),
    location({ bucket: "b", apiEndpoint: "http://2" }, "@swamp/gcs-datastore"),
  );
});

Deno.test("datastoreLocationKey: a type it does not know counts every setting", () => {
  const custom = "@acme/store";
  assertNotEquals(
    location({ bucket: "b", account: "one" }, custom),
    location({ bucket: "b", account: "two" }, custom),
  );
});

Deno.test("datastoreLocationKey: property: key order never matters, and equal keys mean equal locations", () => {
  const part = fc.option(fc.string(), { nil: undefined });
  const bucket = fc.record({ bucket: part, prefix: part, endpoint: part });
  fc.assert(
    fc.property(bucket, bucket, fc.integer(), (a, b, tuning) => {
      const reversed = Object.fromEntries(Object.entries(a).reverse());
      assertEquals(
        location({ ...reversed, pushConcurrency: tuning }),
        location(a),
      );
      const same = (["bucket", "prefix", "endpoint"] as const)
        .every((key) => (a[key] || undefined) === (b[key] || undefined));
      assertEquals(location(a) === location(b), same);
    }),
  );
});
