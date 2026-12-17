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

import { UserError } from "../../domain/errors.ts";
import { ExtensionListReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveExtensionsDir,
  resolveRepoDir,
} from "../context.ts";
import { ownExtensionDirs } from "../extension_code_dirs.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { transitionalLocalLockfilePath } from "../../infrastructure/persistence/installed_entries.ts";
import { join, relative, resolve } from "@std/path";
import {
  createExtensionListDeps,
  extensionList,
  type ExtensionListData,
  type ExtensionListEntry,
} from "../../libswamp/extensions/list.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { result } from "../../libswamp/stream.ts";
import { warnLegacyExtensionLayout } from "../../libswamp/extensions/layout.ts";
import {
  ensureManagedConfigBase,
  resolveManagedConfigPaths,
} from "../repo_context.ts";
import {
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { resolveTrustedCollectives } from "../../libswamp/extensions/trust.ts";
import { resolvePrimaryTool } from "../../domain/repo/primary_tool.ts";
import { resolveSkillsDir } from "../../domain/repo/skill_dirs.ts";
import {
  createExtensionListRenderer,
  type EnrichedExtensionListEntry,
} from "../../presentation/renderers/extension_list.ts";
import { ExtensionApiClient } from "../../infrastructure/http/extension_api_client.ts";
import { loadIdentity } from "../load_identity.ts";
import { FileExtensionUpdateCheckRepository } from "../../infrastructure/persistence/extension_update_check_repository.ts";
import { DEFAULT_SWAMP_CLUB_URL } from "../../domain/auth/auth_credentials.ts";
import {
  DEFAULT_FRESHNESS_CONCURRENCY,
  enrichExtensionList,
  type ExtensionListFreshnessDeps,
} from "./extension_list_freshness.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ExtensionListResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function resolveServerUrl(): string {
  return Deno.env.get("SWAMP_CLUB_URL") ?? DEFAULT_SWAMP_CLUB_URL;
}

export function shouldEnrich(args: {
  checkUpdates: boolean | undefined;
  outputMode: "log" | "json";
  isTerminal: () => boolean;
}): boolean {
  if (args.checkUpdates === true) return true;
  if (args.checkUpdates === false) return false;
  if (args.outputMode === "json") return false;
  return args.isTerminal();
}

/** the inventory reads this checkout's disk, so it cannot answer for a serve */
export function refusePackagesThroughServe(
  packages: boolean,
  server: string | undefined,
): void {
  if (packages && server) {
    throw new UserError(
      `--packages reads the extensions installed in this checkout, but this ` +
        `command is routed to the serve at ${server}. Run it in the serve's ` +
        `own repository instead.`,
    );
  }
}

