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

import {
  assertEquals,
  assertInstanceOf,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  assertV3Hosting,
  bridgesV3Replica,
  missingV3Capabilities,
  V3_BUCKET_MIN_EXTENSION_VERSION,
  V3_EXTENSION_TOO_OLD_CODE,
  V3_HOSTING_MEMBERS,
  V3_HOSTING_UNSUPPORTED_CODE,
  V3_REPLICA_PAIR_PROBLEM,
  V3BucketExtensionTooOldError,
  type V3HostingCapabilities,
  V3HostingUnsupportedError,
} from "./v3_hosting.ts";
import { UserError } from "../errors.ts";

const CAPABLE: V3HostingCapabilities = {
  datastoreWideLease: true,
  datastoreControlPlaneStore: () => ({ get: () => Promise.resolve(null) }),
  storage: () => {
    throw new Error("not called");
  },
  replicaTarget: () => ({ type: "gcs", bucket: "b", prefix: "" }),
  replicaPaths: () => {
    throw new Error("not called");
  },
};

Deno.test("missingV3Capabilities: a provider with all five lacks nothing", () => {
  assertEquals(missingV3Capabilities(CAPABLE), []);
});

Deno.test("missingV3Capabilities: names each missing capability, in a fixed order", () => {
  assertEquals(missingV3Capabilities({}), [
    "datastoreWideLease",
    "datastoreControlPlaneStore()",
    "storage()",
  ]);
});

Deno.test("missingV3Capabilities: the replica members come as a pair, or not at all, when core bridges the replica through storage()", () => {
  const { replicaPaths: _p, replicaTarget: _t, ...bridged } = CAPABLE;
  assertEquals(missingV3Capabilities(bridged), []);
  assertEquals(bridgesV3Replica(bridged), true);
  assertEquals(bridgesV3Replica(CAPABLE), false);
  const { replicaPaths: _, ...withoutPaths } = CAPABLE;
  assertEquals(missingV3Capabilities(withoutPaths), [V3_REPLICA_PAIR_PROBLEM]);
  const { replicaTarget: __, ...withoutTarget } = CAPABLE;
  assertEquals(missingV3Capabilities(withoutTarget), [
    V3_REPLICA_PAIR_PROBLEM,
  ]);
  assertStringIncludes(
    V3_REPLICA_PAIR_PROBLEM,
    "declare both replicaTarget() and replicaPaths(), or neither",
  );
});

Deno.test("missingV3Capabilities: only the literal true declares datastoreWideLease", () => {
  for (const value of [false, undefined, "true" as unknown as boolean]) {
    assertEquals(
      missingV3Capabilities({ ...CAPABLE, datastoreWideLease: value }),
      ["datastoreWideLease"],
    );
  }
});

Deno.test("assertV3Hosting: refuses with the missing capabilities and the minimum extension version", () => {
  const { storage: _, ...withoutStorage } = CAPABLE;
  const error = assertThrows(
    () => assertV3Hosting(withoutStorage, "@swamp/s3-datastore"),
    V3HostingUnsupportedError,
  );
  assertInstanceOf(error, UserError);
  assertEquals(error.code, V3_HOSTING_UNSUPPORTED_CODE);
  assertEquals(error.missing, ["storage()"]);
  assertStringIncludes(error.message, "@swamp/s3-datastore");
  assertStringIncludes(error.message, "storage()");
  assertStringIncludes(error.message, V3_BUCKET_MIN_EXTENSION_VERSION);
  assertStringIncludes(error.message, "swamp extension update");
});

Deno.test("assertV3Hosting: a capable provider passes", () => {
  assertV3Hosting(CAPABLE, "@swamp/gcs-datastore");
});

Deno.test("V3BucketExtensionTooOldError: names the version, its source, the minimum and the update", () => {
  const err = new V3BucketExtensionTooOldError(
    "@swamp/s3-datastore",
    "2026.10.16.2",
    "the repo's lockfile pins its extension at",
  );
  assertInstanceOf(err, UserError);
  assertEquals(err.code, V3_EXTENSION_TOO_OLD_CODE);
  assertEquals(err.version, "2026.10.16.2");
  assertStringIncludes(
    err.message,
    "the repo's lockfile pins its extension at 2026.10.16.2",
  );
  assertStringIncludes(err.message, V3_BUCKET_MIN_EXTENSION_VERSION);
  assertStringIncludes(
    err.message,
    "swamp extension update @swamp/s3-datastore",
  );
});

Deno.test("assertV3Hosting: another publisher's datastore is told what v3 needs, never to install @swamp extensions", () => {
  const { replicaPaths: _, ...withoutPaths } = CAPABLE;
  const error = assertThrows(
    () => assertV3Hosting(withoutPaths, "@acme/sftp-datastore"),
    V3HostingUnsupportedError,
  );
  assertEquals(error.code, V3_HOSTING_UNSUPPORTED_CODE);
  assertEquals(error.missing, [V3_REPLICA_PAIR_PROBLEM]);
  assertStringIncludes(error.message, "The @acme/sftp-datastore datastore");
  assertStringIncludes(error.message, V3_HOSTING_MEMBERS.join(", "));
  // setup refuses without it, so the list an author works from names it
  assertStringIncludes(error.message, "listNamespaces()");
  assertStringIncludes(error.message, "assertV3HostingConformance");
  assertEquals(error.message.includes("@swamp/"), false, error.message);
  assertEquals(error.message.includes(V3_BUCKET_MIN_EXTENSION_VERSION), false);
});
