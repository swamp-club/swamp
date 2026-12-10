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

import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  type DatastoreConfig,
  isCustomDatastoreConfig,
} from "../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import {
  controlPlaneVaultInitError,
  type ControlPlaneVaultInitResult,
  initializeControlPlaneVault,
} from "../domain/vaults/control_plane_vault_init.ts";
import type { TokenSecretsKeyRef } from "../domain/vaults/token_secrets_key.ts";
import { VaultService } from "../domain/vaults/vault_service.ts";
import { localServeControlPlane } from "./repo_context.ts";
import { openRootControlPlaneStore } from "./root_control_plane_store.ts";
import {
  importRootTokenSecrets,
  readRootControlPlane,
  RootTokenSecretsConflictError,
} from "../infrastructure/persistence/root_control_plane_import.ts";
import {
  parseTokenSecretsKeyConfig,
  readServeConfigFile,
  SERVE_CONFIG_PATH,
  type ServeConfigFile,
} from "../serve/serve_config.ts";
import { getLogger } from "@logtape/logtape";

const logger = getLogger(["cli", "control-plane-vault"]);

export interface ControlPlaneVaultCliOptions {
  /** its namespace is bound, and the root's token secrets carried, before any key */
  datastoreConfig?: DatastoreConfig;
  catalogInvalidate?: () => void;
}

export async function initializeControlPlaneVaultForCli(
  repoDir: string,
  syncService?: DatastoreSyncService,
  options?: ControlPlaneVaultCliOptions,
): Promise<ControlPlaneVaultInitResult & { store: ControlPlaneStore }> {
  const caps = syncService?.capabilities?.();
  const hasRemote = !!(caps?.controlPlane && syncService?.controlPlaneStore);
  const datastoreConfig = options?.datastoreConfig;
  const namespace = datastoreConfig && isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;

  // Bind the namespace before obtaining the control plane store: S3/GCS
  // extensions bind irrevocably on first use, and binding to root breaks later
  // pushes.
  // opened before the namespace binds, as serve does, so no binding the
  // repository's service holds can leak into the root's
  let root: ControlPlaneStore | undefined;
  if (hasRemote && namespace && datastoreConfig) {
    try {
      root = openRootControlPlaneStore(repoDir, datastoreConfig);
    } catch (err) {
      throw controlPlaneVaultInitError(err, true);
    }
  }

  if (hasRemote && namespace) {
    try {
      await syncService!.pullChanged({ namespace });
    } catch (err) {
      throw controlPlaneVaultInitError(err, true);
    }
    options?.catalogInvalidate?.();
  }

  let store: ControlPlaneStore;
  if (hasRemote) {
    try {
      store = syncService!.controlPlaneStore!();
    } catch (err) {
      throw controlPlaneVaultInitError(err, true);
    }
  } else {
    store = await localServeControlPlane(repoDir);
  }

  if (root !== undefined && namespace) {
    await carryRootTokenSecrets(root, store, namespace);
  }

  // the key source comes only from serve.yaml, read quietly; an unreadable file
  // is skipped with a warning, and a control plane already on an external key
  // still fails closed without one
  let serveConfig: ServeConfigFile | null = null;
  try {
    serveConfig = await readServeConfigFile(repoDir);
  } catch (err) {
    logger.warn`Ignoring ${SERVE_CONFIG_PATH} for the token secrets key: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }
  const tokenSecretsKey: TokenSecretsKeyRef | undefined =
    parseTokenSecretsKeyConfig(serveConfig, SERVE_CONFIG_PATH);

  // the CLI never migrates the key, since a running serve still holds the
  // co-located one; serve migrates when it restarts with the block
  const result = await initializeControlPlaneVault(store, hasRemote, {
    tokenSecretsKey,
    vaultService: () => VaultService.fromRepository(repoDir),
    migrate: false,
  });
  return { ...result, store };
}

/** an unreadable root fails closed rather than leaving the key to chance */
async function carryRootTokenSecrets(
  root: ControlPlaneStore,
  store: ControlPlaneStore,
  namespace: string,
): Promise<void> {
  try {
    const { created } = await importRootTokenSecrets(
      async () => {
        const read = await readRootControlPlane(root, ["token-secrets/"]);
        if (read.errors.length > 0) throw read.errors[0].error;
        return read.records;
      },
      store,
      namespace,
    );
    if (created > 0) {
      logger
        .info`Carried ${created} token secret record(s) from the datastore root into namespace ${namespace}`;
    }
  } catch (err) {
    if (err instanceof RootTokenSecretsConflictError) throw err;
    throw controlPlaneVaultInitError(err, true);
  }
}
