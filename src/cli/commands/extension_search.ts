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

import { ExtensionSearchReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { relative } from "@std/path";
import {
  createContext,
  type GlobalOptions,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import {
  requireRepoMarker,
  resolveManagedLockfileForWrite,
} from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import { ReleaseChannel } from "../../domain/extensions/release_channel.ts";
import {
  ExtensionApiClient,
} from "../../infrastructure/http/extension_api_client.ts";
import {
  LockfileRepository,
  type PullContext,
  pullExtension,
} from "./extension_pull.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  extensionSearch,
  type ExtensionSearchData,
  type ExtensionSearchDeps,
} from "../../libswamp/extensions/search.ts";
import { warnLegacyExtensionLayout } from "../../libswamp/extensions/layout.ts";
import {
  createMissingLookup,
  versionDependencies,
} from "../../libswamp/extensions/pull.ts";
import { resolveExtensionInstallPolicy } from "../../libswamp/extensions/trust.ts";
import { withManagedLockfileTransaction } from "../../libswamp/extensions/managed_lockfile_transaction.ts";
import {
  clearAfterPull,
  findLocalEditsBeforePull,
} from "../../libswamp/extensions/clear_superseded_local_entries.ts";
import {
  renderClearedLocalEntries,
  renderLocalEditsOverwriteWarning,
} from "../../presentation/renderers/extension_pull.ts";
import { createExtensionSearchRenderer } from "../../presentation/renderers/extension_search.tsx";
import { resolveUniqueLocalSkillsDirs } from "../../domain/repo/skill_dirs.ts";
import {
  canonicalExtensionKinds,
  EXTENSION_CONTENT_TYPES,
} from "../../domain/repo/swamp_sources.ts";
import { DEFAULT_SWAMP_CLUB_URL } from "../../domain/auth/auth_credentials.ts";
import { loadIdentity } from "../load_identity.ts";
import { createExtensionRegistryLookup } from "../extension_registry_lookup.ts";
import { createManagedLockfileTransaction } from "../managed_config_sync.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ExtensionSearchResponse } from "../../serve/protocol.ts";
import { createDefaultExtensionArchiveCache } from "../../infrastructure/persistence/extension_archive_cache.ts";
import { transitionalLocalLockfilePath } from "../../infrastructure/persistence/installed_entries.ts";

function resolveServerUrl(): string {
  return Deno.env.get("SWAMP_CLUB_URL") ?? DEFAULT_SWAMP_CLUB_URL;
}

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/** spellings accepted beside the registry's own names */
const CONTENT_TYPE_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["audit-sinks", "auditSinks"],
  ["event-sources", "eventSources"],
]);

export function registryContentTypes(typed: readonly string[]): string[] {
  const types = canonicalExtensionKinds(
    typed.map((type) => CONTENT_TYPE_SPELLINGS.get(type) ?? type),
  );
  for (const type of types) {
    if (!EXTENSION_CONTENT_TYPES.includes(type)) {
      throw new UserError(
        `Invalid content type: "${type}". Must be one of: ${
          EXTENSION_CONTENT_TYPES.join(", ")
        } (behaviors is accepted for models, audit-sinks for auditSinks, event-sources for eventSources)`,
      );
    }
  }
  return types;
}

