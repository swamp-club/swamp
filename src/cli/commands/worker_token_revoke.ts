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
import {
  pushBoundOf,
  pushNamespace,
} from "../../infrastructure/persistence/push_paths.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { ENROLLMENT_TOKEN_MODEL_TYPE } from "../../domain/models/worker/enrollment_token_model.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import {
  createWorkerTokenRevokeDeps,
  workerTokenRevoke,
  type WorkerTokenRevokeData,
  type WorkerTokenRevokeEvent,
} from "../../libswamp/worker/token_revoke.ts";
import { renderWorkerTokenRevoke } from "../../presentation/output/worker_output.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkerTokenRevokeResponse } from "../../serve/protocol.ts";
import { WorkerTokenRevokeReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workerTokenRevokeCommand = withRemoteOptions(
  new Command()
    .name("revoke")
    .description(
      `Invalidate a worker enrollment token before it expires

Workers already connected on the token are disconnected and their
credentials revoked. With --server this happens at once; otherwise a
running orchestrator does it at its next token check, about every 30
seconds.`,
    )
    .example("Revoke a token", "swamp worker token revoke ci-runner-3")
    .arguments("<name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions, name: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "worker",
    "token",
    "revoke",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<WorkerTokenRevokeResponse>(
      { server, token },
      {
        type: "worker.token.revoke",
        payload: { name },
      },
      WorkerTokenRevokeReplySchema,
    );
    renderWorkerTokenRevoke(
      response.data as unknown as WorkerTokenRevokeData,
      cliCtx.outputMode,
    );
    return;
  }

  const {
    repoDir,
    repoContext,
    datastoreConfig,
    syncService,
    vaultsDir,
  } = await requireInitializedRepoUnlocked({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
  });

  cliCtx.logger.debug`Revoking enrollment token ${name}`;

  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;

  const libCtx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
  const deps = await createWorkerTokenRevokeDeps(
    libCtx,
    repoDir,
    repoContext,
    { vaultsDir },
  );

  const tokenDefinition = await repoContext.definitionRepo.findByName(
    ENROLLMENT_TOKEN_MODEL_TYPE,
    name,
  );
  let modelLocks: ModelLockResult | undefined;
  if (tokenDefinition) {
    const lockResult = await acquireModelLocks(
      datastoreConfig,
      [
        {
          modelType: ENROLLMENT_TOKEN_MODEL_TYPE.normalized,
          modelId: tokenDefinition.id,
        },
      ],
      repoDir,
      syncService,
      repoContext.catalogStore,
    );
    if (lockResult.synced) repoContext.catalogStore.invalidate();
    modelLocks = lockResult;
  }

  await runCommandInRootUnit(
    repoContext,
    {
      push: modelLocks?.push,
      checkpoint: syncService
        ? async () => {
          await pushNamespace(
            syncService,
            namespace,
            pushBoundOf(datastoreConfig),
          );
        }
        : undefined,
      release: modelLocks?.release,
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
    async (root) => {
      let data: WorkerTokenRevokeData | undefined;
      await consumeStream(
        workerTokenRevoke(libCtx, deps, { name }),
        withDefaults<WorkerTokenRevokeEvent>({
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
      renderWorkerTokenRevoke(data, cliCtx.outputMode);

      if (syncService) {
        await root.stage({ kind: "bulk", reason: "worker token revoke" });
        // published here through the root's checkpoint; with a model lock held
        // the root's lock push publishes again at command end
        await root.checkpoint();
      }
    },
  );

  cliCtx.logger.debug("Worker token revoke command completed");
});
