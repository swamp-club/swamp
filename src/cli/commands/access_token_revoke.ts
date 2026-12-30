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
  type ModelLockResult,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import {
  serverTokenLockName,
  withServerTokenLock,
} from "../../infrastructure/persistence/server_token_lock.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { pullServerTokenTarget } from "../server_token_target.ts";
import { SERVER_TOKEN_MODEL_TYPE } from "../../domain/models/access/server_token_model.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import {
  createServerTokenRevokeDeps,
  serverTokenRevoke,
  type ServerTokenRevokeData,
  type ServerTokenRevokeEvent,
} from "../../libswamp/access/token_revoke.ts";
import { renderServerTokenRevoke } from "../../presentation/output/access_token_output.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { AccessTokenRevokeResponse } from "../../serve/protocol.ts";
import { AccessTokenRevokeReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const accessTokenRevokeCommand = withRemoteOptions(
  new Command()
    .name("revoke")
    .description("Invalidate a server token before it expires")
    .example("Revoke a token", "swamp access token revoke adam-token")
    .example(
      "Revoke one of several tokens with the same name",
      "swamp access token revoke 3f1c2a4e-8b9d-4c6e-9a7f-1b2c3d4e5f60",
    )
    .arguments("<token_id_or_name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions, name: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "access",
    "token",
    "revoke",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<AccessTokenRevokeResponse>(
      { server, token },
      { type: "access.token.revoke", payload: { name } },
      AccessTokenRevokeReplySchema,
    );
    renderServerTokenRevoke(
      response.data as unknown as ServerTokenRevokeData,
      cliCtx.outputMode,
    );
    return;
  }

  const { repoDir, repoContext, datastoreConfig, syncService } =
    await requireInitializedRepoUnlocked({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });

  cliCtx.logger.debug`Revoking server token ${name}`;

  const libCtx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
  const deps = await createServerTokenRevokeDeps(
    libCtx,
    repoDir,
    repoContext,
  );

  // name lock first, then the model lock, in every token writer; the argument
  // may be a definition id, so lock the name it resolves to.
  const lockName = await serverTokenLockName(repoContext.definitionRepo, name);
  await withServerTokenLock(datastoreConfig, lockName, async () => {
    const token = await pullServerTokenTarget(
      {
        resolveToken: deps.resolveToken,
        syncService,
        datastoreConfig,
        catalogStore: repoContext.catalogStore,
      },
      name,
      lockName,
    );
    const modelLocks: ModelLockResult = await acquireModelLocks(
      datastoreConfig,
      [
        {
          modelType: SERVER_TOKEN_MODEL_TYPE.normalized,
          modelId: token.id,
        },
      ],
      repoDir,
      syncService,
      repoContext.catalogStore,
    );
    if (modelLocks.synced) repoContext.catalogStore.invalidate();

    await runCommandInRootUnit(
      repoContext,
      {
        push: modelLocks.push,
        release: modelLocks.release,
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
        let data: ServerTokenRevokeData | undefined;
        await consumeStream(
          serverTokenRevoke(libCtx, deps, {
            name,
            lockedDefinitionId: token.id,
          }),
          withDefaults<ServerTokenRevokeEvent>({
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
            `Revoking token '${name}' ended without completing`,
          );
        }
        renderServerTokenRevoke(data, cliCtx.outputMode);
      },
    );
  });

  cliCtx.logger.debug("Server token revoke command completed");
});
