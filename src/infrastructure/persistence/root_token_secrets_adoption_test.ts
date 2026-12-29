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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { serverTokenSecretFingerprint } from "../../domain/models/access/server_token_model.ts";
import {
  ControlPlaneVaultProvider,
  TOKEN_SECRETS_VAULT_NAME,
} from "../../domain/vaults/control_plane_vault_provider.ts";
import { FileSystemControlPlaneStore } from "./fs_control_plane_store.ts";
import { ROOT_IMPORT_SENTINEL } from "./root_control_plane_import.ts";
import {
  adoptRootTokenSecrets,
  mayAdoptRootTokens,
  readBucketRootPlane,
} from "./root_token_secrets_adoption.ts";

const VALUES = "token-secrets/values/";
const bytes = (text: string) => new TextEncoder().encode(text);

interface Fixture {
  readonly records: string;
  readonly root: FileSystemControlPlaneStore;
  mint(secretKey: string, secret: string): Promise<void>;
  record(type: string, version: number, value: unknown): Promise<void>;
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-root-adoption-" });
  try {
    const records = join(dir, "records");
    const root = new FileSystemControlPlaneStore(join(dir, "root"));
    await fn({
      records,
      root,
      mint: async (secretKey, secret) => {
        const vault = new ControlPlaneVaultProvider(root);
        await vault.initialize();
        await vault.put(secretKey, secret);
      },
      record: async (type, version, value) => {
        const name = (value as { name: string }).name;
        const at = join(
          records,
          "data",
          "swamp",
          type,
          `id-${name}`,
          "token-main",
          String(version),
        );
        await Deno.mkdir(at, { recursive: true });
        await Deno.writeTextFile(join(at, "raw"), JSON.stringify(value));
      },
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const TIMES = {
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2027-12-01T00:00:00.000Z",
};

const serverToken = async (name: string, secret?: string) => ({
  name,
  state: "active",
  principalId: "user:bob",
  principalEmail: "bob@example.com",
  ...TIMES,
  vaultName: TOKEN_SECRETS_VAULT_NAME,
  secretKey: `server-token-${name}`,
  ...(secret === undefined
    ? {}
    : { secretFingerprint: await serverTokenSecretFingerprint(secret) }),
});

async function adopt(f: Fixture, own = new Map<string, Uint8Array>()) {
  const root = await readBucketRootPlane(
    f.root,
    new AbortController().signal,
  );
  const { entries, leftAtRoot } = await adoptRootTokenSecrets(
    own,
    root,
    f.records,
  );
  return {
    values: [...entries.keys()].filter((key) => key.startsWith(VALUES))
      .map((key) => key.slice(VALUES.length)).sort(),
    entries,
    leftAtRoot,
  };
}

Deno.test("adoptRootTokenSecrets: takes a secret whose fingerprint this repository recorded, never another project's token of the same name", async () => {
  await withFixture(async (f) => {
    await f.mint("server-token-ours", "our secret");
    await f.mint("server-token-t1", "their secret");
    await f.mint("server-token-unknown", "x");
    await f.record("server-token", 1, await serverToken("ours", "our secret"));
    await f.record("server-token", 1, await serverToken("t1", "our own t1"));

    const { values, entries, leftAtRoot } = await adopt(f);
    assertEquals(values, ["server-token-ours"]);
    assertEquals(entries.has("token-secrets/encryption-key"), true);
    assertEquals(leftAtRoot, [
      `${VALUES}server-token-t1`,
      `${VALUES}server-token-unknown`,
    ]);
  });
});

Deno.test("adoptRootTokenSecrets: judges the newest record, and takes one without a fingerprint and worker tokens by name", async () => {
  await withFixture(async (f) => {
    await f.mint("server-token-rotated", "new");
    await f.mint("server-token-old", "old");
    await f.mint("worker-token-w", "w");
    await f.mint("worker-rotated-token-w-1", "w1");
    await f.record("server-token", 9, await serverToken("rotated", "before"));
    await f.record("server-token", 10, await serverToken("rotated", "new"));
    await f.record("server-token", 1, await serverToken("old"));
    await f.record("enrollment-token", 1, {
      name: "w",
      state: "enrolled",
      ...TIMES,
      vaultName: TOKEN_SECRETS_VAULT_NAME,
      secretKey: "worker-rotated-token-w-1",
      predecessor: { ...TIMES, secretKey: "worker-token-w" },
    });
    assertEquals((await adopt(f)).values, [
      "server-token-old",
      "server-token-rotated",
      "worker-rotated-token-w-1",
      "worker-token-w",
    ]);
  });
});

Deno.test("adoptRootTokenSecrets: with no claimed secret the root's key stays too, and other keys are named only for a namespace with no plane", async () => {
  await withFixture(async (f) => {
    await f.mint("server-token-t1", "their secret");
    await f.root.put("pending-runs/p1.json", bytes("{}"));
    await f.root.put("heartbeats/serve-1", bytes("{}"));

    const empty = await adopt(f);
    assertEquals([...empty.entries.keys()], []);
    assertEquals(empty.leftAtRoot, [
      "pending-runs/p1.json",
      `${VALUES}server-token-t1`,
    ]);
    const own = await adopt(f, new Map([["claims/c1", bytes("{}")]]));
    assertEquals([...own.entries.keys()], ["claims/c1"]);
    assertEquals(own.leftAtRoot, []);
  });
});

Deno.test("mayAdoptRootTokens: not once serve imported the root or the namespace has tokens", () => {
  assertEquals(mayAdoptRootTokens(new Map()), true);
  for (const key of [ROOT_IMPORT_SENTINEL, `${VALUES}server-token-x`]) {
    assertEquals(mayAdoptRootTokens(new Map([[key, bytes("")]])), false);
  }
});

Deno.test("readBucketRootPlane: stops at an abort between reads", async () => {
  await withFixture(async (f) => {
    await f.mint("server-token-a", "a");
    await f.mint("server-token-b", "b");
    const controller = new AbortController();
    let reads = 0;
    const root = {
      list: (prefix: string) => f.root.list(prefix),
      get: (key: string) => {
        reads++;
        controller.abort(new Error("too slow"));
        return f.root.get(key);
      },
      put: () => Promise.reject(new Error("read only")),
      delete: () => Promise.reject(new Error("read only")),
    };
    await assertRejects(
      () => readBucketRootPlane(root, controller.signal),
      Error,
      "too slow",
    );
    assertEquals(reads, 1);
  });
});
