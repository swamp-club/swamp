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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import { serializeTokenKeyMarker } from "../../domain/vaults/token_secrets_key.ts";
import {
  importRootControlPlane,
  importRootTokenSecrets,
  readRootControlPlane,
  ROOT_IMPORT_SENTINEL,
  RootTokenSecretsConflictError,
} from "./root_control_plane_import.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | null | undefined) =>
  data == null ? null : new TextDecoder().decode(data);

const ROOT_KEY = new Uint8Array(32).fill(1);
const OTHER_KEY = new Uint8Array(32).fill(2);

function memoryStore(
  entries: Record<string, Uint8Array> = {},
  options: { atomic?: boolean } = {},
): ControlPlaneStore & { data: Map<string, Uint8Array> } {
  const data = new Map<string, Uint8Array>(Object.entries(entries));
  const store: ControlPlaneStore & { data: Map<string, Uint8Array> } = {
    data,
    get: (key) => Promise.resolve(data.get(key) ?? null),
    put: (key, value) => {
      data.set(key, value);
      return Promise.resolve();
    },
    delete: (key) => {
      data.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve([...data.keys()].filter((key) => key.startsWith(prefix))),
  };
  if (options.atomic !== false) {
    store.putIfAbsent = (key, value) => {
      if (data.has(key)) return Promise.resolve(false);
      data.set(key, value);
      return Promise.resolve(true);
    };
  }
  return store;
}

function rootRecords(): Map<string, Uint8Array> {
  return new Map([
    ["token-secrets/encryption-key", ROOT_KEY],
    ["token-secrets/values/server-token-st", bytes("st")],
    ["token-secrets/values/worker-token-wt", bytes("wt")],
    ["pending-runs/r1", bytes("run")],
  ]);
}

Deno.test("importRootTokenSecrets: carries the root key before its values and writes no sentinel", async () => {
  const namespaced = memoryStore();
  const created = await importRootTokenSecrets(
    rootRecords(),
    namespaced,
    "team-a",
  );
  assertEquals(created, 3);
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
  assertEquals(
    text(namespaced.data.get("token-secrets/values/worker-token-wt")),
    "wt",
  );
  assertEquals(namespaced.data.has("pending-runs/r1"), false);
  assertEquals(namespaced.data.has(ROOT_IMPORT_SENTINEL), false);
});

Deno.test("importRootTokenSecrets: leaves a namespace serve already imported alone", async () => {
  const namespaced = memoryStore({
    [ROOT_IMPORT_SENTINEL]: bytes("done"),
    "token-secrets/encryption-key": OTHER_KEY,
  });
  assertEquals(
    await importRootTokenSecrets(rootRecords(), namespaced, "team-a"),
    0,
  );
  assertEquals(namespaced.data.size, 2);
});

Deno.test("importRootTokenSecrets: keeps values the namespace already holds under the same key", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": ROOT_KEY,
    "token-secrets/values/server-token-st": bytes("rotated"),
  });
  assertEquals(
    await importRootTokenSecrets(rootRecords(), namespaced, "team-a"),
    1,
  );
  assertEquals(
    text(namespaced.data.get("token-secrets/values/server-token-st")),
    "rotated",
  );
});

Deno.test("importRootTokenSecrets: an external-key marker written later for the same key is compatible", async () => {
  const marker = (migratedAt: string) =>
    serializeTokenKeyMarker({
      vault: "keys",
      key: "token",
      fingerprint: "c".repeat(64),
      migratedAt,
    });
  const root = new Map([
    ["token-secrets/encryption-key", marker("2026-01-01T00:00:00.000Z")],
    ["token-secrets/values/server-token-st", bytes("st")],
  ]);
  const namespaced = memoryStore({
    "token-secrets/encryption-key": marker("2026-02-01T00:00:00.000Z"),
  });
  assertEquals(await importRootTokenSecrets(root, namespaced, "team-a"), 1);
});

