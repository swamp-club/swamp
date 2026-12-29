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

import { assertEquals, assertThrows } from "@std/assert";
import type { CustomDatastoreConfig } from "../../../domain/datastore/datastore_config.ts";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import {
  locatorsOverlap,
  migrationLocatorOf,
  migrationTargetConfig,
} from "./migration_locator.ts";

const s3 = (bucket: string, prefix: string, endpoint?: string) =>
  ({
    replicaTarget: () => ({
      type: "s3",
      bucket,
      prefix,
      ...(endpoint !== undefined ? { endpoint } : {}),
    }),
    replicaPaths: () => ({}),
  }) as unknown as DatastoreProvider;

const bridged = (members: Partial<DatastoreProvider>) =>
  members as unknown as DatastoreProvider;

const mongoSource = {
  type: "@keeb/mongodb-datastore",
  config: {
    uri: "mongodb://h",
    username: "swamp",
    tenantId: "t",
    namespace: "a",
  },
  datastorePath: "/ds",
} as unknown as CustomDatastoreConfig;

Deno.test("migrationLocatorOf: a bucket's place comes from its replica target, shown as v2 readers name it, with the endpoint as one segment", () => {
  assertEquals(
    migrationLocatorOf(s3("b", "team/v2", "http://minio:9000"), "t"),
    {
      id: "s3:http%3A%2F%2Fminio%3A9000/b/team/v2",
      display: "s3://b/team/v2",
    },
  );
  assertEquals(migrationLocatorOf(s3("b", ""), "t")?.display, "s3://b");
});

Deno.test("migrationLocatorOf: an extension's own place is used, a malformed one refused, and none is undefined", () => {
  const place = { id: "mongodb:h/db/t/a", display: "mongodb://h/db/t/a" };
  assertEquals(
    migrationLocatorOf(bridged({ migrationLocator: () => place }), "t"),
    place,
  );
  for (
    const bad of [
      { id: "a//b", display: "x://y" },
      { id: "a", display: "" },
    ]
  ) {
    assertThrows(
      () => migrationLocatorOf(bridged({ migrationLocator: () => bad }), "t"),
      Error,
      "no usable place",
    );
  }
  assertEquals(migrationLocatorOf(bridged({}), "t"), undefined);
});

Deno.test("locatorsOverlap: the same place or one nested in the other overlaps; siblings and a shared name prefix do not", () => {
  const at = (id: string) => ({ id, display: id });
  assertEquals(locatorsOverlap(at("s3:/b/v2"), at("s3:/b/v2")), true);
  assertEquals(locatorsOverlap(at("s3:/b"), at("s3:/b/v3")), true);
  assertEquals(locatorsOverlap(at("s3:/b/v3/x"), at("s3:/b/v3")), true);
  assertEquals(locatorsOverlap(at("s3:/b/v2"), at("s3:/b/v3")), false);
  assertEquals(locatorsOverlap(at("s3:/b/v2"), at("s3:/b/v20")), false);
  assertEquals(locatorsOverlap(at("m:h/db/t/a"), at("m:h/db/t/b")), false);
});

Deno.test("migrationTargetConfig: a bucket keeps v2's type and config with the prefix replaced; a v2 with no prefix needs a new bucket, an empty prefix needs one too, and another key is refused (swamp-club#5512)", () => {
  const source = {
    type: "@swamp/s3-datastore",
    config: { bucket: "b", prefix: "v2", region: "eu-west-1" },
    datastorePath: "/ds",
  } as unknown as CustomDatastoreConfig;
  const provider = s3("b", "v2");
  assertEquals(migrationTargetConfig(source, { prefix: "v3" }, provider), {
    ...source,
    config: { bucket: "b", prefix: "v3", region: "eu-west-1" },
    format: 3,
  });
  assertEquals(
    migrationTargetConfig(source, { bucket: "other", prefix: "" }, provider)
      .config,
    { bucket: "other", prefix: "", region: "eu-west-1" },
  );
  assertThrows(
    () => migrationTargetConfig(source, { prefix: "/" }, provider),
    Error,
    "only with a new bucket: --to bucket=<name>",
  );
  assertThrows(
    () => migrationTargetConfig(source, { namespace: "b" }, provider),
    Error,
    "bucket and prefix only",
  );
  const bare = { ...source, config: { bucket: "b" } } as CustomDatastoreConfig;
  assertThrows(
    () => migrationTargetConfig(bare, { prefix: "v3" }, provider),
    Error,
    "--to-bucket",
  );
  assertEquals(
    migrationTargetConfig(bare, { bucket: "new", prefix: "v3" }, provider)
      .config,
    { bucket: "new", prefix: "v3" },
  );
});

