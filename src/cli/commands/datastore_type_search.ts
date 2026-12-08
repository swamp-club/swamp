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
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  datastoreTypeSearch,
  type DatastoreTypeSearchDeps,
} from "../../libswamp/datastores/type_search.ts";
import { createDatastoreTypeSearchRenderer } from "../../presentation/renderers/datastore_type_search.tsx";
import {
  createContext,
  type GlobalOptions,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import { listDatastoreTypes } from "../../domain/datastore/datastore_types.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export async function datastoreTypeSearchAction(
  options: AnyOptions,
  query?: string,
): Promise<void> {
  const ctx = createContext(options as GlobalOptions, [
    "datastore",
    "type-search",
  ]);
  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching datastore types with query: ${query ?? "(none)"}`;

  await datastoreTypeRegistry.ensureLoaded();
  const datastoreTypes = await listDatastoreTypes();

  const deps: DatastoreTypeSearchDeps = {
    getDatastoreTypes: () => datastoreTypes,
  };

  const renderer = createDatastoreTypeSearchRenderer(effectiveMode, {
    interactive: picker,
  });
  await consumeStream(
    datastoreTypeSearch(libCtx, deps, { query }),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();
  if (selected) {
    ctx.logger.debug`Selected datastore type: ${selected.type}`;
    console.log(JSON.stringify(selected, null, 2));
  } else {
    ctx.logger.debug`Search cancelled`;
  }

  ctx.logger.debug("Datastore type search command completed");
}

export const datastoreTypeSearchCommand = new Command()
  .name("search")
  .alias("list")
  .description("Search for datastore types")
  .example("Browse datastore types", "swamp datastore type search")
  .example("Search by keyword", "swamp datastore type search s3")
  .arguments("[query:string]")
  .action(datastoreTypeSearchAction);

withStdinJsonFallback(datastoreTypeSearchCommand);
