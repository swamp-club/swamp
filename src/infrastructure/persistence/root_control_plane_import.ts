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
import { UserError } from "../../domain/errors.ts";
import { tokenKeyRecordsCompatible } from "../../domain/vaults/token_secrets_key.ts";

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

export class RootTokenSecretsConflictError extends UserError {
  constructor(namespace: string, values: number) {
    super(
      `Namespace ${namespace} holds a different token secrets key from the datastore root, so the ${values} token secret(s) created before the namespace switch cannot be read there. Nothing was imported.\n` +
        `To keep those tokens, delete _control/token-secrets/ under namespace ${namespace} in the datastore and rerun; tokens minted in the namespace since the switch must then be minted again. Do this too when another repository uses the datastore root without a namespace, since the root's tokens are its own.\n` +
        `Only if no repository or serve uses the datastore root without a namespace can you keep the namespace's tokens instead: delete _control/token-secrets/ at the datastore root and mint the old tokens again. Deleting the root's copy breaks any repository or serve that still uses the root.`,
      "datastore_root_token_secrets_conflict",
    );
    this.name = "RootTokenSecretsConflictError";
  }
}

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

/**
 * carries the root's token secrets into a namespace serve has not yet imported,
 * key first, so a token command never creates a key beside values it cannot
 * read; never writes the sentinel, which marks the whole import
 */
export async function importRootTokenSecrets(
  rootRecords: ReadonlyMap<string, Uint8Array>,
  namespaced: ControlPlaneStore,
  namespace: string,
): Promise<number> {
  if (await namespaced.get(ROOT_IMPORT_SENTINEL) !== null) return 0;
  return await carryTokenSecrets(rootRecords, namespaced, namespace);
}

export async function importRootControlPlane(
  rootRecords: ReadonlyMap<string, Uint8Array>,
  namespaced: ControlPlaneStore,
  namespace: string,
): Promise<number> {
  if (await namespaced.get(ROOT_IMPORT_SENTINEL) !== null) return 0;
  // a conflict throws before the sentinel, so a repaired datastore imports on
  // the next boot
  let created = await carryTokenSecrets(rootRecords, namespaced, namespace);
  const keyCarried = rootRecords.has(TOKEN_SECRETS_KEY);
  for (const [key, data] of rootRecords) {
    if (keyCarried && key.startsWith(TOKEN_SECRETS_PREFIX)) continue;
    if (await createIfAbsent(namespaced, key, data)) created++;
  }
  await namespaced.put(
    ROOT_IMPORT_SENTINEL,
    new TextEncoder().encode(new Date().toISOString()),
  );
  return created;
}

async function carryTokenSecrets(
  rootRecords: ReadonlyMap<string, Uint8Array>,
  namespaced: ControlPlaneStore,
  namespace: string,
): Promise<number> {
  const rootKey = rootRecords.get(TOKEN_SECRETS_KEY);
  // values with no key beside them are left to serve's copy, as before
  if (rootKey === undefined) return 0;
  const values = [...rootRecords].filter(([key]) =>
    key.startsWith(TOKEN_SECRETS_PREFIX) && key !== TOKEN_SECRETS_KEY
  );
  let created = 0;
  // claim the key slot create-only: of a token command and serve racing, both
  // go on only beside the root's key
  if (await createIfAbsent(namespaced, TOKEN_SECRETS_KEY, rootKey)) {
    created++;
  } else {
    const held = await namespaced.get(TOKEN_SECRETS_KEY);
    if (held === null || !tokenKeyRecordsCompatible(held, rootKey)) {
      if (values.length === 0) return 0;
      throw new RootTokenSecretsConflictError(namespace, values.length);
    }
  }
  for (const [key, data] of values) {
    if (await createIfAbsent(namespaced, key, data)) created++;
  }
  return created;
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
