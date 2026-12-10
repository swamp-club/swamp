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

import { redactServerUrl } from "../../domain/auth/server_url.ts";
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
import { pushNamespace } from "../../infrastructure/persistence/push_paths.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { ENROLLMENT_TOKEN_MODEL_TYPE } from "../../domain/models/worker/enrollment_token_model.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { parseDuration } from "../../libswamp/data/search.ts";
import {
  createWorkerTokenRotateDeps,
  workerTokenRotate,
  type WorkerTokenRotateData,
  type WorkerTokenRotateEvent,
} from "../../libswamp/worker/token_rotate.ts";
import { renderWorkerTokenRotate } from "../../presentation/output/worker_output.ts";
import { initializeControlPlaneVaultForCli } from "../control_plane_vault.ts";
import {
  MalformedServerReplyError,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  ServerResponseError,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkerTokenRotateResponse } from "../../serve/protocol.ts";
import { WorkerTokenRotateReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const workerTokenRotateCommand = withRemoteOptions(
  new Command()
    .name("rotate")
    .description(
      `Replace a worker enrollment token's secret before it expires

The token keeps its name, so its workers keep theirs. With --server the
new token is sent to every connected worker over its own connection;
otherwise a running orchestrator sends it at its next token check, about
every 30 seconds. A worker started with "swamp worker connect --token-file"
writes it back to that file. The old
token stays valid until its original expiry (or the new token's, if
sooner), so machines that were not connected can still enroll with it.
Without --duration the new token gets the token's lifetime plus the old
token's remaining time, up to a tenth of the lifetime (at least 40
seconds), so rotating on a schedule as long as that lifetime never lets
it lapse. Rotating again retires the old token at once, including for workers a
running orchestrator has not yet sent the new token. The new token is printed
once; if that output is lost, read it back with "swamp worker token reveal",
which needs admin on access:*. With --server, rotating needs admin on
access:swamp/worker-token-rotate/<name> or on access:*, so a scheduled job
can hold a grant for its own tokens only.`,
    )
    .example(
      "Rotate a token and deliver it to its connected workers",
      "swamp worker token rotate web-01 --server wss://swamp.example.com",
    )
    .example(
      "Rotate with a new 30-day lifetime",
      "swamp worker token rotate web-01 --duration 30d --server wss://swamp.example.com",
    )
    .arguments("<name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--duration <duration:string>",
      "Lifetime of the new token from now (e.g. 24h, 7d); defaults to the token's lifetime plus the old token's remaining time, up to a tenth of the lifetime",
    ),
).action(async function (options: AnyOptions, name: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "worker",
    "token",
    "rotate",
  ]);

  let durationMs: number | undefined;
  if (options.duration !== undefined) {
    durationMs = parseDuration(options.duration as string);
    if (durationMs <= 0) {
      throw new UserError(
        `Invalid --duration value "${options.duration}": must be positive`,
      );
    }
  }

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(server, options);
    let response: WorkerTokenRotateResponse;
    try {
      response = await requestServerResponse<WorkerTokenRotateResponse>(
        { server, token },
        {
          type: "worker.token.rotate",
          payload: durationMs !== undefined ? { name, durationMs } : { name },
        },
        WorkerTokenRotateReplySchema,
      );
    } catch (error) {
      // a refusal serve sent is final; a lost reply may follow a landed
      // rotation, and rotating again would retire the original token
      if (error instanceof ServerResponseError) {
        if (error.code === "invalid_request") {
          throw new UserError(
            "The server does not support rotating a worker token; upgrade swamp on the server.",
            "unsupported_by_server",
          );
        }
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new UserError(
        `${message}\nThe rotation may already have landed. Read the current token with: swamp worker token reveal ${name} --server ${
          redactServerUrl(server) ?? "<url>"
        } (needs admin on access:*). Without that, rotate again for a fresh token; that retires the original token at once, including for machines never given the lost one.`,
        error instanceof MalformedServerReplyError ? error.code : undefined,
      );
    }
    renderWorkerTokenRotate(
      response.data as unknown as WorkerTokenRotateData,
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

  cliCtx.logger.debug`Rotating enrollment token ${name}`;

  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;

  // a locally minted token's secrets live in the control-plane vault
  await initializeControlPlaneVaultForCli(
    repoDir,
    syncService,
    {
      datastoreConfig,
      catalogInvalidate: () => repoContext.catalogStore.invalidate(),
    },
  );

  const libCtx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
  const deps = await createWorkerTokenRotateDeps(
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
          await pushNamespace(syncService, namespace);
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
      let data: WorkerTokenRotateData | undefined;
      await consumeStream(
        workerTokenRotate(libCtx, deps, { name, durationMs }),
        withDefaults<WorkerTokenRotateEvent>({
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
      renderWorkerTokenRotate(data, cliCtx.outputMode);

      if (syncService) {
        await root.stage({ kind: "bulk", reason: "worker token rotate" });
        // published here through the root's checkpoint; with a model lock held
        // the root's lock push publishes again at command end
        await root.checkpoint();
      }
    },
  );

  cliCtx.logger.debug("Worker token rotate command completed");
});
