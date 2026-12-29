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

import { join } from "@std/path";
import { isCarriedControlKey } from "../../domain/datastore/control_plane_carry.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  ServerTokenSchema,
  TOKEN_DATA_NAME,
  verifyServerTokenSecret,
} from "../../domain/models/access/server_token_model.ts";
import {
  ENROLLMENT_TOKEN_MODEL_TYPE,
  EnrollmentTokenSchema,
} from "../../domain/models/worker/enrollment_token_model.ts";
import {
  ControlPlaneVaultProvider,
  TOKEN_SECRETS_VAULT_NAME,
} from "../../domain/vaults/control_plane_vault_provider.ts";
import {
  importRootTokenSecrets,
  ROOT_IMPORT_SENTINEL,
} from "./root_control_plane_import.ts";

const TOKEN_SECRETS_KEY = "token-secrets/encryption-key";
const TOKEN_VALUES_PREFIX = "token-secrets/values/";

/** a bucket root's control plane: every key, and the token secrets' bytes */
export interface BucketRootPlane {
  readonly keys: readonly string[];
  readonly tokenSecrets: ReadonlyMap<string, Uint8Array>;
}

export interface AdoptedRootPlane {
  /** the namespace's own records and the root's token secrets that are its own */
  readonly entries: ReadonlyMap<string, Uint8Array>;
  /** root keys nothing shows to be this repository's */
  readonly leftAtRoot: readonly string[];
}

export async function readBucketRootPlane(
  root: ControlPlaneStore,
  signal: AbortSignal,
): Promise<BucketRootPlane> {
  signal.throwIfAborted();
  const keys = await root.list("");
  const tokenSecrets = new Map<string, Uint8Array>();
  for (const key of keys) {
    if (key !== TOKEN_SECRETS_KEY && !key.startsWith(TOKEN_VALUES_PREFIX)) {
      continue;
    }
    signal.throwIfAborted();
    const bytes = await root.get(key, { signal });
    if (bytes !== null) tokenSecrets.set(key, new Uint8Array(bytes));
  }
  return { keys, tokenSecrets };
}

/** as for a token command: serve's import, or tokens of its own, end the carry */
export function mayAdoptRootTokens(
  own: ReadonlyMap<string, Uint8Array>,
): boolean {
  return !own.has(ROOT_IMPORT_SENTINEL) &&
    ![...own.keys()].some((key) => key.startsWith(TOKEN_VALUES_PREFIX));
}

/**
 * a bucket's root can be another project's, so only a secret this repository's
 * token records claim is adopted; writes nothing to the bucket
 */
export async function adoptRootTokenSecrets(
  own: ReadonlyMap<string, Uint8Array>,
  root: BucketRootPlane,
  recordRoot: string,
): Promise<AdoptedRootPlane> {
  const target = new MapControlPlaneStore(own);
  const claimed = await claimedSecrets(root.tokenSecrets, recordRoot);
  if (claimed.size > 0) {
    await importRootTokenSecrets(() => Promise.resolve(claimed), target);
  }
  const leftAtRoot = own.size > 0
    ? []
    : root.keys.filter((key) =>
      isCarriedControlKey(key) && key !== TOKEN_SECRETS_KEY &&
      !key.startsWith("heartbeats/") && !key.startsWith("migration/") &&
      !target.records.has(key)
    ).sort();
  return { entries: target.records, leftAtRoot };
}

async function claimedSecrets(
  secrets: ReadonlyMap<string, Uint8Array>,
  recordRoot: string,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const claimed = new Map<string, Uint8Array>();
  const key = secrets.get(TOKEN_SECRETS_KEY);
  if (key === undefined) return claimed;
  const vault = new ControlPlaneVaultProvider(
    new MapControlPlaneStore(secrets),
    { migrate: false },
  );
  try {
    await vault.initialize();
  } catch {
    // an external key cannot be used here, so no secret can be told apart
    return claimed;
  }
  const claim = (secretKey: string) => {
    const bytes = secrets.get(`${TOKEN_VALUES_PREFIX}${secretKey}`);
    if (bytes !== undefined) {
      claimed.set(TOKEN_SECRETS_KEY, key);
      claimed.set(`${TOKEN_VALUES_PREFIX}${secretKey}`, bytes);
    }
  };

  for await (
    const raw of latestRecords(recordRoot, SERVER_TOKEN_MODEL_TYPE.normalized)
  ) {
    const token = ServerTokenSchema.safeParse(raw);
    if (!token.success || token.data.vaultName !== TOKEN_SECRETS_VAULT_NAME) {
      continue;
    }
    try {
      // a record with no fingerprint passes on its name alone
      await verifyServerTokenSecret(
        token.data,
        await vault.get(token.data.secretKey),
      );
    } catch {
      continue;
    }
    claim(token.data.secretKey);
  }
  // enrollment tokens record no fingerprint: the name is all there is
  for await (
    const raw of latestRecords(
      recordRoot,
      ENROLLMENT_TOKEN_MODEL_TYPE.normalized,
    )
  ) {
    const token = EnrollmentTokenSchema.safeParse(raw);
    if (!token.success || token.data.vaultName !== TOKEN_SECRETS_VAULT_NAME) {
      continue;
    }
    claim(token.data.secretKey);
    if (token.data.predecessor) claim(token.data.predecessor.secretKey);
  }
  return claimed;
}

/** the newest version of each token record; one that cannot be read is skipped */
async function* latestRecords(
  recordRoot: string,
  modelType: string,
): AsyncGenerator<unknown> {
  const typeDir = join(recordRoot, "data", ...modelType.split("/"));
  for (const id of await directoriesIn(typeDir)) {
    const dataDir = join(typeDir, id, TOKEN_DATA_NAME);
    const versions = (await directoriesIn(dataDir)).map(Number)
      .filter(Number.isSafeInteger);
    if (versions.length === 0) continue;
    const newest = versions.reduce((a, b) => Math.max(a, b));
    try {
      yield JSON.parse(
        await Deno.readTextFile(
          join(dataDir, String(newest), "raw"),
        ),
      );
    } catch {
      continue;
    }
  }
}

async function directoriesIn(dir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isDirectory) names.push(entry.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return names;
}

class MapControlPlaneStore implements ControlPlaneStore {
  readonly records: Map<string, Uint8Array>;

  constructor(records: ReadonlyMap<string, Uint8Array>) {
    this.records = new Map(records);
  }

  put(key: string, data: Uint8Array): Promise<void> {
    this.records.set(key, data);
    return Promise.resolve();
  }

  get(key: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.records.get(key) ?? null);
  }

  delete(key: string): Promise<void> {
    this.records.delete(key);
    return Promise.resolve();
  }

  list(prefix: string): Promise<string[]> {
    return Promise.resolve(
      [...this.records.keys()].filter((key) => key.startsWith(prefix)),
    );
  }
}
