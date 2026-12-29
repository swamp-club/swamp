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

import { VaultListKeysReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createVaultListKeysDeps,
  vaultListKeys,
  type VaultListKeysData,
} from "../../libswamp/vaults/list_keys.ts";
import { createVaultListKeysRenderer } from "../../presentation/renderers/vault_list_keys.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { VaultListKeysResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const vaultListKeysCommand = withRemoteOptions(
  new Command()
    .name("list-keys")
    .description(
      `List all secret keys in a vault (without values)

The vault name is required. Omitting it fails with the available vaults.`,
    )
    .example("List keys in a vault", "swamp vault list-keys my-vault")
    .arguments("[vault_name:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--pull",
      "Pull config from the remote datastore before reading (for managedConfig deployments)",
    ),
).action(async function (options: AnyOptions, vaultName?: string) {
  const cliCtx = createContext(options as GlobalOptions, [
    "vault",
    "list-keys",
  ]);
  cliCtx.logger.debug`Listing secret keys in vault: ${vaultName ?? "(none)"}`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<VaultListKeysResponse>(
      { server, token },
      {
        type: "vault.list-keys",
        payload: { vaultName },
      },
      VaultListKeysReplySchema,
    );
    const renderer = createVaultListKeysRenderer(cliCtx.outputMode);
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as VaultListKeysData,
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
  const deps = await createVaultListKeysDeps(repoDir, { vaultsDir });

  const renderer = createVaultListKeysRenderer(cliCtx.outputMode);
  await consumeStream(
    vaultListKeys(ctx, deps, { vaultName: vaultName ?? "" }),
    renderer.handlers(),
  );

  cliCtx.logger.debug("Vault list-keys command completed");
});
