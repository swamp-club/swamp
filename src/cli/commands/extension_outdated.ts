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

import { ExtensionOutdatedReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  ensureManagedConfigBase,
  requireInitializedRepoReadOnly,
  resolveManagedConfigPaths,
} from "../repo_context.ts";
import {
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import {
  createExtensionUpdateDeps,
  extensionUpdate,
} from "../../libswamp/extensions/update.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { result } from "../../libswamp/stream.ts";
import { DEFAULT_SWAMP_CLUB_URL } from "../../domain/auth/auth_credentials.ts";
import type { ExtensionUpdateStatus } from "../../domain/extensions/extension_update_service.ts";
import {
  createExtensionOutdatedRenderer,
  type ExtensionOutdatedResult,
} from "../../presentation/renderers/extension_outdated.ts";
import { loadIdentity } from "../load_identity.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ExtensionOutdatedResponse } from "../../serve/protocol.ts";
import { extensionCacheKey } from "../../domain/extensions/extension_update_check_cache.ts";
import { FileExtensionUpdateCheckRepository } from "../../infrastructure/persistence/extension_update_check_repository.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function resolveServerUrl(): string {
  return Deno.env.get("SWAMP_CLUB_URL") ?? DEFAULT_SWAMP_CLUB_URL;
}

/**
 * anything not up_to_date renders, but the exit code fails only on
 * update_available.
 */
export function filterOutdated(
  statuses: ExtensionUpdateStatus[],
): ExtensionUpdateStatus[] {
  return statuses.filter((s) =>
    s.status === "update_available" ||
    s.status === "not_found" ||
    s.status === "failed" ||
    s.status === "deprecated"
  );
}

/**
 * exits 1 only on update_available; not_found and failed render but do not
 * fail, so a CI gate ignores transient registry errors. Sequential like
 * extension update --check on purpose.
 */
export const extensionOutdatedCommand = withRemoteOptions(
  new Command()
    .name("outdated")
    .description(
      "List installed extensions with newer versions available. " +
        "Exits 1 if any update is available (suitable for CI gates).",
    )
    .example("Check for updates", "swamp extension outdated")
    .example(
      "Use as a CI gate",
      "swamp extension outdated && deploy",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    ),
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "extension",
    "outdated",
  ]);
  cliCtx.logger.debug`Starting extension outdated`;

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<ExtensionOutdatedResponse>(
      { server, token },
      {
        type: "extension.outdated",
        payload: {},
      },
      ExtensionOutdatedReplySchema,
    );
    const result = response.data as unknown as ExtensionOutdatedResult;
    const renderer = createExtensionOutdatedRenderer(cliCtx.outputMode);
    await renderer.handlers().completed({
      kind: "completed",
      data: result,
    });
    if (result.hasUpdateAvailable) {
      Deno.exit(1);
    }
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
  await ensureManagedConfigBase(repoDir, marker);
  const { lockfilePath } = resolveManagedConfigPaths(repoDir, marker);

  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const identity = await loadIdentity();
  const deps = await createExtensionUpdateDeps({
    lockfilePath,
    serverUrl: resolveServerUrl(),
    identity,
    // outdated is read-only — installation is wired but never invoked
    // because checkOnly=true short-circuits before any update path.
    installExtension: () => {
      throw new Error(
        "installExtension should not be called in checkOnly mode",
      );
    },
  });

  const completed = await result(
    extensionUpdate(ctx, deps, { checkOnly: true }),
  );

  await populateUpdateCheckCache(repoDir, completed.data.extensions);

  const filtered = filterOutdated(completed.data.extensions);
  const hasUpdateAvailable = filtered.some(
    (s) => s.status === "update_available",
  );
  const hasDeprecated = filtered.some(
    (s) => s.status === "deprecated",
  );

  const renderer = createExtensionOutdatedRenderer(cliCtx.outputMode);
  await renderer.handlers().completed({
    kind: "completed",
    data: { extensions: filtered, hasUpdateAvailable, hasDeprecated },
  });

  cliCtx.logger.debug("Extension outdated command completed");

  if (hasUpdateAvailable) {
    Deno.exit(1);
  }
});

async function populateUpdateCheckCache(
  repoDir: string,
  statuses: ExtensionUpdateStatus[],
): Promise<void> {
  try {
    const cacheRepo = new FileExtensionUpdateCheckRepository(
      swampPath(repoDir, ""),
    );
    const cache = await cacheRepo.read();
    const now = new Date().toISOString();

    for (const s of statuses) {
      if (s.status !== "up_to_date" && s.status !== "update_available") {
        continue;
      }
      const key = extensionCacheKey(s.name, s.channel);
      cache[key] = {
        checkedAt: now,
        latestVersion: s.latestVersion,
      };
    }

    await cacheRepo.write(cache);
  } catch {
    // Non-fatal — cache population failure should not affect the command
  }
}
