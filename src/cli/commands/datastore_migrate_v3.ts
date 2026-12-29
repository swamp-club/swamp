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
  bucketCutoverNextSteps,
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
import {
  SERVED_DATASTORE_MOVE_CODE,
  SERVED_DATASTORE_MOVE_REFUSAL,
} from "../../domain/datastore/served_datastore_move.ts";
import {
  isCustomDatastoreConfig,
  resolveSyncTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import { parseTimeoutFlag } from "./datastore_sync.ts";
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
  runDirOf,
} from "../../infrastructure/datastore_v3/migration/migration_runner.ts";
import type { CustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { missingMigrationReadMembers } from "../../domain/datastore/datastore_sync_service.ts";
import {
  DEFAULT_DATASTORE_SUBDIRS,
  isDefaultDatastoreDirectories,
} from "../../domain/datastore/datastore_config.ts";
import {
  type DataReadGap,
  dataReadGaps,
} from "../../domain/access/data_read_gaps.ts";
import {
  type Grant,
  GRANT_MODEL_TYPE,
  GrantSchema,
} from "../../domain/models/access/grant_model.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";

import {
  migrationLocatorOf,
  migrationTargetConfig,
} from "../../infrastructure/datastore_v3/migration/migration_locator.ts";
import { resolveCustomProvider } from "../../infrastructure/persistence/datastore_global_lock.ts";
import { ensureDir } from "@std/fs";
import { scopedSwampScan } from "../migrate_v3_process_scope.ts";
import { verifySwitchedMigration } from "../../infrastructure/datastore_v3/migration/migration_post_verify.ts";
import {
  bucketCutOver,
  type BucketSwitchDeps,
  finishMigration,
} from "../../infrastructure/datastore_v3/migration/bucket_switch.ts";
import type { seedV3BucketDatastore } from "../../infrastructure/datastore_v3/migration/v3_bucket_seed.ts";
import { loadedDatastoreExtension } from "../../infrastructure/persistence/datastore_extension_version.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import {
  describeProcesses,
} from "../../infrastructure/datastore_v3/migration/v2_freeze.ts";

const logger = getSwampLogger(["datastore", "migrate-v3"]);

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
): Promise<
  { setup: MigrationSetup; bucket?: BucketContext; rootIndexAbsent?: boolean }
> {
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
  if (config.format === 3) {
    throw new UserError("This repository's datastore is already v3.");
  }
  // setup writes the default list out, so a list equal to one is no custom set
  const customDirs = !isDefaultDatastoreDirectories(config.directories) ||
    (config.exclude !== undefined && config.exclude.length > 0);
  // an older default list kept some subdirs in the checkout, not the datastore,
  // so it is safe only where the two are the same place
  const refusePastDirs = () => {
    const missing = config.directories === undefined
      ? []
      : DEFAULT_DATASTORE_SUBDIRS.filter((dir) =>
        !config.directories!.includes(dir)
      );
    if (missing.length === 0) return;
    throw markErrorPaths(
      new UserError(
        `This datastore's directories list is an older default that keeps ${
          missing.join(", ")
        } in the checkout's .swamp rather than the datastore, so migrate-v3 would not move them. Nothing was changed.`,
      ),
      [swampPath(repoDir)],
    );
  };
  if (isCustomDatastoreConfig(config)) {
    if (customDirs) {
      throw new UserError(
        "migrate-v3 does not move a datastore with directories or exclude set. Nothing was changed.",
      );
    }
    refusePastDirs();
    const bucket = await bucketContext(repoDir, config);
    const { rootIndexAbsent } = await refuseOtherNamespaces(bucket, config);
    return {
      bucket,
      ...(rootIndexAbsent ? { rootIndexAbsent } : {}),
      setup: {
        repoDir,
        v2Root: config.datastorePath,
        layout: "bucket",
        // a bucket's build is staged in the run unless the operator names a place
        targetPath: target === undefined
          ? join(runDirOf(repoDir, runId), "target")
          : resolve(repoDir, target),
        runId,
        source: {
          kind: "bucket",
          identity: bucket.identity,
          read: fullRead ? "full-read" : "cache",
          cacheRoot: bucket.cacheRoot,
        },
      },
    };
  }
  if (fullRead) {
    throw new UserError(
      "--full-read reads a bucket datastore in full; this repository's datastore is a filesystem one. Nothing was changed.",
    );
  }
  if (config.namespace || customDirs) {
    throw new UserError(
      "migrate-v3 does not move a datastore with a namespace, directories or exclude set.",
    );
  }
  const v2Root = resolve(repoDir, config.path);
  const real = (path: string) => Deno.realPath(path).catch(() => path);
  if ((await real(v2Root)) !== (await real(resolve(swampPath(repoDir))))) {
    refusePastDirs();
  }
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
    setup: {
      repoDir,
      v2Root,
      layout: v2Root === resolve(swampPath(repoDir)) ? "checkout" : "external",
      targetPath: resolve(repoDir, requiredTarget(target)),
      runId,
    },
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
  const place = migrationLocatorOf(provider, config.type);
  if (locator === undefined && place === undefined) {
    throw new UserError(
      `migrate-v3 can't tell where the ${config.type} datastore keeps its data: its config names no bucket (an S3 or GCS datastore needs one in .swamp.yaml), and its extension declares no migrationLocator() (another extension needs an update that does). Nothing was changed.`,
    );
  }
  const markerStore = store as BucketRevertDeps["markerStore"];
  return {
    service: service!,
    markerStore,
    identity: {
      datastoreType: config.type,
      ...(config.namespace ? { namespace: config.namespace } : {}),
      datastorePath: config.datastorePath,
      ...(locator !== undefined ? { locator } : {}),
      ...(place !== undefined ? { place } : {}),
    },
    cacheRoot,
    listNamespaces: (path) => provider.listNamespaces!(path),
    provider,
    repoDir,
    datastorePath: config.datastorePath,
  };
}

