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
import {
  createDatastoreHydrateDeps,
  createDatastoreSyncDeps,
  datastoreSync,
} from "../../libswamp/datastores/sync.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createDatastoreSyncRenderer } from "../../presentation/renderers/datastore_sync.ts";
import {
  createContext,
  type GlobalOptions,
  isStdinTty,
  resolveRepoDir,
} from "../context.ts";
import {
  peekRepoDatastoreEngine,
  publishRecordedVersionsBeforeSync,
  type RecordedVersionsOutcome,
  requireInitializedRepo,
  requireInitializedRepoReadOnly,
  unpublishedOnCheckout,
} from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import {
  createCatalogStore,
  writeCatalogExport,
} from "../../infrastructure/persistence/repository_factory.ts";
import {
  DEFAULT_SYNC_TIMEOUT_MS,
  isCustomDatastoreConfig,
} from "../../domain/datastore/datastore_config.ts";
import { drainAllV3Owed } from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * six hours covers slow seeding and bulk recovery but rejects absurd values;
 * the env var is left uncapped as an operator knob.
 */
const SYNC_TIMEOUT_CLI_MAX_SECONDS = 21_600;

export function parseTimeoutFlag(raw: unknown): number {
  if (
    typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)
  ) {
    throw new UserError(
      `--timeout must be a positive integer (seconds); got ${String(raw)}`,
    );
  }
  if (raw <= 0) {
    throw new UserError(
      `--timeout must be greater than 0; got ${raw}`,
    );
  }
  if (raw > SYNC_TIMEOUT_CLI_MAX_SECONDS) {
    throw new UserError(
      `--timeout must be at most ${SYNC_TIMEOUT_CLI_MAX_SECONDS} seconds ` +
        `(6 hours); got ${raw}. For higher values, set the ` +
        `SWAMP_DATASTORE_SYNC_TIMEOUT_MS env var instead.`,
    );
  }
  return raw * 1000;
}

/**
 * only a person at a terminal reads a push without --yes as a preview; a
 * script's push publishes, under the behavior locks as --yes does
 */
export function publishesRecordedVersions(
  mode: "push" | "pull" | "sync" | "hydrate",
  confirm: boolean,
  interactive: boolean,
): boolean {
  return mode === "sync" || (mode === "push" && (confirm || !interactive));
}

/**
 * a script's push that published what earlier runs left completes as --yes
 * does, so its output reports what it wrote instead of a preview
 */
export function pushConfirmed(
  confirm: boolean,
  interactive: boolean,
  recorded:
    | { published: number; dropped: number; runsSettled?: number }
    | undefined,
): boolean {
  if (confirm) return true;
  if (interactive || recorded === undefined) return false;
  return recorded.published + recorded.dropped +
      (recorded.runsSettled ?? 0) > 0;
}

/**
 * an interactive push without --yes may push at once when there is nothing to
 * preview, and would send the recorded versions without their check
 */
export function recordedVersionsPendingRefusal(
  pending: { recordedVersions: number; abandonedRuns: number },
): UserError | undefined {
  if (pending.recordedVersions === 0 && pending.abandonedRuns === 0) {
    return undefined;
  }
  return new UserError(
    `Earlier runs on this checkout left data unpublished ` +
      `(${pending.recordedVersions} recorded version(s), ` +
      `${pending.abandonedRuns} interrupted run(s)), which must be published ` +
      "under their behavior locks before this checkout pushes. A preview " +
      "changes nothing, so run 'swamp datastore sync --push --yes' to " +
      "publish them and push.",
    "datastore_recorded_versions_pending",
  );
}

/**
 * the sync's push would send what is still recorded without the check that
 * another run wrote the same version number first
 */
export function recordedVersionsRefusal(
  outcome: Pick<
    RecordedVersionsOutcome,
    "published" | "dropped" | "left" | "leftBehaviors" | "runsLeft"
  >,
): UserError | undefined {
  const runsLeft = outcome.runsLeft ?? 0;
  if (outcome.left === 0 && runsLeft === 0) return undefined;
  const behaviors = outcome.leftBehaviors?.length
    ? ` (${outcome.leftBehaviors.join(", ")})`
    : "";
  const settled = outcome.published + outcome.dropped > 0
    ? ` ${outcome.published} were published and ${outcome.dropped} dropped first.`
    : "";
  const what = runsLeft > 0
    ? `${outcome.left} data version(s) and ${runsLeft} interrupted run(s)`
    : `${outcome.left} data version(s)`;
  return new UserError(
    `${what} earlier runs on this checkout left ` +
      `unpublished could not be published under their behavior locks` +
      `${behaviors}, so this sync did not push: it would send them without ` +
      `checking that another run wrote the same version first.${settled} ` +
      "Once no run holds those behaviors and the datastore is reachable, run " +
      "'swamp datastore sync' again, adding --timeout <seconds> if their " +
      "push timed out.",
    "datastore_recorded_versions_unpublished",
  );
}

