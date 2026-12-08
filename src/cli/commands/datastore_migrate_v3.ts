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
import { join, resolve } from "@std/path";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  datastoreMigrateV3,
  type MigrateV3Action,
  type MigrateV3Deps,
} from "../../libswamp/datastores/migrate_v3.ts";
import { createDatastoreMigrateV3Renderer } from "../../presentation/renderers/datastore_migrate_v3.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { DATASTORE_FORMAT_MARKER_FILE } from "../../domain/datastore/datastore_format.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { resolveDatastoreConfig } from "../resolve_datastore.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import {
  bucketLocatorOf,
  type BucketReadDeps,
  type BucketRevertDeps,
  type BucketSourceIdentity,
  cutOverMigration,
  MigrationRefusedError,
  type MigrationSetup,
  readMigrationRun,
  rehearseBucketMigration,
  rehearseMigration,
  revertMigration,
} from "../../infrastructure/datastore_v3/migration/migration_runner.ts";
import type { CustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { missingMigrationReadMembers } from "../../domain/datastore/datastore_sync_service.ts";
import { resolveCustomProvider } from "../../infrastructure/persistence/datastore_global_lock.ts";
import { ensureDir } from "@std/fs";
import { createHash } from "node:crypto";
import { verifySwitchedMigration } from "../../infrastructure/datastore_v3/migration/migration_post_verify.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * read from .swamp.yaml alone: opening the repository would take v2 locks and
 * sync, and the cut-over must be the only writer
 */
async function migrationSetup(
  repoDir: string,
  runId: string,
  target: string | undefined,
  fullRead = false,
): Promise<MigrationSetup> {
  if (Deno.env.get("SWAMP_DATASTORE")) {
    throw new UserError(
      "SWAMP_DATASTORE is set, and it overrides .swamp.yaml, so the switch would not take effect. Unset it and run the command again.",
    );
  }
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  if (marker === null) {
    throw markErrorPaths(
      new UserError(`${repoDir} is not a swamp repository.`),
      [repoDir],
    );
  }
  const config = await resolveDatastoreConfig(marker, undefined, repoDir);
  if (isCustomDatastoreConfig(config)) {
    if (config.directories || config.exclude) {
      throw new UserError(
        "migrate-v3 does not move a datastore with directories or exclude set.",
      );
    }
    const bucket = await bucketContext(repoDir, config);
    await refuseOtherNamespaces(bucket, config);
    return {
      repoDir,
      v2Root: config.datastorePath,
      layout: "bucket",
      targetPath: target === undefined ? "" : resolve(repoDir, target),
      runId,
      source: {
        kind: "bucket",
        identity: bucket.identity,
        read: fullRead ? "full-read" : "cache",
        cacheRoot: bucket.cacheRoot,
      },
    };
  }
  if (config.format === 3) {
    throw new UserError("This repository's datastore is already v3.");
  }
  if (config.namespace || config.directories || config.exclude) {
    throw new UserError(
      "migrate-v3 does not move a datastore with a namespace, directories or exclude set.",
    );
  }
  const v2Root = resolve(repoDir, config.path);
  try {
    const marker = JSON.parse(
      await Deno.readTextFile(join(v2Root, DATASTORE_FORMAT_MARKER_FILE)),
    ) as { format?: number };
    if (marker.format === 3) {
      throw markErrorPaths(
        new UserError(`${v2Root} is already a v3 datastore.`),
        [v2Root],
      );
    }
  } catch (error) {
    if (error instanceof UserError) throw error;
  }
  return {
    repoDir,
    v2Root,
    layout: v2Root === resolve(swampPath(repoDir)) ? "checkout" : "external",
    targetPath: target === undefined ? "" : resolve(repoDir, target),
    runId,
  };
}

interface BucketContext {
  readonly service: BucketReadDeps["service"];
  readonly markerStore: BucketRevertDeps["markerStore"];
  readonly identity: BucketSourceIdentity;
  readonly cacheRoot: string;
  readonly listNamespaces: (path: string) => Promise<string[]>;
  readonly provider: BucketRevertDeps["provider"];
  readonly repoDir: string;
  readonly datastorePath: string;
}

/** the provider pieces a bucket migration reads through, or why it can't */
async function bucketContext(
  repoDir: string,
  config: CustomDatastoreConfig,
): Promise<BucketContext> {
  const provider = await resolveCustomProvider(config);
  const store = provider.datastoreControlPlaneStore?.() as
    | Partial<BucketRevertDeps["markerStore"]>
    | undefined;
  const lacks = [
    ...(typeof provider.createSyncService !== "function"
      ? ["createSyncService"]
      : []),
    ...(typeof provider.listNamespaces !== "function"
      ? ["listNamespaces"]
      : []),
    ...(store === undefined || typeof store.put !== "function" ||
        typeof store.delete !== "function" || typeof store.list !== "function"
      ? ["a writable datastoreControlPlaneStore"]
      : []),
  ];
  const cacheRoot = config.cachePath ??
    join(swampPath(repoDir), "datastore-cache");
  let service: BucketReadDeps["service"] | undefined;
  if (typeof provider.createSyncService === "function") {
    await ensureDir(cacheRoot);
    service = provider.createSyncService(repoDir, cacheRoot);
    for (const member of missingMigrationReadMembers(service)) {
      lacks.push(member);
    }
  }
  if (lacks.length > 0) {
    throw new UserError(
      `migrate-v3 can't read the ${config.type} datastore: its extension lacks ${
        lacks.join(", ")
      }. Update the extension and run the command again.`,
    );
  }
  const locator = bucketLocatorOf(config.config);
  if (locator === undefined) {
    throw new UserError(
      `migrate-v3 tells one bucket from another by the datastore config's bucket, and this ${config.type} config has none. Nothing was changed.`,
    );
  }
  const markerStore = store as BucketRevertDeps["markerStore"];
  const lineage = (await markerStore.list("lineage/")).sort();
  return {
    service: service!,
    markerStore,
    identity: {
      datastoreType: config.type,
      ...(config.namespace ? { namespace: config.namespace } : {}),
      datastorePath: config.datastorePath,
      locator,
      ...(lineage.length > 0
        ? {
          lineageSha256: createHash("sha256").update(lineage.join("\n"))
            .digest("hex"),
        }
        : {}),
    },
    cacheRoot,
    listNamespaces: (path) => provider.listNamespaces!(path),
    provider,
    repoDir,
    datastorePath: config.datastorePath,
  };
}

/** the freeze and the moved marker cover the whole datastore, so one namespace at most */
async function refuseOtherNamespaces(
  bucket: BucketContext,
  config: CustomDatastoreConfig,
): Promise<void> {
  const others = (await bucket.listNamespaces(config.datastorePath))
    .filter((ns) => ns !== config.namespace).sort();
  if (others.length > 0) {
    throw markErrorPaths(
      new UserError(
        `migrate-v3 moves a datastore holding one namespace at most, and ${config.datastorePath} also holds ${
          others.join(", ")
        }. Nothing was changed.`,
      ),
      [config.datastorePath],
    );
  }
  if (config.namespace) await refuseRootData(bucket, config.namespace);
}

/** the root's own v2 data would be left behind by a namespace's migration */
async function refuseRootData(
  bucket: BucketContext,
  namespace: string,
): Promise<void> {
  // a service of its own each: a read may bind a service to the namespace it names
  const scratch = await Deno.makeTempDir({ prefix: "swamp-migrate-root-" });
  try {
    const serviceAt = () =>
      bucket.provider.createSyncService!(bucket.repoDir, scratch);
    const rootKeys = new Set<string>();
    const root = await serviceAt().readRemoteIndex!({});
    for await (const entry of root.entries) rootKeys.add(entry.objectKey);
    if (rootKeys.size === 0) return;
    // a namespace whose data has not moved keeps root keys of its own
    const own = await serviceAt().readRemoteIndex!({ namespace });
    for await (const entry of own.entries) rootKeys.delete(entry.objectKey);
    if (rootKeys.size > 0) {
      throw new UserError(
        `migrate-v3 moves namespace ${namespace}, but the bucket's root also holds ${rootKeys.size} v2 objects of its own, which it would leave behind. Nothing was changed.`,
      );
    }
  } finally {
    await Deno.remove(scratch, { recursive: true }).catch(() => {});
  }
}

/** the repository's custom datastore config, for a command that needs its provider */
async function customConfigOf(repoDir: string): Promise<CustomDatastoreConfig> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  const config = marker === null
    ? undefined
    : await resolveDatastoreConfig(marker, undefined, repoDir);
  if (config === undefined || !isCustomDatastoreConfig(config)) {
    throw new UserError(
      "This migration run froze a bucket datastore, but the repository's datastore is no longer one; point it back at that datastore and run the command again.",
    );
  }
  return config;
}

