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

import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import {
  serverTokenLockName,
  withServerTokenLock,
} from "../../infrastructure/persistence/server_token_lock.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { findDefinitionOfTypeByIdOrName } from "../../domain/models/model_lookup.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import {
  createServerTokenRotateDeps,
  serverTokenRotate,
  type ServerTokenRotateData,
  type ServerTokenRotateEvent,
} from "../../libswamp/access/token_rotate.ts";
import { parseDuration } from "../../libswamp/data/search.ts";
import { renderServerTokenRotate } from "../../presentation/output/access_token_output.ts";
import {
  commandTargetOf,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { AccessTokenRotateResponse } from "../../serve/protocol.ts";
import { AccessTokenRotateReplySchema } from "../../serve/reply_schemas.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../../domain/vaults/control_plane_vault_provider.ts";
import { initializeControlPlaneVaultForCli } from "../control_plane_vault.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  serverTokenModel,
} from "../../domain/models/access/server_token_model.ts";
import {
  createTokenMigrationLockDeps,
  migrateTokenSecrets,
} from "../../serve/token_secret_migration.ts";
import { createResourceWriter } from "../../domain/models/data_writer.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const DEFAULT_DURATION = "30d";

export const accessTokenRotateCommand = withRemoteOptions(
  new Command()
    .name("rotate")
    .description(
      "Revoke an existing token and mint a replacement with the same name and principal",
    )
    .example(
      "Rotate a compromised token",
      "swamp access token rotate sarah-token",
    )
    .example(
      "Rotate with custom duration",
      "swamp access token rotate sarah-token --duration 7d",
    )
    .arguments("<name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--duration <duration:string>",
      "Lifetime for the new token (e.g. 30m, 1h, 24h, 7d, 30d)",
      { default: DEFAULT_DURATION },
    ),
).action(async function (options: AnyOptions, name: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "access",
    "token",
    "rotate",
  ]);

  const durationMs = parseDuration(options.duration as string);
  if (durationMs <= 0) {
    throw new UserError(
      `Invalid --duration value "${options.duration}": must be positive`,
    );
  }

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<AccessTokenRotateResponse>(
      { server, token },
      {
        type: "access.token.rotate",
        payload: {
          name,
          durationMs,
        },
      },
      AccessTokenRotateReplySchema,
    );
    renderServerTokenRotate(
      response.data as unknown as ServerTokenRotateData,
      cliCtx.outputMode,
      commandTargetOf(options),
    );
    return;
  }

  const { repoDir, repoContext, datastoreConfig, syncService, vaultsDir } =
    await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

  cliCtx.logger.debug`Rotating server token ${name}`;

  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;

  await initializeControlPlaneVaultForCli(
    repoDir,
    syncService,
    {
      namespace,
      catalogInvalidate: () => repoContext.catalogStore.invalidate(),
    },
  );

  const migrationVaultService = await VaultService.fromRepository(repoDir, {
    vaultsDir,
  });
  await migrateTokenSecrets({
    tokenSecretsVaultName: TOKEN_SECRETS_VAULT_NAME,
    vaultService: migrationVaultService,
    dataQueryService: repoContext.dataQueryService,
    updateTokenVaultName: async (
      tokenName,
      newVaultName,
      currentAttrs,
    ) => {
      const def = await repoContext.definitionRepo.findByName(
        SERVER_TOKEN_MODEL_TYPE,
        tokenName,
      );
      if (!def) {
        throw new Error(
          `Definition not found for token '${tokenName}' — skipping migration`,
        );
      }
      const { writeResource } = createResourceWriter(
        repoContext.unifiedDataRepo,
        SERVER_TOKEN_MODEL_TYPE,
        def.id,
        serverTokenModel.resources!,
        undefined,
        undefined,
        undefined,
        undefined,
        tokenName,
      );
      await writeResource(
        "token",
        "token-main",
        { ...currentAttrs, vaultName: newVaultName },
      );
    },
    ...createTokenMigrationLockDeps({
      datastoreConfig,
      repoContext,
      syncService,
      syncGate: undefined,
    }),
  });

  const libCtx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
  const deps = await createServerTokenRotateDeps(
    libCtx,
    repoDir,
    repoContext,
    { vaultsDir },
  );

  // name lock first, then the model lock, in every token writer; the argument
  // may be a definition id, so lock the name it resolves to.
  const lockName = await serverTokenLockName(repoContext.definitionRepo, name);
  await withServerTokenLock(datastoreConfig, lockName, async () => {
    const tokenDefinition = await findDefinitionOfTypeByIdOrName(
      repoContext.definitionRepo,
      SERVER_TOKEN_MODEL_TYPE,
      name,
    );
    if (!tokenDefinition) {
      throw new UserError(
        `Server token '${name}' not found. ` +
          "Use 'swamp access token list' to see existing tokens.",
      );
    }

    const lockResult = await acquireModelLocks(
      datastoreConfig,
      [
        {
          modelType: SERVER_TOKEN_MODEL_TYPE.normalized,
          modelId: tokenDefinition.id,
        },
      ],
      repoDir,
      syncService,
      repoContext.catalogStore,
    );
    if (lockResult.synced) repoContext.catalogStore.invalidate();

    await runCommandInRootUnit(
      repoContext,
      {
        push: lockResult.push,
        release: lockResult.release,
        onCleanupError: (releaseError) => {
          cliCtx.logger.warn(
            "Failed to release locks during cleanup: {error}",
            {
              error: releaseError instanceof Error
                ? releaseError.message
                : String(releaseError),
            },
          );
        },
      },
      async () => {
        let data: ServerTokenRotateData | undefined;
        await consumeStream(
          serverTokenRotate(libCtx, deps, {
            name,
            durationMs,
            vaultName: TOKEN_SECRETS_VAULT_NAME,
          }),
          withDefaults<ServerTokenRotateEvent>({
            completed: (event) => {
              data = event.data;
            },
            error: (event) => {
              throw new UserError(event.error.message);
            },
          }),
        );
        if (data === undefined) {
          throw new UserError(
            `Rotating token '${name}' ended without completing`,
          );
        }
        renderServerTokenRotate(
          data,
          cliCtx.outputMode,
          commandTargetOf(options),
        );
      },
    );
  });

  cliCtx.logger.debug("Server token rotate command completed");
});
