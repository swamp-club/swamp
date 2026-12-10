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

import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  classifyTokenKeyRecord,
  tokenKeyRecordsCompatible,
} from "../../domain/vaults/token_secrets_key.ts";

/**
 * the writer lease and format marker are datastore-wide, one per datastore, so
 * never copied into a namespace
 */
export const ROOT_CONTROL_PLANE_IMPORT_PREFIXES: readonly string[] = [
  "token-secrets/",
  "pending-runs/",
  "heartbeats/",
  "active-runs/",
  "fire-records/",
  "claims/",
];

export const ROOT_IMPORT_SENTINEL = "migration/root-import-complete";

const TOKEN_SECRETS_PREFIX = "token-secrets/";
const TOKEN_SECRETS_KEY = "token-secrets/encryption-key";

export interface RootControlPlaneRead {
  readonly records: ReadonlyMap<string, Uint8Array>;
  readonly errors: readonly { prefix: string; error: Error }[];
}

export async function readRootControlPlane(
  root: ControlPlaneStore,
  prefixes: readonly string[] = ROOT_CONTROL_PLANE_IMPORT_PREFIXES,
): Promise<RootControlPlaneRead> {
  const records = new Map<string, Uint8Array>();
  const errors: { prefix: string; error: Error }[] = [];
  for (const prefix of prefixes) {
    try {
      for (const key of await root.list(prefix)) {
        const data = await root.get(key);
        if (data) records.set(key, new Uint8Array(data));
      }
    } catch (err) {
      errors.push({
        prefix,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }
  return { records, errors };
}

export interface RootTokenSecretsImport {
  readonly created: number;
  /** root token secrets left behind under a namespace key that cannot read them */
  readonly skipped: number;
}

const NOTHING: RootTokenSecretsImport = { created: 0, skipped: 0 };

/**
 * carries the root's token secrets, key first, into a namespace that holds no
 * token secrets yet and serve has not imported, so a token command never
 * creates a key beside values it cannot read; never writes the sentinel
 */
export async function importRootTokenSecrets(
  readRoot: () => Promise<ReadonlyMap<string, Uint8Array>>,
  namespaced: ControlPlaneStore,
): Promise<RootTokenSecretsImport> {
  if (await namespaced.get(ROOT_IMPORT_SENTINEL) !== null) return NOTHING;
  // once the namespace has tokens of its own, the root's are left to serve's
  // one-time import, so a revoked or co-tenant secret is never copied again
  if (await holdsTokenSecretValues(namespaced)) return NOTHING;
  return await carryTokenSecrets(await readRoot(), namespaced);
}

/** written even for an empty root, so a root filled later is never imported */
export async function importRootControlPlane(
  rootRecords: ReadonlyMap<string, Uint8Array>,
  namespaced: ControlPlaneStore,
): Promise<{ readonly created: number; readonly tokenSecretsSkipped: number }> {
  if (await namespaced.get(ROOT_IMPORT_SENTINEL) !== null) {
    return { created: 0, tokenSecretsSkipped: 0 };
  }
  const tokens = await carryTokenSecrets(rootRecords, namespaced);
  let created = tokens.created;
  const keyHandled = rootRecords.has(TOKEN_SECRETS_KEY);
  for (const [key, data] of rootRecords) {
    if (keyHandled && key.startsWith(TOKEN_SECRETS_PREFIX)) continue;
    if (await createIfAbsent(namespaced, key, data)) created++;
  }
  await namespaced.put(
    ROOT_IMPORT_SENTINEL,
    new TextEncoder().encode(new Date().toISOString()),
  );
  return { created, tokenSecretsSkipped: tokens.skipped };
}

async function holdsTokenSecretValues(
  store: ControlPlaneStore,
): Promise<boolean> {
  return (await store.list(TOKEN_SECRETS_PREFIX)).some((key) =>
    key !== TOKEN_SECRETS_KEY
  );
}

async function carryTokenSecrets(
  rootRecords: ReadonlyMap<string, Uint8Array>,
  namespaced: ControlPlaneStore,
): Promise<RootTokenSecretsImport> {
  const rootKey = rootRecords.get(TOKEN_SECRETS_KEY);
  // values with no key beside them are left to serve's own copy loop
  if (rootKey === undefined) return NOTHING;
  const values = [...rootRecords].filter(([key]) =>
    key.startsWith(TOKEN_SECRETS_PREFIX) && key !== TOKEN_SECRETS_KEY
  );
  let created = 0;
  // claim the key slot create-only: of a token command and serve racing, both
  // go on only beside the root's key
  if (await createIfAbsent(namespaced, TOKEN_SECRETS_KEY, rootKey)) {
    created++;
  } else if (!await holdsCompatibleKey(namespaced, rootKey)) {
    if (values.length === 0) return NOTHING;
    const replaced = await replaceEmptyCoLocatedKey(namespaced, rootKey);
    if (replaced === undefined) return { created: 0, skipped: values.length };
    created += replaced;
  }
  for (const [key, data] of values) {
    if (await createIfAbsent(namespaced, key, data)) created++;
  }
  return { created, skipped: 0 };
}

async function holdsCompatibleKey(
  store: ControlPlaneStore,
  rootKey: Uint8Array,
): Promise<boolean> {
  const held = await store.get(TOKEN_SECRETS_KEY);
  return held !== null && tokenKeyRecordsCompatible(held, rootKey);
}

/**
 * a co-located key with no token secrets beside it encrypts nothing, so the
 * root's takes its place; an external-key marker is never replaced, so a host
 * without the serve.yaml block cannot fall back to a key in the datastore.
 * Records created, or undefined when the namespace's key stays
 */
async function replaceEmptyCoLocatedKey(
  store: ControlPlaneStore,
  rootKey: Uint8Array,
): Promise<number | undefined> {
  if (await holdsTokenSecretValues(store)) return undefined;
  let held: ReturnType<typeof classifyTokenKeyRecord>;
  try {
    held = classifyTokenKeyRecord(await store.get(TOKEN_SECRETS_KEY));
  } catch {
    return undefined;
  }
  if (held.kind !== "legacy") return undefined;
  await store.delete(TOKEN_SECRETS_KEY);
  // a key another writer made between the delete and this claim wins, and the
  // root's secrets are imported only if it is the root's
  if (await createIfAbsent(store, TOKEN_SECRETS_KEY, rootKey)) return 1;
  return await holdsCompatibleKey(store, rootKey) ? 0 : undefined;
}

async function createIfAbsent(
  store: ControlPlaneStore,
  key: string,
  data: Uint8Array,
): Promise<boolean> {
  if (store.putIfAbsent) return await store.putIfAbsent(key, data);
  if (await store.get(key) !== null) return false;
  await store.put(key, data);
  return true;
}