export interface MigrateV3Seams {
  /** stands in for the other-swamp process scan of cutover and revert */
  readonly scan?: NonNullable<Parameters<typeof cutOverMigration>[1]["scan"]>;
}

function migrateCommand(action: MigrateV3Action, seams: MigrateV3Seams) {
  const description = {
    rehearse:
      "Build and verify a full v3 copy of the v2 datastore while v2 keeps serving; repeat to bring it up to date",
    cutover:
      "Freeze v2, copy what changed since the rehearsal, verify, and switch the repository to v3",
    revert:
      "Switch the repository back to the v2 datastore it was cut over from",
    verify:
      "Check the live v3 datastore against v2 as it was frozen at the cut-over",
  }[action];
  let command = new Command()
    .name(action)
    .description(description)
    .option(
      "--run <id:string>",
      "Migration run id; a new run is needed after a revert",
      { default: "main" },
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    );
  if (action !== "revert" && action !== "verify") {
    command = command.option(
      "--target <dir:string>",
      "New, empty directory for the v3 datastore, on the same filesystem as its staging copy",
      { required: true },
    );
  }
  if (action === "rehearse") {
    command = command.option(
      "--full-read",
      "For a bucket datastore: read every object from the bucket instead of reusing the checkout's cache",
    );
  }
  if (action === "cutover") {
    command = command.option(
      "--accept-dropped-floors",
      "Cut over even though some deleted version numbers cannot be held back on v3, so a new version may reuse one",
    ).option(
      "--set-aside-empty",
      "Under the freeze, move v2 records whose every file is 0 bytes (writes that never finished) into the run's torn-aside folder; revert puts them back",
    );
  }
  return command
    .example(
      `${action[0].toUpperCase()}${action.slice(1)} the migration`,
      action === "revert" || action === "verify"
        ? `swamp datastore migrate-v3 ${action} --run main`
        : `swamp datastore migrate-v3 ${action} --target ../datastore-v3`,
    )
    .action(async function (options: AnyOptions) {
      const cliCtx = createContext(options as GlobalOptions, [
        "datastore",
        "migrate-v3",
        action,
      ]);
      const repoDir = resolve(resolveRepoDir(options.repoDir) ?? Deno.cwd());
      const runId = String(options.run);
      const setup = action === "revert" || action === "verify"
        ? undefined
        : await migrationSetup(
          repoDir,
          runId,
          options.target,
          options.fullRead === true,
        );
      let verdict: { ok: boolean; refusal: string[] } | undefined;
      const deps: MigrateV3Deps = {
        rehearse: async (signal) => {
          if (setup!.source !== undefined) {
            const bucket = await bucketContext(
              repoDir,
              await customConfigOf(repoDir),
            );
            const { bucketRead, ...report } = await rehearseBucketMigration(
              setup!,
              { service: bucket.service, source: setup!.source },
              { signal },
            );
            return {
              ...report,
              targetPath: setup!.targetPath,
              bucketRead: {
                trustedByVersion: bucketRead.trustedByVersion,
                trustedByMd5: bucketRead.trustedByMd5,
                fetched: bucketRead.fetched,
                droppedNoObject: bucketRead.droppedNoObject.length,
                droppedFromCache: bucketRead.droppedFromCache.length,
                indexDisagreements: bucketRead.indexDisagreements.length,
                controlPlaneFiles: bucketRead.controlPlaneFiles,
                mode: bucketRead.mode,
              },
            };
          }
          const report = await rehearseMigration(setup!, { signal });
          return { ...report, targetPath: setup!.targetPath };
        },
        cutover: (signal) =>
          cutOverMigration(setup!, {
            signal,
            ...(seams.scan !== undefined ? { scan: seams.scan } : {}),
            acceptDroppedFloors: options.acceptDroppedFloors === true,
            setAsideEmpty: options.setAsideEmpty === true,
          }),
        verify: async (signal) => {
          const result = await verifySwitchedMigration(repoDir, runId, signal);
          verdict = {
            ok: result.ok,
            refusal: result.mismatches.map((m) =>
              `${m.check}: ${m.detail}${
                m.path ?? m.key ? ` (${m.path ?? m.key})` : ""
              }`
            ),
          };
          return {
            runId,
            targetPath: result.targetPath,
            ok: result.ok,
            mismatches: result.mismatches,
            unlisted: result.unlisted,
            notes: result.notes,
            checked: result.checked,
            durationsMs: result.durationsMs,
            ...(result.switchCursor === undefined
              ? {}
              : { switchCursor: result.switchCursor }),
            commitsAfterSwitch: result.commitsAfterSwitch,
          };
        },
        revert: async () => {
          const run = await readMigrationRun(repoDir, runId);
          let bucket: BucketRevertDeps | undefined;
          if (run?.source?.kind === "bucket") {
            const current = await bucketContext(
              repoDir,
              await customConfigOf(repoDir),
            );
            bucket = {
              markerStore: current.markerStore,
              identity: current.identity,
              provider: current.provider,
              datastorePath: current.datastorePath,
            };
          }
          const report = await revertMigration(repoDir, runId, {
            ...(seams.scan !== undefined ? { scan: seams.scan } : {}),
            ...(bucket !== undefined ? { bucket } : {}),
          });
          return {
            runId: report.runId,
            restored: report.restored.length,
            ...(report.v3SetAside !== undefined
              ? { v3SetAside: report.v3SetAside }
              : {}),
            ...(report.commitsAfterSwitch !== undefined
              ? { commitsAfterSwitch: report.commitsAfterSwitch }
              : {}),
            ...(report.finishedCutover ? { finishedCutover: true } : {}),
          };
        },
      };
      // a signal aborts the run, and a cut-over past its first change rolls
      // back before it exits; later signals wait for that, never force an exit
      const abort = new AbortController();
      const shutdown = registerShutdownHandler({
        handler: () => abort.abort(),
        forceExitOnRepeat: false,
      });
      const ctx = createLibSwampContext({
        logger: cliCtx.logger,
        signal: abort.signal,
      });
      try {
        await consumeStream(
          datastoreMigrateV3(ctx, deps, {
            action,
            runId,
            v2Root: setup?.v2Root ?? swampPath(repoDir),
            ...(setup !== undefined ? { targetPath: setup.targetPath } : {}),
            ...(setup?.layout === "external" ? { external: true } : {}),
          }),
          createDatastoreMigrateV3Renderer(cliCtx.outputMode).handlers(),
        );
      } finally {
        shutdown.dispose();
      }
      if (verdict !== undefined && !verdict.ok) {
        throw new MigrationRefusedError(
          `The live v3 datastore does not hold what v2 held at the freeze (${verdict.refusal.length} mismatches).`,
          verdict.refusal,
        );
      }
    });
}

export function createDatastoreMigrateV3Command(seams: MigrateV3Seams = {}) {
  return new Command()
    .name("migrate-v3")
    .description(
      "Move a filesystem v2 datastore to v3 with its full history: rehearse, then cut over in a short write freeze, and revert if needed",
    )
    .action(function () {
      this.showHelp();
    })
    .command("rehearse", migrateCommand("rehearse", seams))
    .command("cutover", migrateCommand("cutover", seams))
    .command("revert", migrateCommand("revert", seams))
    .command("verify", migrateCommand("verify", seams));
}

export const datastoreMigrateV3Command = createDatastoreMigrateV3Command();
