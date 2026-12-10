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
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  importAesKey,
} from "../../domain/crypto/aes_gcm.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import { serializeTokenKeyMarker } from "../../domain/vaults/token_secrets_key.ts";
import {
  importRootControlPlane,
  importRootTokenSecrets,
  readRootControlPlane,
  ROOT_IMPORT_SENTINEL,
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

async function seal(key: Uint8Array, plaintext: string): Promise<Uint8Array> {
  const blob = await aesGcmEncrypt(plaintext, await importAesKey(key));
  return bytes(JSON.stringify(blob));
}

async function unseal(
  key: Uint8Array,
  data: Uint8Array | undefined,
): Promise<string> {
  return await aesGcmDecrypt(
    JSON.parse(text(data ?? null) ?? "null"),
    await importAesKey(key),
  );
}

async function sealedRootRecords(): Promise<Map<string, Uint8Array>> {
  return new Map([
    ["token-secrets/encryption-key", ROOT_KEY],
    ["token-secrets/values/server-token-st", await seal(ROOT_KEY, "st")],
    ["token-secrets/values/worker-token-wt", await seal(ROOT_KEY, "wt")],
    ["pending-runs/r1", bytes("run")],
  ]);
}

const reader = (records: Map<string, Uint8Array>) => {
  const read = { calls: 0 };
  const readRoot = () => {
    read.calls++;
    return Promise.resolve(records);
  };
  return { read, readRoot };
};

Deno.test("importRootTokenSecrets: carries the root key before its values and writes no sentinel", async () => {
  const namespaced = memoryStore();
  const { readRoot } = reader(rootRecords());
  assertEquals(await importRootTokenSecrets(readRoot, namespaced), {
    created: 3,
    skipped: 0,
  });
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
  assertEquals(
    text(namespaced.data.get("token-secrets/values/worker-token-wt")),
    "wt",
  );
  assertEquals(namespaced.data.has("pending-runs/r1"), false);
  assertEquals(namespaced.data.has(ROOT_IMPORT_SENTINEL), false);
});

Deno.test("importRootTokenSecrets: never reads the root for a namespace serve already imported", async () => {
  const namespaced = memoryStore({
    [ROOT_IMPORT_SENTINEL]: bytes("done"),
    "token-secrets/encryption-key": OTHER_KEY,
  });
  const { read, readRoot } = reader(rootRecords());
  assertEquals(
    (await importRootTokenSecrets(readRoot, namespaced)).created,
    0,
  );
  assertEquals(read.calls, 0);
  assertEquals(namespaced.data.size, 2);
});

Deno.test("importRootTokenSecrets: never copies into a namespace that holds token secrets, so a revoked or co-tenant secret stays out", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": ROOT_KEY,
    "token-secrets/values/server-token-st": bytes("rotated"),
  });
  const { read, readRoot } = reader(rootRecords());
  assertEquals(await importRootTokenSecrets(readRoot, namespaced), {
    created: 0,
    skipped: 0,
  });
  assertEquals(read.calls, 0);
  assertEquals(
    namespaced.data.has("token-secrets/values/worker-token-wt"),
    false,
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
  const { readRoot } = reader(root);
  assertEquals(
    (await importRootTokenSecrets(readRoot, namespaced)).created,
    1,
  );
});

Deno.test("importRootTokenSecrets: a stray co-located key stays, and the root's secrets are re-encrypted under it", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  const { readRoot } = reader(await sealedRootRecords());
  assertEquals(await importRootTokenSecrets(readRoot, namespaced), {
    created: 2,
    skipped: 0,
  });
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), OTHER_KEY);
  assertEquals(
    await unseal(
      OTHER_KEY,
      namespaced.data.get("token-secrets/values/server-token-st"),
    ),
    "st",
  );
  assertEquals(
    await unseal(
      OTHER_KEY,
      namespaced.data.get("token-secrets/values/worker-token-wt"),
    ),
    "wt",
  );
});

Deno.test("importRootTokenSecrets: an external-key marker with no secrets is kept and the root's secrets left behind", async () => {
  const marker = serializeTokenKeyMarker({
    vault: "keys",
    key: "token",
    fingerprint: "d".repeat(64),
    migratedAt: "2026-02-01T00:00:00.000Z",
  });
  const namespaced = memoryStore({ "token-secrets/encryption-key": marker });
  const { readRoot } = reader(rootRecords());
  assertEquals(await importRootTokenSecrets(readRoot, namespaced), {
    created: 0,
    skipped: 2,
  });
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), marker);
  assertEquals(namespaced.data.size, 1);
});

