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
import {
  pushBoundOf,
  pushNamespace,
} from "../../infrastructure/persistence/push_paths.ts";
import { UserError } from "../../domain/errors.ts";
import { parseLabels } from "./worker_shared.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import {
  createWorkerTokenCreateDeps,
  type MaxEnrollments,
  workerTokenCreate,
  type WorkerTokenCreateData,
  type WorkerTokenCreateEvent,
} from "../../libswamp/worker/token_create.ts";
import { parseDuration } from "../../libswamp/data/search.ts";
import { renderWorkerTokenCreate } from "../../presentation/output/worker_output.ts";
import {
  MalformedServerReplyError,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkerTokenCreateResponse } from "../../serve/protocol.ts";
import { WorkerTokenCreateReplySchema } from "../../serve/reply_schemas.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../../domain/vaults/control_plane_vault_provider.ts";
import { initializeControlPlaneVaultForCli } from "../control_plane_vault.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/** an older serve drops labels it does not know and mints the token unbound */
export function assertServeBoundLabels(
  name: string,
  server: string,
  requested: Record<string, string>,
  recorded: Record<string, string> | undefined,
): void {
  const unbound = Object.entries(requested).some(([key, value]) =>
    !Object.hasOwn(recorded ?? {}, key) || recorded?.[key] !== value
  );
  if (unbound) {
    throw new UserError(
      `The server minted token '${name}' without the requested labels, so it is too old to bind them. ` +
        `Revoke the token with 'swamp worker token revoke ${name} --server ${server}' and upgrade serve before minting it again`,
      "labels_not_bound",
    );
  }
}

export const workerTokenCreateCommand = withRemoteOptions(
  new Command()
    .name("create")
    .description(
      "Mint a named worker enrollment token; the plaintext is shown once",
    )
    .example(
      "Mint a 24-hour token",
      "swamp worker token create ci-runner-3 --duration 24h",
    )
    .example(
      "Store the plaintext in a named server vault instead of the control-plane vault",
      "swamp worker token create ci-runner-3 --duration 7d --vault prod-vault --server wss://swamp.example.com",
    )
    .example(
      "Mint a fleet token for 3 machines",
      "swamp worker token create ci-fleet --duration 24h --max-enrollments 3",
    )
    .example(
      "Bind a label every enrolled worker carries and cannot override",
      "swamp worker token create k3s-prod --duration 24h --max-enrollments unlimited --label fleet=k3s-prod",
    )
    .arguments("<name:string>")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--duration <duration:string>",
      "Token lifetime (e.g. 30m, 1h, 24h, 7d) — a hard deadline: the enrolled worker is disconnected when it elapses",
      { required: true },
    )
    .option(
      "--vault <vault:string>",
      `Vault on the server that stores the token plaintext, for operators and provisioning outside workflows to read; a worker-token key is never released to a dispatched step from any vault (only with --server; defaults to ${TOKEN_SECRETS_VAULT_NAME}, which local creation always uses)`,
    )
    .option(
      "--max-enrollments <n:string>",
      'Maximum machines this token can enroll (positive integer or "unlimited"). Default: 1',
    )
    .option(
      "--label <label:string>",
      "Bind a label (key=value) that every worker enrolled with this token carries; a worker offering another value for it is refused (repeatable)",
      { collect: true },
    ),
).action(async function (options: AnyOptions, name: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "worker",
    "token",
    "create",
  ]);

  const durationMs = parseDuration(options.duration as string);
  if (durationMs <= 0) {
    throw new UserError(
      `Invalid --duration value "${options.duration}": must be positive`,
    );
  }

  let maxEnrollments: MaxEnrollments = 1;
  if (options.maxEnrollments !== undefined) {
    const raw = options.maxEnrollments as string;
    if (raw === "unlimited") {
      maxEnrollments = "unlimited";
    } else {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new UserError(
          `Invalid --max-enrollments value "${raw}": must be a positive integer or "unlimited"`,
        );
      }
      maxEnrollments = parsed;
    }
  }

  const labels = parseLabels(options.label as string[] | undefined);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    let response: WorkerTokenCreateResponse;
    try {
      response = await requestServerResponse<WorkerTokenCreateResponse>(
        { server, token },
        {
          type: "worker.token.create",
          payload: {
            name,
            durationMs,
            vaultName: options.vault as string | undefined,
            maxEnrollments,
            ...(Object.keys(labels).length > 0 ? { labels } : {}),
          },
        },
        WorkerTokenCreateReplySchema,
      );
    } catch (error) {
      if (error instanceof MalformedServerReplyError) {
        throw new UserError(
          `${error.message}\nThe token may have been created. Read it with: swamp worker token reveal ${name} --server ${
            redactServerUrl(server) ?? "<url>"
          }`,
          error.code,
        );
      }
      throw error;
    }
    const created = response.data as unknown as WorkerTokenCreateData;
    // rendered before the label check, which must never hide a plaintext shown once
    renderWorkerTokenCreate(created, cliCtx.outputMode);
    assertServeBoundLabels(name, server, labels, created.labels);
    return;
  }

  const requestedVault = options.vault as string | undefined;
  if (requestedVault !== undefined) {
    throw new UserError(
      `--vault is not supported when creating a worker token locally — ` +
        `enrollment token secrets are always stored in the control-plane ` +
        `vault (${TOKEN_SECRETS_VAULT_NAME}). Remove --vault and retry, or ` +
        `pass --server to store the plaintext in a vault on the server.`,
    );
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

  cliCtx.logger.debug`Minting enrollment token ${name}`;

  const namespace = isCustomDatastoreConfig(datastoreConfig)
    ? datastoreConfig.namespace
    : undefined;

  await initializeControlPlaneVaultForCli(
    repoDir,
    syncService,
    {
      datastoreConfig,
      catalogInvalidate: () => repoContext.catalogStore.invalidate(),
    },
  );

  const libCtx = libSwampContextForRepo(repoContext, { logger: cliCtx.logger });
  const deps = await createWorkerTokenCreateDeps(
    libCtx,
    repoDir,
    repoContext,
    { vaultsDir },
  );

  const preResult = await findDefinitionByIdOrName(
    repoContext.definitionRepo,
    name,
  );
  let modelLocks: ModelLockResult | undefined;
  if (preResult) {
    const lockResult = await acquireModelLocks(
      datastoreConfig,
      [
        {
          modelType: preResult.type.normalized,
          modelId: preResult.definition.id,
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
      let data: WorkerTokenCreateData | undefined;
      await consumeStream(
        workerTokenCreate(libCtx, deps, {
          name,
          durationMs,
          vaultName: TOKEN_SECRETS_VAULT_NAME,
          maxEnrollments,
          labels,
        }),
        withDefaults<WorkerTokenCreateEvent>({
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
          `Minting token '${name}' ended without completing`,
        );
      }
      renderWorkerTokenCreate(data, cliCtx.outputMode);

      if (syncService) {
        await root.stage({ kind: "bulk", reason: "worker token create" });
        // published here through the root's checkpoint, before the read-back;
        // with a model lock held the root's lock push publishes again at
        // command end
        await root.checkpoint();

        repoContext.catalogStore.invalidate();
        const verifyResult = await findDefinitionByIdOrName(
          repoContext.definitionRepo,
          name,
        );
        if (!verifyResult) {
          throw new UserError(
            `Enrollment token '${name}' was minted but its definition could ` +
              `not be read back after sync — the token will not be usable by ` +
              `serve. Re-mint the token after resolving the datastore issue.`,
          );
        }
      }
    },
  );

  cliCtx.logger.debug("Worker token create command completed");
});