export const extensionListCommand = withRemoteOptions(
  new Command()
    .name("list")
    .alias("ls")
    .description("List upstream installed extensions")
    .example("List installed extensions", "swamp extension list")
    .example(
      "List with freshness check (force on)",
      "swamp extension list --check-updates",
    )
    .example(
      "List the packages inside each extension",
      "swamp extension list --packages --json",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--check-updates",
      "Check the registry for newer versions and show a 'latest' column. " +
        "Runs by default when stdout is a terminal; pass this flag to force on " +
        "(e.g. when using --json in CI).",
      { conflicts: ["no-check-updates"] },
    )
    .option(
      "--no-check-updates",
      "Skip the registry check for newer versions, showing only installed data.",
    )
    .option(
      "--packages",
      "Show the npm and JSR packages inside each installed extension and in " +
        "the repository's own extension code, read from this checkout's disk. " +
        "Add --no-check-updates for a fully offline run.",
      { conflicts: ["server"] },
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "extension",
    "list",
  ]);
  cliCtx.logger.debug`Starting extension list`;

  const server = resolveServeUrl(options.server as string | undefined);
  refusePackagesThroughServe(Boolean(options.packages), server);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<ExtensionListResponse>(
      { server, token },
      {
        type: "extension.list",
        payload: {},
      },
      ExtensionListReplySchema,
    );
    const verbose = cliCtx.verbosity === "verbose";
    const renderer = createExtensionListRenderer(cliCtx.outputMode, verbose);
    await renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as ExtensionListData,
    });
    return;
  }

  const repoDir = resolveRepoDir(options.repoDir);
  await requireInitializedRepoReadOnly({
    repoDir,
    outputMode: cliCtx.outputMode,
  });

  const repoPath = RepoPath.create(repoDir);
  const markerRepo = new RepoMarkerRepository();
  const marker = await markerRepo.read(repoPath);
  // Records the resolved base for the lockfile path below; startup has
  // usually done this already. Installed-only, since the datastore
  // resolution in requireInitializedRepoReadOnly has already had its
  // chance to auto-install.
  await ensureManagedConfigBase(repoDir, marker, undefined, {
    autoResolve: false,
  });
  const { lockfilePath } = resolveManagedConfigPaths(repoDir, marker);
  const tool = resolvePrimaryTool(marker);
  const skillsDirRelative = relative(
    repoDir,
    resolveSkillsDir(repoDir, tool),
  );

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  // Read the lockfile first: createExtensionListDeps retries a read that
  // catches a sync pull mid-rewrite.
  const deps = await createExtensionListDeps(
    repoDir,
    lockfilePath,
    transitionalLocalLockfilePath(repoDir, marker, lockfilePath),
    {
      repoTrustedCollectives: resolveTrustedCollectives(marker, undefined),
      ...(options.packages
        ? {
          packages: {
            ownDirs: ownExtensionDirs({
              repoDir,
              marker,
              extensionsDir: resolveExtensionsDir(
                options.extensionsDir as string | undefined,
              ),
            }).byKind,
          },
        }
        : {}),
    },
  );

  // Warn (don't block) if any extensions are still in a legacy layout.
  // list reads the lockfile, which tolerates mixed-generation state. The
  // warning is advisory, so a torn read here only skips it.
  try {
    await warnLegacyExtensionLayout(
      lockfilePath,
      (msg) => cliCtx.logger.warn(msg),
      skillsDirRelative,
    );
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }

  const completed = await result(extensionList(ctx, deps));
  const baseEntries: ExtensionListEntry[] = completed.data.extensions;

  const enrich = shouldEnrich({
    checkUpdates: options.checkUpdates as boolean | undefined,
    outputMode: cliCtx.outputMode,
    isTerminal: () => Deno.stdout.isTerminal(),
  });

  let enrichedEntries: EnrichedExtensionListEntry[];
  if (enrich && baseEntries.length > 0) {
    const swampDir = join(resolve(repoDir), ".swamp");
    const cacheRepository = new FileExtensionUpdateCheckRepository(swampDir);
    const identity = await loadIdentity();
    const apiClient = new ExtensionApiClient(resolveServerUrl(), identity);
    const freshnessDeps: ExtensionListFreshnessDeps = {
      getLatestVersion: async (name, channel?) => {
        try {
          if (channel && channel !== "stable") {
            const versionInfo = await apiClient.getLatestVersion(
              name,
              undefined,
              channel,
            );
            return versionInfo?.version ?? null;
          }
          const info = await apiClient.getExtension(name);
          return info?.latestVersion ?? null;
        } catch {
          return null;
        }
      },
      cacheRepository,
      now: () => new Date(),
      concurrency: DEFAULT_FRESHNESS_CONCURRENCY,
    };
    try {
      enrichedEntries = await enrichExtensionList(
        baseEntries,
        freshnessDeps,
      );
    } catch (error) {
      cliCtx.logger.debug(
        "Extension freshness enrichment failed; falling back to bare list: {error}",
        {
          error: error instanceof Error ? error.message : String(error),
        },
      );
      enrichedEntries = baseEntries;
    }
  } else {
    enrichedEntries = baseEntries;
  }

  const verbose = cliCtx.verbosity === "verbose";
  const renderer = createExtensionListRenderer(cliCtx.outputMode, verbose);
  await renderer.handlers().resolving({ kind: "resolving" });
  await renderer.handlers().completed({
    kind: "completed",
    data: {
      extensions: enrichedEntries,
      ...(completed.data.local ? { local: completed.data.local } : {}),
    },
  });

  cliCtx.logger.debug("Extension list command completed");
});
