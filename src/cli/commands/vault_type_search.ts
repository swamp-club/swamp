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

import { VaultTypeSearchReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  vaultTypeSearch,
  type VaultTypeSearchData,
  type VaultTypeSearchDeps,
} from "../../libswamp/vaults/type_search.ts";
import { createVaultTypeSearchRenderer } from "../../presentation/renderers/vault_type_search.tsx";
import {
  createContext,
  type GlobalOptions,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import { listVaultTypes } from "../../domain/vaults/vault_types.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { VaultTypeSearchResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export async function vaultTypeSearchAction(
  options: AnyOptions,
  query?: string,
): Promise<void> {
  const ctx = createContext(options as GlobalOptions, [
    "vault",
    "type-search",
  ]);
  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching vault types with query: ${query ?? "(none)"}`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<VaultTypeSearchResponse>(
      { server, token },
      {
        type: "vault.type.search",
        payload: { query },
      },
      VaultTypeSearchReplySchema,
    );
    // a remote search prints a plain list and never starts the picker
    const renderer = createVaultTypeSearchRenderer(effectiveMode, {
      interactive: false,
    });
    await renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as VaultTypeSearchData,
    });
    return;
  }

  await vaultTypeRegistry.ensureLoaded();
  const vaultTypes = await listVaultTypes();

  const deps: VaultTypeSearchDeps = {
    getVaultTypes: () => vaultTypes,
  };

  const renderer = createVaultTypeSearchRenderer(effectiveMode, {
    interactive: picker,
  });
  await consumeStream(
    vaultTypeSearch(libCtx, deps, { query }),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();
  if (selected) {
    ctx.logger.debug`Selected vault type: ${selected.type}`;
    console.log(JSON.stringify(selected, null, 2));
  } else {
    ctx.logger.debug`Search cancelled`;
  }

  ctx.logger.debug("Vault type search command completed");
}

export const vaultTypeSearchCommand = withRemoteOptions(
  new Command()
    .name("search")
    .alias("list")
    .description("Search for vault types")
    .example("Browse vault types", "swamp vault type-search")
    .example("Search by keyword", "swamp vault type-search aws")
    .arguments("[query:string]"),
).action(vaultTypeSearchAction);

withStdinJsonFallback(vaultTypeSearchCommand);