/**
 * the --to pairs with --to-prefix and --to-bucket folded in; undefined when
 * none was given
 */
function migrationToOf(
  options: AnyOptions,
): Record<string, string> | undefined {
  const to: Record<string, string> = Object.create(null);
  const put = (key: string, value: string, given: string) => {
    if (key === "" || Object.hasOwn(to, key)) {
      throw new UserError(
        `${given} ${
          key === "" ? "names no key" : `names ${key} twice`
        }. Nothing was changed.`,
      );
    }
    to[key] = value;
  };
  for (const pair of (options.to ?? []) as unknown[]) {
    const text = String(pair);
    const at = text.indexOf("=");
    if (at < 0) {
      throw new UserError(
        `--to takes key=value, not ${text}. Nothing was changed.`,
      );
    }
    put(text.slice(0, at), text.slice(at + 1), "--to");
  }
  if (options.toPrefix !== undefined) {
    put("prefix", String(options.toPrefix), "--to-prefix with --to");
  }
  if (options.toBucket !== undefined) {
    put("bucket", String(options.toBucket), "--to-bucket with --to");
  }
  return Object.keys(to).length === 0 ? undefined : to;
}

const GRANT_WARNINGS_FILE = "grant-warnings.json";

/**
 * read from v2's grants before the freeze and never applied; undefined when
 * they could not be read, which is said rather than reported as no gaps
 */
export async function grantWarningsBeforeCutover(
  repoDir: string,
  openRepo: typeof requireInitializedRepoReadOnly =
    requireInitializedRepoReadOnly,
): Promise<DataReadGap[] | undefined> {
  let catalog: { close(): void } | undefined;
  try {
    const { repoContext } = await openRepo({
      repoDir,
      outputMode: "json",
    });
    // the catalog lives under .swamp/data, which the cut-over renames: on
    // Windows an open handle there refuses the rename
    catalog = repoContext.catalogStore;
    await modelRegistry.ensureLoaded();
    const grants: Grant[] = [];
    for (
      const type of [
        GRANT_MODEL_TYPE.normalized,
        `@${GRANT_MODEL_TYPE.normalized}`,
      ]
    ) {
      const records = await repoContext.dataQueryService.query(
        `modelType == "${type}"`,
        { loadAttributes: true },
      );
      for (const record of records) {
        const parsed = GrantSchema.safeParse(
          (record as { attributes?: unknown }).attributes,
        );
        if (parsed.success) grants.push(parsed.data);
      }
    }
    return dataReadGaps(grants);
  } catch (error) {
    logger
      .warn`Could not read the grants to check which subjects need a data read grant on v3, so none are listed: ${
      error instanceof Error ? error.message : String(error)
    }. Check them with swamp access grant list.`;
    return undefined;
  } finally {
    catalog?.close();
  }
}