Deno.test("importRootTokenSecrets: a root secret that does not decrypt under the root's key is skipped", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  const { readRoot } = reader(rootRecords());
  assertEquals(await importRootTokenSecrets(readRoot, namespaced), {
    created: 0,
    skipped: 2,
  });
  assertEquals(namespaced.data.size, 1);
});

Deno.test("importRootTokenSecrets: another key is no conflict when the root holds no values", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  const { readRoot } = reader(
    new Map([["token-secrets/encryption-key", ROOT_KEY]]),
  );
  assertEquals(
    (await importRootTokenSecrets(readRoot, namespaced)).created,
    0,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), OTHER_KEY);
});

Deno.test("importRootTokenSecrets: works on a store without putIfAbsent", async () => {
  const namespaced = memoryStore({}, { atomic: false });
  const { readRoot } = reader(rootRecords());
  assertEquals(
    (await importRootTokenSecrets(readRoot, namespaced)).created,
    3,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
});

Deno.test("importRootControlPlane: imports every record once and writes the sentinel", async () => {
  const namespaced = memoryStore();
  assertEquals(
    await importRootControlPlane(rootRecords(), namespaced),
    { created: 4, tokenSecretsSkipped: 0 },
  );
  assert(namespaced.data.has(ROOT_IMPORT_SENTINEL));
  assertEquals(text(namespaced.data.get("pending-runs/r1")), "run");
  assertEquals(
    (await importRootControlPlane(rootRecords(), namespaced)).created,
    0,
  );
});

Deno.test("importRootControlPlane: an empty root still marks the namespace imported, so a root filled later stays out", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  await importRootControlPlane(new Map(), namespaced);
  assert(namespaced.data.has(ROOT_IMPORT_SENTINEL));

  const { read, readRoot } = reader(rootRecords());
  assertEquals(
    (await importRootTokenSecrets(readRoot, namespaced)).created,
    0,
  );
  assertEquals(read.calls, 0);
  assertEquals(
    (await importRootControlPlane(rootRecords(), namespaced)).created,
    0,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), OTHER_KEY);
});

Deno.test("importRootControlPlane: after a token command carried the key, imports the rest beside it", async () => {
  const namespaced = memoryStore();
  await importRootTokenSecrets(
    () => Promise.resolve(rootRecords()),
    namespaced,
  );
  assertEquals(
    (await importRootControlPlane(rootRecords(), namespaced)).created,
    1,
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), ROOT_KEY);
});

Deno.test("importRootControlPlane: a namespace with its own key and tokens keeps them, and the root's other secrets are re-encrypted under its key", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
    "token-secrets/values/server-token-st": await seal(OTHER_KEY, "own"),
  });
  assertEquals(
    await importRootControlPlane(await sealedRootRecords(), namespaced),
    { created: 2, tokenSecretsSkipped: 0 },
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), OTHER_KEY);
  assertEquals(
    await unseal(
      OTHER_KEY,
      namespaced.data.get("token-secrets/values/server-token-st"),
    ),
    "own",
  );
  assertEquals(
    await unseal(
      OTHER_KEY,
      namespaced.data.get("token-secrets/values/worker-token-wt"),
    ),
    "wt",
  );
  assertEquals(text(namespaced.data.get("pending-runs/r1")), "run");
  assert(namespaced.data.has(ROOT_IMPORT_SENTINEL));
});

Deno.test("importRootControlPlane: a stray co-located key keeps its place, takes the root's secrets re-encrypted, and the namespace is marked imported", async () => {
  const namespaced = memoryStore({
    "token-secrets/encryption-key": OTHER_KEY,
  });
  assertEquals(
    await importRootControlPlane(await sealedRootRecords(), namespaced),
    { created: 3, tokenSecretsSkipped: 0 },
  );
  assertEquals(namespaced.data.get("token-secrets/encryption-key"), OTHER_KEY);
  assertEquals(text(namespaced.data.get("pending-runs/r1")), "run");
  assert(namespaced.data.has(ROOT_IMPORT_SENTINEL));
});

Deno.test("importRootControlPlane: root values with no key beside them are copied", async () => {
  const namespaced = memoryStore();
  const root = new Map([["token-secrets/values/server-token-st", bytes("st")]]);
  assertEquals(
    (await importRootControlPlane(root, namespaced)).created,
    1,
  );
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
