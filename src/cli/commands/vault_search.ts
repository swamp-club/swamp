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

import { VaultSearchReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createVaultDescribeDeps,
  vaultDescribe,
  type VaultDescribeData,
} from "../../libswamp/vaults/describe.ts";
import {
  vaultSearch,
  type VaultSearchData,
  type VaultSearchDeps,
  type VaultSearchItem,
} from "../../libswamp/vaults/search.ts";
import { createVaultSearchRenderer } from "../../presentation/renderers/vault_search.tsx";
import { createVaultDescribeRenderer } from "../../presentation/renderers/vault_describe.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { VaultSearchResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function createVaultFetchPreview(
  repoDir: string,
): (item: VaultSearchItem) => Promise<VaultDescribeData> {
  const libCtx = createLibSwampContext();
  const describeDeps = createVaultDescribeDeps(repoDir);

  return async (item: VaultSearchItem): Promise<VaultDescribeData> => {
    let result: VaultDescribeData | undefined;
    await consumeStream(vaultDescribe(libCtx, describeDeps, item.name), {
      resolving: () => {},
      completed: (e) => {
        result = e.data;
      },
      error: () => {},
    });
    if (!result) {
      throw new Error(`Vault not found: ${item.name}`);
    }
    return result;
  };
}

export async function vaultSearchAction(
  options: AnyOptions,
  query?: string,
): Promise<void> {
  const ctx = createContext(options as GlobalOptions, ["vault", "search"]);
  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching vaults with query: ${query ?? "(none)"}`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<VaultSearchResponse>(
      { server, token },
      {
        type: "vault.search",
        payload: { query },
      },
      VaultSearchReplySchema,
    );
    // a remote search prints a plain list and never starts the picker
    const renderer = createVaultSearchRenderer(effectiveMode, undefined, {
      interactive: false,
    });
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as VaultSearchData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: effectiveMode,
  });

  const deps: VaultSearchDeps = {
    findAllVaults: () => repoContext.vaultConfigRepo.findAll(),
  };

  const repoDir = resolveRepoDir(options.repoDir);
  const fetchPreview = picker ? createVaultFetchPreview(repoDir) : undefined;

  const renderer = createVaultSearchRenderer(effectiveMode, fetchPreview, {
    interactive: picker,
  });
  await consumeStream(
    vaultSearch(libCtx, deps, { query }),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();
  if (selected) {
    ctx.logger.debug`Selected vault: ${selected.name}`;
    if (effectiveMode === "json") {
      const describeRenderer = createVaultDescribeRenderer(effectiveMode);
      const describeDeps = createVaultDescribeDeps(repoDir);
      await consumeStream(
        vaultDescribe(libCtx, describeDeps, selected.name),
        describeRenderer.handlers(),
      );
    }
  } else {
    ctx.logger.debug`Search cancelled`;
  }

  ctx.logger.debug("Vault search command completed");
}

export const vaultSearchCommand = withRemoteOptions(
  new Command()
    .name("search")
    .alias("list")
    .description("Search for vaults in the repository")
    .example("Browse all vaults", "swamp vault search")
    .example("Search by keyword", "swamp vault search aws")
    .arguments("[query:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(vaultSearchAction);

withStdinJsonFallback(vaultSearchCommand);