/** kept for finish once the cut-over is made; an unread check keeps an earlier one */
async function keepGrantWarnings(
  repoDir: string,
  runId: string,
  gaps: DataReadGap[] | undefined,
): Promise<DataReadGap[]> {
  if (gaps === undefined) return await savedGrantWarnings(repoDir, runId);
  // the cut-over is already made: an advisory list that cannot be kept is not a failure
  try {
    await Deno.writeTextFile(
      join(runDirOf(repoDir, runId), GRANT_WARNINGS_FILE),
      JSON.stringify(gaps),
    );
  } catch (error) {
    logger
      .warn`Could not keep the data-read grant warnings for finish, which will not list them again: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  return gaps;
}

async function savedGrantWarnings(
  repoDir: string,
  runId: string,
): Promise<DataReadGap[]> {
  try {
    return JSON.parse(
      await Deno.readTextFile(
        join(runDirOf(repoDir, runId), GRANT_WARNINGS_FILE),
      ),
    ) as DataReadGap[];
  } catch {
    return [];
  }
}

/** the freeze and the moved marker cover the whole datastore, so one namespace at most */
async function refuseOtherNamespaces(
  bucket: BucketContext,
  config: CustomDatastoreConfig,
  migrationNonce?: string,
): Promise<{ rootIndexAbsent: boolean }> {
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
  return {
    rootIndexAbsent: config.namespace
      ? await refuseRootData(bucket, config.namespace, migrationNonce)
      : false,
  };
}

/**
 * the root's own v2 data would be left behind by a namespace's migration;
 * true when the root has no index, so no v2 root data, said in the report
 */
async function refuseRootData(
  bucket: BucketContext,
  namespace: string,
  migrationNonce?: string,
): Promise<boolean> {
  const own = migrationNonce === undefined ? {} : { migrationNonce };
  // a service of its own each: a read may bind a service to the namespace it names
  const scratch = await Deno.makeTempDir({ prefix: "swamp-migrate-root-" });
  try {
    const serviceAt = () =>
      bucket.provider.createSyncService!(bucket.repoDir, scratch);
    const rootKeys = new Set<string>();
    let root: Awaited<
      ReturnType<NonNullable<typeof bucket.service.readRemoteIndex>>
    >;
    try {
      root = await serviceAt().readRemoteIndex!({ ...own });
    } catch (error) {
      // v2 reads root data only through a root index, which every root push
      // publishes; a provider listing the namespace's objects there says absent
      if ((error as { code?: unknown })?.code !== "index_absent") throw error;
      const held = await serviceAt().readRemoteIndex!({ namespace, ...own });
      for await (const _ of held.entries) break;
      return true;
    }
    for await (const entry of root.entries) rootKeys.add(entry.objectKey);
    if (rootKeys.size === 0) return false;
    // a namespace whose data has not moved keeps root keys of its own
    const held = await serviceAt().readRemoteIndex!({ namespace, ...own });
    for await (const entry of held.entries) rootKeys.delete(entry.objectKey);
    if (rootKeys.size > 0) {
      throw new UserError(
        `migrate-v3 moves namespace ${namespace}, but the bucket's root also holds ${rootKeys.size} v2 objects of its own, which it would leave behind. Nothing was changed.`,
      );
    }
    return false;
  } finally {
    await Deno.remove(scratch, { recursive: true }).catch(() => {});
  }
}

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

function requiredTarget(target: string | undefined): string {
  if (target === undefined) {
    throw new UserError(
      "A filesystem datastore's migration needs --target: a new, empty directory for v3.",
    );
  }
  return target;
}

/** the v2 bucket config a switch replaced, resolved as the repository resolved it then */
async function previousBucketConfigOf(
  repoDir: string,
  previous: unknown,
): Promise<CustomDatastoreConfig> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  if (marker === null || previous === null || previous === undefined) {
    throw new UserError(
      "This migration run's v2 datastore config is not recorded, so v2 can't be reached. Nothing was changed.",
    );
  }
  const config = await resolveDatastoreConfig(
    { ...marker, datastore: previous as typeof marker.datastore },
    undefined,
    repoDir,
  );
  if (!isCustomDatastoreConfig(config)) {
    throw new UserError(
      "This migration run's recorded v2 datastore is not a bucket one. Nothing was changed.",
    );
  }
  return config;
}