export const extensionSearchCommand = withRemoteOptions(
  new Command()
    .name("search")
    .description("Search the swamp extension registry")
    .arguments("[query:string]")
    .option("--collective <collective:string>", "Filter by collective")
    .option(
      "--platform <platform:string>",
      "Filter by a platform the extension declares (e.g. linux-x86_64)",
      {
        collect: true,
      },
    )
    .option("--label <label:string>", "Filter by label", { collect: true })
    .option(
      "--content-type <contentType:string>",
      `Filter by content type (behaviors or ${
        EXTENSION_CONTENT_TYPES.join(", ")
      })`,
      { collect: true },
    )
    .option(
      "--sort <sort:string>",
      "Sort order: relevance, new, updated, name",
    )
    .option(
      "--channel <channel:string>",
      "Filter by release channel: 'beta', 'rc', or 'stable' (default: stable only)",
      { collect: true },
    )
    .option("--per-page <perPage:number>", "Results per page", { default: 20 })
    .option("--page <page:number>", "Page number", { default: 1 })
    .option(
      "--licensed",
      "Only list extensions that declare a license",
    )
    .example("Browse all extensions", "swamp extension search")
    .example("Search by keyword", "swamp extension search aws")
    .example(
      "Filter by collective",
      "swamp extension search --collective stack72",
    )
    .example(
      "Filter by platform and label",
      "swamp extension search --platform linux-x86_64 --label networking",
    )
    .example(
      "Filter by content type",
      "swamp extension search --content-type behaviors",
    )
    .example(
      "Find audit sinks for serve",
      "swamp extension search --content-type audit-sinks",
    )
    .example(
      "Sort by newest",
      "swamp extension search --sort new",
    ),
).action(async function (options: AnyOptions, query?: string) {
  const ctx = createContext(options as GlobalOptions, [
    "extension",
    "search",
  ]);

  if (options.sort === "relevance" && !query) {
    throw new UserError(
      'Sort by "relevance" requires a search query.',
    );
  }

  // the behavior spelling in the registry's model form, duplicates removed, so
  // both the registry and a serve see `models`.
  if (options.contentType !== undefined) {
    options.contentType = registryContentTypes(options.contentType as string[]);
  }

  for (const ch of options.channel ?? []) {
    if (!ReleaseChannel.isValid(ch)) {
      throw new UserError(
        `Invalid channel: "${ch}". Must be one of: beta, rc, stable.`,
      );
    }
  }
  if (options.channel) {
    const hasNonStable = options.channel.some((ch: string) => ch !== "stable");
    if (!hasNonStable) {
      options.channel = [];
    }
  }

  const validSorts = ["relevance", "new", "updated", "name"];
  if (options.sort && !validSorts.includes(options.sort)) {
    throw new UserError(
      `Invalid sort option: "${options.sort}". Must be one of: ${
        validSorts.join(", ")
      }`,
    );
  }

  const remoteServer = resolveServeUrl(
    options.server as string | undefined,
  );
  if (remoteServer) {
    const token = await resolveServerTokenFromOptions(
      remoteServer,
      options,
    );
    const response = await requestServerResponse<ExtensionSearchResponse>(
      { server: remoteServer, token },
      {
        type: "extension.search",
        payload: {
          query,
          collective: options.collective,
          platform: options.platform,
          label: options.label,
          contentType: options.contentType,
          channel: options.channel,
          sort: options.sort,
          perPage: options.perPage,
          page: options.page,
        },
      },
      ExtensionSearchReplySchema,
    );
    const effectiveMode = searchOutputMode(ctx).mode;
    // a remote search prints a plain list and never starts the picker.
    const renderer = createExtensionSearchRenderer(effectiveMode, {
      interactive: false,
    });
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as ExtensionSearchData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const identity = await loadIdentity();
  const serverUrl = resolveServerUrl();
  const client = new ExtensionApiClient(serverUrl, identity);
  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();

  ctx.logger.debug`Searching extensions with query: ${query ?? "(none)"}`;

  const deps: ExtensionSearchDeps = {
    searchExtensions: (params) =>
      client.searchExtensions(
        {
          ...params,
          sort: params.sort as
            | "name"
            | "relevance"
            | "new"
            | "updated"
            | undefined,
        },
        identity.bearerToken,
      ),
  };

  const renderer = createExtensionSearchRenderer(effectiveMode, {
    interactive: picker,
  });
  await consumeStream(
    extensionSearch(
      libCtx,
      deps,
      {
        query,
        collective: options.collective,
        platform: options.platform,
        label: options.label,
        contentType: options.contentType,
        channel: options.channel,
        sort: options.sort,
        perPage: options.perPage,
        page: options.page,
        licensed: options.licensed === true,
      },
    ),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();
  const action = renderer.selectedAction();

  if (selected && action === "install") {
    // install writes local files only (pulled-extensions/, lockfile): no
    // datastore needed.
    const { repoDir, marker } = await requireRepoMarker(".");
    // refuses to record into a guessed managed config base, except when
    // installing the repo's own datastore extension, as extension pull allows.
    const lockfileWrite = await resolveManagedLockfileForWrite(
      repoDir,
      marker,
      {
        exemptTargets: [selected.name],
        extensionLookup: createExtensionRegistryLookup(serverUrl, identity),
      },
    );
    const { lockfilePath } = lockfileWrite;

    const tools = marker?.tools?.length ? marker.tools : ["claude"];
    const skillsDirs = resolveUniqueLocalSkillsDirs(repoDir, tools);
    const primarySkillsDirRelative = relative(repoDir, skillsDirs[0]);
    await warnLegacyExtensionLayout(
      lockfilePath,
      (msg) => ctx.logger.warn(msg),
      primarySkillsDirRelative,
    );

    const lockfileRepository = await LockfileRepository.create(lockfilePath);
    const apiKey = identity.bearerToken;
    const pullCtx: PullContext = {
      getExtension: (name) => client.getExtension(name, apiKey),
      downloadArchive: (name, version, channel) =>
        client.downloadArchive(name, version, apiKey, channel),
      getChecksum: (name, version, channel) =>
        client.getChecksum(name, version, apiKey, channel),
      logger: ctx.logger,
      lockfileRepository,
      skillsDirs,
      repoDir,
      force: false,
      outputMode: ctx.outputMode,
      alreadyPulled: new Set(),
      depth: 0,
      installPolicy: await resolveExtensionInstallPolicy(repoDir),
      getVersionDependencies: versionDependencies(client, apiKey),
      archiveCache: createDefaultExtensionArchiveCache(),
      findMissing: createMissingLookup(
        repoDir,
        lockfilePath,
        transitionalLocalLockfilePath(repoDir, marker, lockfilePath),
      ),
    };

    renderLocalEditsOverwriteWarning(
      await findLocalEditsBeforePull({
        repoDir,
        marker,
        target: selected.name,
        lockfileWrite,
      }),
      ctx.outputMode,
    );
    // made against the datastore's lockfile and published as it lands.
    const result = await withManagedLockfileTransaction(
      createManagedLockfileTransaction(repoDir, marker, lockfileWrite),
      () => pullExtension({ name: selected.name, version: null }, pullCtx),
    );
    // a failed clear leaves duplicates the shared entry wins on read
    try {
      renderClearedLocalEntries(
        await clearAfterPull({ repoDir, marker, result, lockfileWrite }),
        ctx.outputMode,
      );
    } catch (error) {
      ctx.logger.warn`Could not tidy this checkout's own lockfile: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }
});

withStdinJsonFallback(extensionSearchCommand);
