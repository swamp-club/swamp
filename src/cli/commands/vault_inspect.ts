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

import { VaultInspectReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createVaultInspectDeps,
  vaultInspect,
  type VaultInspectData,
} from "../../libswamp/vaults/inspect.ts";
import { createVaultInspectRenderer } from "../../presentation/renderers/vault_inspect.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { VaultInspectResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const vaultInspectCommand = withRemoteOptions(
  new Command()
    .name("inspect")
    .description(
      `Show metadata for a vault secret.

Displays size, type, annotations, and refresh-hook info for a secret
without exposing the secret value. Works on all vault providers; annotation
and refresh-hook fields are omitted when not supported.`,
    )
    .arguments("<vault_name:string> <key:string>")
    .example(
      "Inspect a secret's metadata",
      "swamp vault inspect my-vault API_KEY",
    )
    .example(
      "JSON output",
      "swamp vault inspect my-vault API_KEY --json",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--pull",
      "Pull config from the remote datastore before reading (for managedConfig deployments)",
    ),
).action(async function (
  options: AnyOptions,
  vaultName: string,
  key: string,
) {
  const cliCtx = createContext(options as GlobalOptions, [
    "vault",
    "inspect",
  ]);
  cliCtx.logger
    .debug`Inspecting annotation for secret in vault: ${vaultName}`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<VaultInspectResponse>(
      { server, token },
      {
        type: "vault.inspect",
        payload: { vaultName, key },
      },
      VaultInspectReplySchema,
    );
    const renderer = createVaultInspectRenderer(cliCtx.outputMode);
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as VaultInspectData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const { repoDir, vaultsDir } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: cliCtx.outputMode,
    pull: !!(options.pull as boolean | undefined),
  });

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = createVaultInspectDeps(repoDir, { vaultsDir });

  const renderer = createVaultInspectRenderer(cliCtx.outputMode);
  await consumeStream(
    vaultInspect(ctx, deps, vaultName, key),
    renderer.handlers(),
  );
});