export interface MigrateV3Seams {
  /** stands in for the other-swamp process scan of cutover and revert */
  readonly scan?: NonNullable<Parameters<typeof cutOverMigration>[1]["scan"]>;
  /** stand in for the Litestream-backed seed and restore, and the pulled extension */
  readonly seedForTesting?: typeof seedV3BucketDatastore;
  readonly inspectV3ForTesting?: (
    cursor: number,
  ) => ReturnType<BucketSwitchDeps["inspectV3"]>;
  readonly extensionForTesting?: { name: string; version: string };
  /** the platform v3 must be hostable on, for tests of cut-over logic on any OS */
  readonly platformForTesting?: { readonly os: string; readonly arch: string };
  /** the filesystem type a walk reads, so tests spawn no mount-table read */
  readonly filesystemTypeOf?: (path: string) => Promise<string | undefined>;
}

function migrateCommand(action: MigrateV3Action, seams: MigrateV3Seams) {
  const description = {
    rehearse:
      "Build and verify a full v3 copy of the v2 datastore while v2 keeps serving; repeat to bring it up to date",
    cutover:
      "Freeze v2, copy what changed since the rehearsal, verify, and switch the repository to v3",
    revert:
      "Switch the repository back to the v2 datastore it was cut over from\n\nA filesystem run reverts even after v3 has commits of its own: they stay in the v3 directory and are listed in the run's left-in-v3.json.",
    verify:
      "Check the live v3 datastore against v2 as it was frozen at the cut-over",
    finish:
      "For a bucket datastore: check v2 for writes since the freeze and complete the migration, or switch back when v3 holds nothing of its own",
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
    )
    // accepted only to refuse it with the way out, not as an unknown option
    .option("--server <url:string>", "Not supported", { hidden: true });
  if (action !== "revert" && action !== "verify" && action !== "finish") {
    command = command.option(
      "--target <dir:string>",
      "For a filesystem datastore: a new, empty directory for v3, on the same filesystem as its staging copy (required). For a bucket datastore: where the build is staged (default: inside the run)",
    );
  }
  if (action === "revert") {
    command = command.option(
      "--discard-v3-commits",
      "For a switched bucket or extension datastore: go back to v2 even though v3 holds commits of its own, which stay in v3. A filesystem revert needs no flag",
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
    ).option(
      "--to <pair:string>",
      "Where an extension datastore's v3 is published, as key=value pairs the extension names: for S3 or GCS prefix=<prefix> (and bucket=<name> for a new bucket), for MongoDB namespace=<name>. Repeat for more keys",
      { collect: true },
    ).option(
      "--to-prefix <prefix:string>",
      "For a bucket datastore: the prefix the v3 datastore is published to, beside v2's own (the same as --to prefix=<prefix>)",
    ).option(
      "--timeout <seconds:integer>",
      "For a bucket or extension datastore: how long the first v3 image may take to upload (seconds, max 21600). Wins over SWAMP_DATASTORE_SYNC_TIMEOUT_MS and the datastore's syncTimeoutMs; the default is 300",
    ).option(
      "--to-bucket <name:string>",
      "For a bucket datastore: publish v3 to this bucket instead of v2's own (the same as --to bucket=<name>; required when v2 has no prefix)",
    );
  }
  return command
    .example(
      `${action[0].toUpperCase()}${action.slice(1)} the migration`,
      action === "revert" || action === "verify" || action === "finish"
        ? `swamp datastore migrate-v3 ${action} --run main`
        : `swamp datastore migrate-v3 ${action} --target ../datastore-v3`,
    )
    .action(async function (options: AnyOptions) {
      const cliCtx = createContext(options as GlobalOptions, [
        "datastore",
        "migrate-v3",
        action,
      ]);
      // a serve's datastore moves only where its repository is, with serve
      // stopped; a serverAddress or SWAMP_SERVE_URL is no refusal, since the
      // serve's own checkout carries it too
      if (options.server !== undefined) {
        throw new UserError(
          SERVED_DATASTORE_MOVE_REFUSAL,
          SERVED_DATASTORE_MOVE_CODE,
        );
      }
      const repoDir = resolve(resolveRepoDir(options.repoDir) ?? Deno.cwd());
      const runId = String(options.run);
      const prepared =
        action === "revert" || action === "verify" || action === "finish"
          ? undefined
          : await migrationSetup(
            repoDir,
            runId,
            options.target,
            options.fullRead === true,
          );
      const setup = prepared?.setup;
      let verdict: { ok: boolean; refusal: string[] } | undefined;
      let finishReverted = false;
      // only processes that can write this repo's datastores stop a step
      const scan = seams.scan ?? scopedSwampScan(repoDir, runId);
      const deps: MigrateV3Deps = {
        rehearse: async (signal) => {
          const bucket = prepared?.bucket;
          if (setup!.source !== undefined && bucket !== undefined) {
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
                missingNotMoved: bucketRead.missingNotMoved,
                ...(prepared?.rootIndexAbsent
                  ? { rootIndexAbsent: true as const }
                  : {}),
                indexDisagreements: bucketRead.indexDisagreements.length,
                controlPlaneFiles: bucketRead.controlPlaneFiles,
                mode: bucketRead.mode,
              },
            };
          }
          const report = await rehearseMigration(setup!, {
            signal,
            ...(seams.filesystemTypeOf !== undefined
              ? { filesystemTypeOf: seams.filesystemTypeOf }
              : {}),
          });
          return { ...report, targetPath: setup!.targetPath };
        },
        cutover: async (signal) => {
          const bucket = prepared?.bucket;
          const to = migrationToOf(options);
          if (setup!.source !== undefined && bucket !== undefined) {
            if (to === undefined) {
              throw new UserError(
                "An extension datastore's cut-over needs --to: where v3 is published (for a bucket, --to prefix=<prefix>). Nothing was changed.",
              );
            }
          } else if (to !== undefined) {
            throw new UserError(
              "--to, --to-prefix and --to-bucket are for an extension datastore; this repository's datastore is a filesystem one. Nothing was changed.",
            );
          }
          if (
            options.timeout !== undefined &&
            (setup!.source === undefined || bucket === undefined)
          ) {
            throw new UserError(
              "--timeout is for a bucket or extension datastore, whose first v3 image is uploaded; this repository's datastore is a filesystem one. Nothing was changed.",
            );
          }
          const timeoutMs = options.timeout !== undefined
            ? parseTimeoutFlag(options.timeout)
            : undefined;
          const grantWarnings = await grantWarningsBeforeCutover(repoDir);
          if (setup!.source !== undefined && bucket !== undefined && to) {
            const config = await customConfigOf(repoDir);
            const v3Provider = await resolveCustomProvider(
              migrationTargetConfig(config, to, bucket.provider),
            );
            const extension = seams.extensionForTesting ??
              loadedDatastoreExtension(repoDir, config.type);
            const report = await bucketCutOver(
              setup!,
              {
                service: bucket.service,
                source: setup!.source,
                provider: bucket.provider,
                datastorePath: bucket.datastorePath,
                markerStore: bucket.markerStore,
                extension: {
                  ...(extension?.name !== undefined
                    ? { name: extension.name }
                    : {}),
                  ...(extension?.version !== undefined
                    ? { version: extension.version }
                    : {}),
                },
                writtenBy: `swamp ${VERSION}`,
                acceptDroppedFloors: options.acceptDroppedFloors === true,
                scanProcesses: scan,
              },
              {
                context: {
                  repoDir,
                  runId,
                  source: config,
                  v2: {
                    provider: bucket.provider,
                    datastorePath: bucket.datastorePath,
                    markerStore: bucket.markerStore,
                  },
                  service: bucket.service,
                },
                to,
                v3Provider,
                recheckScope: async (nonce) => {
                  await refuseOtherNamespaces(bucket, config, nonce);
                },
                syncTimeoutMs: resolveSyncTimeoutMs(config, timeoutMs),
                ...(seams.seedForTesting !== undefined
                  ? { seedForTesting: seams.seedForTesting }
                  : {}),
                ...(seams.platformForTesting !== undefined
                  ? { platform: seams.platformForTesting }
                  : {}),
              },
              { signal },
            );
            return {
              runId,
              targetPath: report.movedTo,
              counts: { moved: {}, excluded: {} },
              excluded: [],
              versions: report.commits,
              records: 0,
              changedSinceRehearsal: 0,
              freezeMs: report.freezeMs,
              bucket: {
                seedId: report.seedId,
                movedTo: report.movedTo,
                commits: report.commits,
                cursor: report.cursor,
                locksKept: report.locksKept,
                warnings: report.warnings,
                nextSteps: bucketCutoverNextSteps(runId),
              },
              damage: report.damage,
              ...(report.build !== undefined ? { build: report.build } : {}),
              grantWarnings: await keepGrantWarnings(
                repoDir,
                runId,
                grantWarnings,
              ),
            };
          }
          const report = await cutOverMigration(setup!, {
            ...(seams.filesystemTypeOf !== undefined
              ? { filesystemTypeOf: seams.filesystemTypeOf }
              : {}),
            signal,
            scan,
            acceptDroppedFloors: options.acceptDroppedFloors === true,
            setAsideEmpty: options.setAsideEmpty === true,
          });
          return {
            ...report,
            grantWarnings: await keepGrantWarnings(
              repoDir,
              runId,
              grantWarnings,
            ),
          };
        },
        finish: async (signal) => {
          const run = await readMigrationRun(repoDir, runId);
          const switched = run?.bucket?.seedAndSwitch?.switch;
          const to = run?.bucket?.seedAndSwitch?.to;
          if (switched === undefined || to === undefined) {
            throw new MigrationRefusedError(
              `Migration run ${runId} has not switched a bucket datastore, so there is nothing to finish.`,
            );
          }
          const source = await previousBucketConfigOf(
            repoDir,
            switched.previousDatastore,
          );
          const current = await bucketContext(repoDir, source);
          const outcome = await finishMigration(
            {
              repoDir,
              runId,
              source,
              v2: {
                provider: current.provider,
                datastorePath: current.datastorePath,
                markerStore: current.markerStore,
              },
              service: current.service,
              say: () => {},
              signal,
              ...(seams.inspectV3ForTesting !== undefined
                ? { inspectV3ForTesting: seams.inspectV3ForTesting }
                : {}),
              refuseOtherProcesses: async () => {
                const others = await scan();
                if (others.length > 0) {
                  throw new MigrationRefusedError(
                    `v2 changed after the freeze, and other swamp processes are running, which could still write v3; stop them, then run finish again. Nothing was reverted: ${
                      describeProcesses(others)
                    }`,
                  );
                }
              },
            },
            await resolveCustomProvider(
              migrationTargetConfig(source, to, current.provider),
            ),
          );
          if (outcome.kind === "reverted") {
            finishReverted = true;
          }
          return outcome.kind === "finished"
            ? {
              runId,
              outcome: "finished" as const,
              cursor: outcome.cursor,
              lateWrites: [],
              grantWarnings: await savedGrantWarnings(repoDir, runId),
            }
            : {
              runId,
              outcome: "reverted" as const,
              lateWrites: outcome.changes.map((c) => `${c.kind} ${c.key}`),
              restoreMs: outcome.restoreMs,
            };
        },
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
            const slice = run.bucket?.seedAndSwitch;
            // after a switch the repository names v3: v2 is the recorded config
            const config = slice?.switch !== undefined
              ? await previousBucketConfigOf(
                repoDir,
                slice.switch.previousDatastore,
              )
              : await customConfigOf(repoDir);
            const current = await bucketContext(repoDir, config);
            bucket = {
              markerStore: current.markerStore,
              identity: current.identity,
              provider: current.provider,
              datastorePath: current.datastorePath,
              ...(slice?.to !== undefined
                ? {
                  switchContext: {
                    source: config,
                    service: current.service,
                    discardV3Commits: options.discardV3Commits === true,
                    ...(seams.inspectV3ForTesting !== undefined
                      ? { inspectV3ForTesting: seams.inspectV3ForTesting }
                      : {}),
                    v3Provider: await resolveCustomProvider(
                      migrationTargetConfig(config, slice.to, current.provider),
                    ),
                  },
                }
                : {}),
            };
          }
          const report = await revertMigration(repoDir, runId, {
            scan,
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
            ...(report.leftInV3 !== undefined
              ? { leftInV3: report.leftInV3 }
              : {}),
            ...(report.leftInV3Unlisted !== undefined
              ? { leftInV3Unlisted: report.leftInV3Unlisted }
              : {}),
            ...(report.finishedCutover ? { finishedCutover: true } : {}),
            ...(report.commitsUncounted ? { commitsUncounted: true } : {}),
            ...(bucket !== undefined ? { bucket: true } : {}),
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
      if (finishReverted) {
        throw new MigrationRefusedError(
          `Migration run ${runId} was not finished: v2 changed after the freeze, so it was switched back and v2 is live again. Do not delete v2. Migrate again later.`,
        );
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
      "Move a v2 datastore, on the filesystem or in a bucket, to v3 with its full history: rehearse, then cut over in a short write freeze, and revert if needed",
    )
    .action(function () {
      this.showHelp();
    })
    .command("rehearse", migrateCommand("rehearse", seams))
    .command("cutover", migrateCommand("cutover", seams))
    .command("revert", migrateCommand("revert", seams))
    .command("verify", migrateCommand("verify", seams))
    .command("finish", migrateCommand("finish", seams));
}

export const datastoreMigrateV3Command = createDatastoreMigrateV3Command();