Deno.test("importRootTokenSecrets: refuses another key in the namespace, copying nothing", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  const error = await assertRejects(
    () => importRootTokenSecrets(rootRecords(), namespaced, "team-a"),
    RootTokenSecretsConflictError,
  );
  assertEquals(namespaced.data.size, 1);
  assertEquals(error.code, "datastore_root_token_secrets_conflict");
  assertStringIncludes(error.message, "2 token secret(s)");
  assertStringIncludes(
    error.message,
    "delete _control/token-secrets/ under namespace team-a",
  );
  assertStringIncludes(
    error.message,
    "another repository uses the datastore root without a namespace",
  );
  assertStringIncludes(
    error.message,
    "delete _control/token-secrets/ at the datastore root",
  );
  assertStringIncludes(
    error.message,
    "Deleting the root's copy breaks any repository or serve that still uses the root",
  );
});

Deno.test("importRootTokenSecrets: another key is no conflict when the root holds no values", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  const root = new Map([["token-secrets/encryption-key", ROOT_KEY]]);
  assertEquals(await importRootTokenSecrets(root, namespaced, "team-a"), 0);
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), OTHER_KEY);
});

Deno.test("importRootTokenSecrets: works on a store without putIfAbsent", async () => {
  const namespaced = memoryStore({}, { atomic: false });
  assertEquals(
    await importRootTokenSecrets(rootRecords(), namespaced, "team-a"),
    3,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
});

Deno.test("importRootControlPlane: imports every record once and writes the sentinel", async () => {
  const namespaced = memoryStore();
  assertEquals(
    await importRootControlPlane(rootRecords(), namespaced, "team-a"),
    4,
  );
  assert(namespaced.data.has(ROOT_IMPORT_SENTINEL));
  assertEquals(text(namespaced.data.get("pending-runs/r1")), "run");
  assertEquals(
    await importRootControlPlane(rootRecords(), namespaced, "team-a"),
    0,
  );
});

Deno.test("importRootControlPlane: after a token command carried the key, imports the rest beside it", async () => {
  const namespaced = memoryStore();
  await importRootTokenSecrets(rootRecords(), namespaced, "team-a");
  assertEquals(
    await importRootControlPlane(rootRecords(), namespaced, "team-a"),
    1,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
});

Deno.test("importRootControlPlane: a conflicting key refuses before the sentinel, so a repaired namespace imports later", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  await assertRejects(
    () => importRootControlPlane(rootRecords(), namespaced, "team-a"),
    RootTokenSecretsConflictError,
  );
  assertEquals(namespaced.data.has(ROOT_IMPORT_SENTINEL), false);
  assertEquals(namespaced.data.has("pending-runs/r1"), false);

  namespaced.data.delete("token-secrets/encryption-key");
  assertEquals(
    await importRootControlPlane(rootRecords(), namespaced, "team-a"),
    4,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
});

Deno.test("importRootControlPlane: root values with no key beside them are copied as before", async () => {
  const namespaced = memoryStore();
  const root = new Map([["token-secrets/values/server-token-st", bytes("st")]]);
  assertEquals(await importRootControlPlane(root, namespaced, "team-a"), 1);
  assertEquals(
    text(namespaced.data.get("token-secrets/values/server-token-st")),
    "st",
  );
});

Deno.test("readRootControlPlane: reports a failing prefix and keeps reading the others", async () => {
  const store = memoryStore({
    "token-secrets/encryption-key": ROOT_KEY,
    "claims/c1": bytes("claim"),
  });
  const list = store.list;
  store.list = (prefix) =>
    prefix === "heartbeats/"
      ? Promise.reject(new Error("denied"))
      : list(prefix);
  const read = await readRootControlPlane(store);
  assertEquals(read.records.size, 2);
  assertEquals(read.errors.map((e) => [e.prefix, e.error.message]), [[
    "heartbeats/",
    "denied",
  ]]);
});
