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
  cutOverMigration,
  MigrationRefusedError,
  type MigrationSetup,
  rehearseMigration,
  revertMigration,
} from "../../infrastructure/datastore_v3/migration/migration_runner.ts";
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
    throw new UserError(
      `migrate-v3 moves a filesystem v2 datastore; this repository's datastore is ${config.type}.`,
    );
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
        : await migrationSetup(repoDir, runId, options.target);
      let verdict: { ok: boolean; refusal: string[] } | undefined;
      const deps: MigrateV3Deps = {
        rehearse: async (signal) => {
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
          const report = await revertMigration(
            repoDir,
            runId,
            seams.scan !== undefined ? { scan: seams.scan } : {},
          );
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
