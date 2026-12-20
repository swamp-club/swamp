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

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  classifyTokenKeyRecord,
  TOKEN_SECRETS_KEY_BYTES,
} from "../domain/vaults/token_secrets_key.ts";
import {
  coLocatedTokenKeyWarning,
  coLocatedTokenKeyWarningFor,
  TOKEN_SECRETS_KEY_RECORD,
} from "./token_key_exposure.ts";

Deno.test("coLocatedTokenKeyWarning: warns when the key sits beside the secrets (swamp-club#4096)", () => {
  const warning = coLocatedTokenKeyWarning(
    new Uint8Array(TOKEN_SECRETS_KEY_BYTES).fill(7),
  );
  assertStringIncludes(warning!, "can decrypt every token secret");
  assertStringIncludes(warning!, "token-secrets block to serve.yaml");
});

Deno.test("coLocatedTokenKeyWarning: says nothing once the key is held in a vault", () => {
  const marker = new TextEncoder().encode(JSON.stringify({
    format: "swamp-token-key-marker",
    version: 1,
    vault: "prod-secrets",
    key: "swamp-token-secrets-key",
    fingerprint: "a".repeat(64),
    migratedAt: "2026-10-29T00:00:00.000Z",
  }));
  assertEquals(classifyTokenKeyRecord(marker).kind, "marker");
  assertEquals(coLocatedTokenKeyWarning(marker), undefined);
});

Deno.test("coLocatedTokenKeyWarning: says nothing before any key exists", () => {
  assertEquals(coLocatedTokenKeyWarning(null), undefined);
});

Deno.test("coLocatedTokenKeyWarning: in team mode also says the key lets a datastore writer redirect forwarded credentials (swamp-club#4120)", () => {
  const key = new Uint8Array(TOKEN_SECRETS_KEY_BYTES).fill(7);
  const team = coLocatedTokenKeyWarning(key, true);
  assertStringIncludes(team!, "can decrypt every token secret");
  assertStringIncludes(team!, "signs the leader record");
  assertStringIncludes(team!, "forwarded caller's credentials");
  assertStringIncludes(team!, "token-secrets block to serve.yaml");
  assertEquals(
    coLocatedTokenKeyWarning(key)!.includes("leader record"),
    false,
  );
});

function recordingStore(record: Uint8Array | null) {
  const read: string[] = [];
  return {
    read,
    get: (key: string) => {
      read.push(key);
      return Promise.resolve(record);
    },
  };
}

Deno.test("coLocatedTokenKeyWarningFor: a control plane on the serve machine is not read and gives no warning", async () => {
  const store = recordingStore(new Uint8Array(TOKEN_SECRETS_KEY_BYTES).fill(7));
  assertEquals(
    await coLocatedTokenKeyWarningFor(store, {
      sharedControlPlane: false,
      team: false,
    }),
    undefined,
  );
  assertEquals(store.read, []);
});

Deno.test("coLocatedTokenKeyWarningFor: a shared control plane with a co-located key warns, whatever the datastore version", async () => {
  const store = recordingStore(new Uint8Array(TOKEN_SECRETS_KEY_BYTES).fill(7));
  const warning = await coLocatedTokenKeyWarningFor(store, {
    sharedControlPlane: true,
    team: false,
  });
  assertStringIncludes(warning!, "can decrypt every token secret");
  assertEquals(warning!.includes("leader record"), false);
  assertEquals(store.read, [TOKEN_SECRETS_KEY_RECORD]);
});

Deno.test("coLocatedTokenKeyWarningFor: passes team mode through to the warning", async () => {
  const warning = await coLocatedTokenKeyWarningFor(
    recordingStore(new Uint8Array(TOKEN_SECRETS_KEY_BYTES).fill(7)),
    { sharedControlPlane: true, team: true },
  );
  assertStringIncludes(warning!, "signs the leader record");
});

Deno.test("coLocatedTokenKeyWarningFor: says nothing once the key is held in a vault, or when the read fails", async () => {
  const marker = new TextEncoder().encode(JSON.stringify({
    format: "swamp-token-key-marker",
    version: 1,
    vault: "prod-secrets",
    key: "swamp-token-secrets-key",
    fingerprint: "a".repeat(64),
    migratedAt: "2026-10-29T00:00:00.000Z",
  }));
  assertEquals(
    await coLocatedTokenKeyWarningFor(recordingStore(marker), {
      sharedControlPlane: true,
      team: false,
    }),
    undefined,
  );
  const failing = {
    get: () => Promise.reject(new Error("unreachable")),
  };
  assertEquals(
    await coLocatedTokenKeyWarningFor(failing, {
      sharedControlPlane: true,
      team: false,
    }),
    undefined,
  );
});
