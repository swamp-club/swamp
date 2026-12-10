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
      `Namespace ${namespace} holds a token secrets key but no token secrets, and it is not the key the datastore root's ${values} token secret(s) were created with, so they cannot be read there. Nothing was imported.\n` +
        `If the datastore root holds this repository's tokens from before the namespace switch, delete _control/token-secrets/ under namespace ${namespace} in the datastore and rerun: the root's key and tokens are then imported into the namespace.\n` +
        `If the root belongs to another repository, keep the namespace's own key and leave the root alone: write any content to ${ROOT_IMPORT_SENTINEL} under namespace ${namespace}'s _control in the datastore, which marks the root import done, and rerun.`,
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

export interface RootTokenSecretsImport {
  readonly created: number;
  /** root token secrets left behind: the namespace has its own key and tokens */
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
  namespace: string,
): Promise<RootTokenSecretsImport> {
  if (await namespaced.get(ROOT_IMPORT_SENTINEL) !== null) return NOTHING;
  // once the namespace has tokens of its own, the root's are left to serve's
  // one-time import, so a revoked or co-tenant secret is never copied again
  if (await holdsTokenSecretValues(namespaced)) return NOTHING;
  return await carryTokenSecrets(await readRoot(), namespaced, namespace);
}

/** written even for an empty root, so a root filled later is never imported */
export async function importRootControlPlane(
  rootRecords: ReadonlyMap<string, Uint8Array>,
  namespaced: ControlPlaneStore,
  namespace: string,
): Promise<{ readonly created: number; readonly tokenSecretsSkipped: number }> {
  if (await namespaced.get(ROOT_IMPORT_SENTINEL) !== null) {
    return { created: 0, tokenSecretsSkipped: 0 };
  }
  // a conflict throws before the sentinel, so a repaired datastore imports on
  // the next boot
  const tokens = await carryTokenSecrets(rootRecords, namespaced, namespace);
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
  namespace: string,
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
  } else {
    const held = await namespaced.get(TOKEN_SECRETS_KEY);
    if (held === null || !tokenKeyRecordsCompatible(held, rootKey)) {
      if (values.length === 0) return NOTHING;
      // a namespace with tokens under its own key is established, not one a
      // token command broke before serve's first boot
      if (await holdsTokenSecretValues(namespaced)) {
        return { created: 0, skipped: values.length };
      }
      throw new RootTokenSecretsConflictError(namespace, values.length);
    }
  }
  for (const [key, data] of values) {
    if (await createIfAbsent(namespaced, key, data)) created++;
  }
  return { created, skipped: 0 };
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
