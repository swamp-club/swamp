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
  type CommandSyntax,
  recordDefiningModule,
  withPreferredExample,
} from "./command_syntax.ts";
import {
  type CommandSurface,
  DEFAULT_COMMAND_SURFACE,
  surfaceNounCapitalized,
  surfaceNounPlural,
} from "../../presentation/command_surface.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createModelGetDeps,
  modelGet,
  type ModelGetData,
} from "../../libswamp/models/get.ts";
import {
  modelSearch,
  type ModelSearchData,
  type ModelSearchDeps,
  type ModelSearchItem,
} from "../../libswamp/models/search.ts";
import {
  builtInModelTypeDetail,
  createModelTypeDetailLookup,
} from "../../libswamp/models/type_detail.ts";
import {
  createCrossWorkspaceSearchDeps,
  crossWorkspaceBehaviorSearch,
} from "../../libswamp/workspace/cross_workspace_search.ts";
import {
  behaviorQueryTextOf,
  emptyBehaviorQuery,
  parseBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import { UserError } from "../../domain/errors.ts";
import {
  createCurrentWorkspaceLookup,
  createRegisteredWorkspaceNamesLookup,
} from "../../libswamp/workspace/current_workspace.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import {
  createLifecycleStatesDeps,
  lifecycleTypes,
  lookUpLifecycleStates,
} from "../../libswamp/models/lifecycle_states.ts";
import type { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import {
  createCrossWorkspaceSearchRenderer,
  createModelSearchRenderer,
  type ModelSearchFetchers,
} from "../../presentation/renderers/model_search.tsx";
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
import type { ModelSearchResponse } from "../../serve/protocol.ts";
import { ModelSearchReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

async function createModelFetchPreview(
  definitionRepo: YamlDefinitionRepository,
  surface: CommandSurface,
): Promise<(item: ModelSearchItem) => Promise<ModelGetData>> {
  const libCtx = createLibSwampContext();
  const getDeps = await createModelGetDeps(definitionRepo);

  return async (item: ModelSearchItem): Promise<ModelGetData> => {
    let result: ModelGetData | undefined;
    // a name is looked up under models/ first, whatever the type
    const idOrName = item.autoCreated ? item.id : item.name;
    await consumeStream(modelGet(libCtx, getDeps, idOrName), {
      resolving: () => {},
      completed: (e) => {
        result = e.data;
      },
      error: () => {},
    });
    if (!result) {
      throw new Error(
        `${surfaceNounCapitalized(surface)} not found: ${item.name}`,
      );
    }
    return result;
  };
}

// both are built, as each costs only the registry load; the renderer uses the
// one its output mode needs
export async function createModelSearchFetchers(
  definitionRepo: YamlDefinitionRepository,
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
): Promise<Required<ModelSearchFetchers>> {
  return {
    preview: await createModelFetchPreview(definitionRepo, surface),
    typeDetail: await createModelTypeDetailLookup(),
  };
}

async function crossWorkspaceSearchAction(
  options: AnyOptions,
  query: string | undefined,
  surface: CommandSurface,
): Promise<void> {
  // SWAMP_REPO_DIR is ignored rather than refused: agents and shells export it
  if (options.repoDir !== undefined) {
    throw new UserError(
      "--repo-dir cannot be combined with --all-workspaces or --workspace: they search registered workspaces, never a current repo.",
    );
  }
  if (options.server !== undefined) {
    throw new UserError(
      "--server cannot be combined with --all-workspaces or --workspace: a cross-workspace search runs locally.",
    );
  }
  const ctx = createContext(options as GlobalOptions, ["model", "search"]);
  const { mode, picker } = searchOutputMode(ctx);
  const workspaces: "all" | string[] = options.allWorkspaces === true
    ? "all"
    : options.workspace as string[];
  ctx.logger.debug`Searching workspaces with query: ${query ?? "(none)"}`;

  // as in a current-repo search, the picker gets everything and filters as
  // the user types
  const renderer = createCrossWorkspaceSearchRenderer(
    mode,
    { builtInTypeDetail: builtInModelTypeDetail },
    surface,
    picker ? { pickerQuery: query ?? "" } : { interactive: false },
  );
  using deps = createCrossWorkspaceSearchDeps({
    isInternalType: (type) => modelRegistry.isInternal(type),
  });
  await consumeStream(
    crossWorkspaceBehaviorSearch(
      createLibSwampContext(),
      deps,
      {
        query: picker ? emptyBehaviorQuery : parseBehaviorQuery(query ?? ""),
        scopeQuery: parseBehaviorQuery(query ?? ""),
        workspaces,
        includeInternal: options.all === true,
      },
    ),
    renderer.handlers(),
  );
}

/** the requested states, or undefined for a search not filtered by state */
export function stateSearchInput(
  options: AnyOptions,
): { state: string[]; adopt: boolean } | undefined {
  const state = options.state as string | undefined;
  const adopt = options.adopt === true;
  if (state === undefined && !adopt) return undefined;
  if (state === undefined) {
    throw new UserError(
      "--adopt requires --state, e.g. --state draft --adopt.",
    );
  }
  const states = [
    ...new Set(state.split(",").map((s) => s.trim()).filter((s) => s !== "")),
  ];
  if (states.length === 0) {
    throw new UserError("--state needs at least one state name.");
  }
  if (options.allWorkspaces === true || options.workspace !== undefined) {
    throw new UserError(
      "--state cannot be combined with --all-workspaces or --workspace yet: it searches this repo only.",
    );
  }
  return { state: states, adopt };
}

function refuseAutoAcrossWorkspaces(options: AnyOptions): void {
  if (
    options.auto === true &&
    (options.allWorkspaces === true || options.workspace !== undefined)
  ) {
    throw new UserError(
      "--auto cannot be combined with --all-workspaces or --workspace yet: it searches this repo only.",
    );
  }
}

/** nothing for a search by state, which always includes them */
function autoLeftOutNote(
  options: AnyOptions,
  surface: CommandSurface,
): { leftOutNote?: string } {
  if (options.auto === true || options.state !== undefined) return {};
  return {
    leftOutNote: `Not searched: ${
      surfaceNounPlural(surface)
    } created by running a type; --auto includes them`,
  };
}

export async function modelSearchAction(
  options: AnyOptions,
  query?: string,
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
): Promise<void> {
  const stateFilter = stateSearchInput(options);
  refuseAutoAcrossWorkspaces(options);
  const includeAuto = options.auto === true;
  if (options.allWorkspaces === true || options.workspace !== undefined) {
    await crossWorkspaceSearchAction(options, query, surface);
    return;
  }
  const ctx = createContext(options as GlobalOptions, ["model", "search"]);
  const includeInternal = options.all as boolean | undefined;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<ModelSearchResponse>(
      { server, token },
      {
        type: "model.search",
        payload: {
          query,
          includeInternal,
          ...(stateFilter === undefined ? {} : stateFilter),
          ...(includeAuto ? { includeAuto } : {}),
        },
      },
      ModelSearchReplySchema,
    );
    // a serve that ignores the filter returns every behavior; it echoes state when it applied one
    if (stateFilter !== undefined && response.data.state === undefined) {
      throw new UserError(
        `The server at ${server} does not support --state: upgrade its swamp.`,
      );
    }
    if (includeAuto && response.data.includesAuto === undefined) {
      throw new UserError(
        `The server at ${server} does not support --auto: upgrade its swamp.`,
      );
    }
    // a remote search prints a plain list and never starts the picker.
    const renderer = createModelSearchRenderer(
      searchOutputMode(ctx).mode,
      {},
      surface,
      {
        interactive: false,
        remote: true,
        ...(stateFilter !== undefined &&
            response.data.includesAuto === undefined
          ? {
            leftOutNote: `The server at ${server} leaves out ${
              surfaceNounPlural(surface)
            } created by running a type: upgrade its swamp to include them`,
          }
          : autoLeftOutNote(options, surface)),
      },
    );
    await renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as ModelSearchData,
    });
    return;
  }

  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching models with query: ${query ?? "(none)"}`;

  const { repoContext, repoDir } = await requireInitializedRepoReadOnly({
    repoDir: resolveRepoDir(options.repoDir),
    outputMode: effectiveMode,
  });

  const deps: ModelSearchDeps = {
    findAllGlobal: () => repoContext.definitionRepo.findAllGlobal(),
    findAutoDefinitions: (scope) =>
      repoContext.definitionRepo.findAutoDefinitions(
        scope === "all" ? undefined : lifecycleTypes(),
      ),
    // read from definitions: a folder may hold only a file no listing accepts
    autoTypesNotInstalled: async () => {
      const missing = (await repoContext.definitionRepo
        .findAutoDefinitionTypes()).filter((type) => !modelRegistry.has(type));
      const found = await repoContext.definitionRepo
        .findAutoDefinitions(missing);
      return [...new Set(found.map(({ type }) => type.normalized))];
    },
    isInternalType: (type: string) => modelRegistry.isInternal(type),
    currentWorkspace: createCurrentWorkspaceLookup(repoDir),
    registeredWorkspaceNames: createRegisteredWorkspaceNamesLookup(),
    ...(stateFilter === undefined ? {} : {
      lifecycleStates: (() => {
        const lifecycleDeps = createLifecycleStatesDeps(
          repoContext.dataQueryService,
          repoContext.unifiedDataRepo,
        );
        return (definitions, input) =>
          lookUpLifecycleStates(lifecycleDeps, definitions, input);
      })(),
    }),
  };

  // The picker filters as the user types, so it gets every definition and
  // starts with the query in its input, where backspacing widens it again.
  const renderer = createModelSearchRenderer(
    effectiveMode,
    await createModelSearchFetchers(repoContext.definitionRepo, surface),
    surface,
    {
      ...(picker ? { pickerQuery: query ?? "" } : { interactive: false }),
      ...autoLeftOutNote(options, surface),
    },
  );
  await consumeStream(
    modelSearch(libCtx, deps, {
      query: picker ? undefined : query,
      scopeQuery: query,
      includeInternal,
      includeAuto,
      ...(stateFilter ?? {}),
    }),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();
  if (selected) {
    ctx.logger.debug`Selected model: ${selected.name} (${selected.id})`;
  } else {
    ctx.logger.debug`Search completed`;
  }

  ctx.logger.debug("Model search command completed");
}

export const BEHAVIOR_SEARCH_SYNTAX: CommandSyntax = {
  invocation: "swamp behavior search",
  surface: "behavior",
};

export const MODEL_SEARCH_SYNTAX: CommandSyntax = {
  invocation: "swamp model search",
  surface: "model",
  preferred: `${BEHAVIOR_SEARCH_SYNTAX.invocation} aws`,
};

export function createModelSearchCommand(syntax: CommandSyntax) {
  const command = withRemoteOptions(withPreferredExample(
    new Command()
      .name("search")
      .alias("list")
      .description(
        `Search for ${syntax.surface} definitions in this repo or in registered workspaces\n\n` +
          "In a terminal this opens a picker. Piped or redirected, it prints a " +
          "plain list and exits; across workspaces that is one line per " +
          "result: name, type, workspace (marked untrusted where it " +
          "applies) and tags. Without a terminal on " +
          "stdin the output is JSON.",
      )
      .example(`Browse all ${syntax.surface}s`, syntax.invocation)
      .example("Search by keyword", `${syntax.invocation} aws`)
      .example(
        "Every word must match; quote a phrase",
        `${syntax.invocation} aws "web tier"`,
      )
      .example("Filter by tag", `${syntax.invocation} aws tag:env=prod`)
      .example("Include internal types", `${syntax.invocation} --all`)
      .example(
        `Include ${syntax.surface}s created by running a type`,
        `${syntax.invocation} --auto`,
      )
      .example(
        "Search every registered workspace",
        `${syntax.invocation} aws --all-workspaces`,
      )
      .example(
        "Filter every registered workspace's results with grep",
        `${syntax.invocation} --all-workspaces | grep prod`,
      )
      .example(
        "Search named workspaces",
        `${syntax.invocation} aws --workspace infra --workspace apps`,
      )
      .arguments("[...query:string]")
      .option(
        "--repo-dir <dir:string>",
        "Repository directory (env: SWAMP_REPO_DIR)",
      )
      .option("--all", `Include internal ${syntax.surface} types`)
      .option(
        "--auto",
        `Include ${syntax.surface}s created by running a type; --state always does`,
      )
      .option(
        "--all-workspaces",
        "Search every registered workspace instead of this repo",
        { conflicts: ["workspace"] },
      )
      .option(
        "--workspace <name:string>",
        "Search this registered workspace instead of this repo (repeatable)",
        { collect: true },
      )
      .option(
        "--state <states:string>",
        `Keep only ${syntax.surface}s in these lifecycle states, comma-separated; unknown selects those whose state cannot be determined`,
      )
      .option(
        "--adopt",
        `With --state, run adopt for ${syntax.surface}s with no lifecycle record, one call each`,
      ),
    syntax,
  )).action((options: AnyOptions, ...queryParts: string[]) =>
    modelSearchAction(
      options,
      queryParts.length > 0 ? behaviorQueryTextOf(queryParts) : undefined,
      syntax.surface,
    )
  );
  return withStdinJsonFallback(recordDefiningModule(command, import.meta.url));
}

export const modelSearchCommand = createModelSearchCommand(MODEL_SEARCH_SYNTAX);