export const datastoreSyncCommand = new Command()
  .description("Sync local cache with S3 datastore")
  .example("Full sync", "swamp datastore sync")
  .example("Pull only", "swamp datastore sync --pull")
  .example("Push only", "swamp datastore sync --push")
  .example("Large one-off sync", "swamp datastore sync --timeout 1800")
  .example(
    "Write every file a v3 checkout is owed",
    "swamp datastore sync --hydrate",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option("--pull", "Pull-only mode (fetch all remote data to local cache)")
  .option("--push", "Push-only mode (upload all local cache data to S3)")
  .option(
    "--hydrate",
    "Write every file this format 3 (v3) checkout is owed, so tools reading " +
      ".swamp/ directly see them all",
    { conflicts: ["pull", "push"] },
  )
  .option(
    "-y, --yes",
    "Skip the push preview and upload immediately",
  )
  .option(
    "--confirm",
    "Skip the push preview and upload immediately (alias for --yes)",
  )
  .option(
    "--timeout <seconds:integer>",
    "Override the per-direction sync timeout for this invocation (seconds, " +
      "max 21600). Wins over SWAMP_DATASTORE_SYNC_TIMEOUT_MS and per-datastore " +
      "config, and also bounds publishing data versions earlier runs left " +
      "unpublished. Preferred escape hatch for one-off large syncs.",
  )
  .action(async function (options: AnyOptions) {
    const cliCtx = createContext(options as GlobalOptions, [
      "datastore",
      "sync",
    ]);
    cliCtx.logger.debug("Executing datastore sync command");

    const syncTimeoutMsOverride = options.timeout != null
      ? parseTimeoutFlag(options.timeout)
      : undefined;

    const mode = options.hydrate
      ? "hydrate" as const
      : options.push
      ? "push" as const
      : options.pull
      ? "pull" as const
      : "sync" as const;

    // pull-only uses read-only init (no lock); a v3 datastore is never
    // sync-capable, so it is opened read-only and the refusal takes no writer
    // lease.
    const repoDirOption = resolveRepoDir(options.repoDir);
    const engine = await peekRepoDatastoreEngine(repoDirOption);
    const confirm = !!(options.yes || options.confirm);
    const interactive = isStdinTty();

    if (mode === "push" && !confirm && interactive) {
      const pending = recordedVersionsPendingRefusal(
        await unpublishedOnCheckout(repoDirOption),
      );
      if (pending) throw pending;
    }
    // before the global lock, which the behavior locks this takes wait on
    const recordedVersions = publishesRecordedVersions(
        mode,
        confirm,
        interactive,
      )
      ? await publishRecordedVersionsBeforeSync({
        repoDir: repoDirOption,
        outputMode: cliCtx.outputMode,
        ...(syncTimeoutMsOverride === undefined
          ? {}
          : { syncTimeoutMsOverride }),
      })
      : undefined;
    const refusal = recordedVersions &&
      recordedVersionsRefusal(recordedVersions);
    if (refusal) throw refusal;

    const { repoDir, datastoreResolver } =
      mode === "pull" || mode === "hydrate" || engine === "v3"
        ? await requireInitializedRepoReadOnly({
          repoDir: repoDirOption,
          outputMode: cliCtx.outputMode,
        })
        : await requireInitializedRepo({
          repoDir: repoDirOption,
          outputMode: cliCtx.outputMode,
          skipImplicitSync: true,
        });

    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    const deps = mode === "hydrate"
      ? createDatastoreHydrateDeps(
        engine === "v3"
          ? async () =>
            await drainAllV3Owed(
              AbortSignal.timeout(
                syncTimeoutMsOverride ?? DEFAULT_SYNC_TIMEOUT_MS,
              ),
            )
          : undefined,
      )
      : await createDatastoreSyncDeps(repoDir, datastoreResolver, {
        syncTimeoutMsOverride,
      });
    const renderer = createDatastoreSyncRenderer(cliCtx.outputMode);
    await consumeStream(
      datastoreSync(ctx, deps, {
        mode,
        // only a push previews; --confirm also gates a sync's namespace move
        confirm: mode === "push"
          ? pushConfirmed(confirm, interactive, recordedVersions)
          : confirm,
        recordedVersions,
      }),
      renderer.handlers(),
    );

    if (renderer.previewOnly || mode === "hydrate") {
      return;
    }

    if (mode === "pull" || mode === "sync") {
      const catalogStore = createCatalogStore(repoDir, datastoreResolver);
      catalogStore.invalidate();
      catalogStore.close();
    }

    if (mode === "push" || mode === "sync") {
      const config = datastoreResolver.config();
      const ns = config.namespace;
      if (ns && isCustomDatastoreConfig(config) && config.cachePath) {
        const catalogStore = createCatalogStore(repoDir, datastoreResolver);
        try {
          const exportCount = await writeCatalogExport(
            catalogStore,
            config.cachePath,
            ns,
          );
          await datastoreTypeRegistry.ensureLoaded();
          await datastoreTypeRegistry.ensureTypeLoaded(config.type);
          const typeInfo = datastoreTypeRegistry.get(config.type);
          const provider = typeInfo?.createProvider?.(config.config);
          const syncService = provider?.createSyncService?.(
            repoDir,
            config.cachePath,
          );
          if (syncService) {
            await syncService.markDirty({
              relPath: `${ns}/.catalog-export.json`,
            });
            await syncService.pushChanged({ namespace: ns });
            cliCtx.logger.info(
              "Exported catalog ({count} row(s)) for namespace {namespace}",
              { count: exportCount, namespace: ns },
            );
          }
        } catch (error) {
          cliCtx.logger.warn(
            "Catalog export failed (data push succeeded): {error}",
            {
              error: error instanceof Error ? error.message : String(error),
            },
          );
        } finally {
          catalogStore.close();
        }
      }
    }

    cliCtx.logger.debug("Datastore sync command completed");
  });