Deno.test("migrationTargetConfig: an extension moves its own config, and may change only the keys --to named, never to the same place", () => {
  const moving = (result: Record<string, unknown>) =>
    bridged({ migrationTargetConfig: () => result });
  assertEquals(
    migrationTargetConfig(
      mongoSource,
      { namespace: "b" },
      moving({ ...mongoSource.config, namespace: "b" }),
    ),
    {
      ...mongoSource,
      config: { ...mongoSource.config, namespace: "b" },
      format: 3,
    },
  );
  assertThrows(
    () =>
      migrationTargetConfig(
        mongoSource,
        { namespace: "b" },
        moving({ ...mongoSource.config, namespace: "b", username: "root" }),
      ),
    Error,
    "changed username, which --to did not name",
  );
  assertThrows(
    () =>
      migrationTargetConfig(
        mongoSource,
        { namespace: "a" },
        moving({ ...mongoSource.config }),
      ),
    Error,
    "names the datastore being migrated",
  );
  assertThrows(
    () =>
      migrationTargetConfig(
        mongoSource,
        { shard: "x" },
        bridged({
          migrationTargetConfig: () => {
            throw new Error("accepts namespace, tenantId, database");
          },
        }),
      ),
    Error,
    "accepts namespace, tenantId, database",
  );
  assertThrows(
    () => migrationTargetConfig(mongoSource, { namespace: "b" }, bridged({})),
    Error,
    "declares no migrationTargetConfig()",
  );
});

Deno.test("migrationTargetConfig: swamp's own namespace stays with v2, for a bucket and for an extension, while the extension's own config keys move with --to", () => {
  const namespaced = (config: CustomDatastoreConfig) =>
    ({ ...config, namespace: "team" }) as CustomDatastoreConfig;
  const bucket = {
    type: "@swamp/s3-datastore",
    config: { bucket: "b", prefix: "v2" },
    datastorePath: "/ds",
  } as unknown as CustomDatastoreConfig;
  const toBucket = migrationTargetConfig(
    namespaced(bucket),
    { prefix: "v3" },
    s3("b", "v2"),
  );
  assertEquals((toBucket as { namespace?: string }).namespace, undefined);
  const toMongo = migrationTargetConfig(
    namespaced(mongoSource),
    { namespace: "b" },
    bridged({
      migrationTargetConfig: () => ({ ...mongoSource.config, namespace: "b" }),
    }),
  );
  assertEquals((toMongo as { namespace?: string }).namespace, undefined);
  assertEquals((toMongo.config as { namespace?: string }).namespace, "b");
});

Deno.test("migrationLocatorOf: a display v2 readers could not show, with spaces or a web scheme, is refused before anything moves", () => {
  for (
    const display of ["mongodb://h/db tenant a", "https://h/db", "plain words"]
  ) {
    assertThrows(
      () =>
        migrationLocatorOf(
          bridged({ migrationLocator: () => ({ id: "m:h/db", display }) }),
          "t",
        ),
      Error,
      "not a location v2 readers can show",
    );
  }
});

Deno.test("migrationLocatorOf: a place with a userinfo part or a query, where a connection string keeps credentials, is refused", () => {
  for (
    const place of [
      { id: "m:h/db", display: "mongodb://swamp:pw@h/db" },
      { id: "m:h/db", display: "mongodb://h/db?authSource=admin" },
      { id: "m:user:pw@h/db", display: "mongodb://h/db" },
    ]
  ) {
    assertThrows(
      () => migrationLocatorOf(bridged({ migrationLocator: () => place }), "t"),
      Error,
      "can carry credentials",
    );
  }
});

Deno.test("migrationTargetConfig: an extension may normalise a --to value, but one that leaves a --to key unapplied is refused, and a key named like an Object member is still a stray", () => {
  const moving = (result: Record<string, unknown>) =>
    bridged({ migrationTargetConfig: () => result });
  assertEquals(
    migrationTargetConfig(
      mongoSource,
      { namespace: "Team-B" },
      moving({ ...mongoSource.config, namespace: "team-b" }),
    ).config.namespace,
    "team-b",
  );
  assertThrows(
    () =>
      migrationTargetConfig(
        mongoSource,
        { namespace: "b", tenantId: "t2" },
        moving({ ...mongoSource.config, namespace: "b" }),
      ),
    Error,
    "did not apply --to tenantId",
  );
  assertThrows(
    () =>
      migrationTargetConfig(
        mongoSource,
        { namespace: "b" },
        moving({ ...mongoSource.config, namespace: "b", constructor: "x" }),
      ),
    Error,
    "changed constructor, which --to did not name",
  );
});

Deno.test("migrationLocatorOf: a bucket endpoint carrying a userinfo part or a query is refused, so no credential reaches the run or the process keys", () => {
  for (
    const endpoint of [
      "http://key:secret@minio:9000",
      "http://minio:9000/?token=abc",
    ]
  ) {
    const refused = assertThrows(
      () => migrationLocatorOf(s3("b", "p", endpoint), "t"),
      Error,
    );
    assertEquals(refused.message.includes("abc"), false);
    assertEquals(refused.message.includes("secret"), false);
    assertEquals(/endpoint/.test(refused.message), true, refused.message);
  }
});
