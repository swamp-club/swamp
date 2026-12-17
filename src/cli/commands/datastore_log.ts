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
import { exists } from "@std/fs";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  DATASTORE_LOG_DEFAULT_LIMIT,
  DATASTORE_LOG_MAX_LIMIT,
  datastoreLog,
} from "../../libswamp/datastores/log.ts";
import { createDatastoreLogRenderer } from "../../presentation/renderers/datastore_log.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  ensureV3CopyCurrent,
  v3DatastoreConfigOf,
  v3DatastoreFor,
} from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import { v3SharedCommitsDbPath } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { resolverEngine } from "../../domain/datastore/datastore_path_resolver.ts";
import { UserError } from "../../domain/errors.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const datastoreLogCommand = new Command()
  .name("log")
  .description(
    "List the commits of a v3 datastore's commit log\n\n" +
      "Reads the storage .swamp.yaml names: run it where that storage is, as on serve's machine. Control plane changes (schedule pauses, app approvals, token secrets) are files under _control, not commits, so they are not listed.",
  )
  .example("The newest commits", "swamp datastore log")
  .example(
    "Everything committed after a cursor, such as a cut-over's switch cursor",
    "swamp datastore log --since 4182 --json",
  )
  .option(
    "--since <cursor:integer>",
    "A commit cursor (an integer, as cutover and datastore status print it), not a time: list the commits after it, oldest first (default: the newest commits)",
  )
  .option(
    "--limit <count:integer>",
    `How many commits to list, at most ${DATASTORE_LOG_MAX_LIMIT}`,
    { default: DATASTORE_LOG_DEFAULT_LIMIT },
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  // accepted only to refuse it with the way out, not as an unknown option
  .option("--server <url:string>", "Not supported", { hidden: true })
  .action(async function (options: AnyOptions) {
    const cliCtx = createContext(options as GlobalOptions, [
      "datastore",
      "log",
    ]);
    if (options.server !== undefined) {
      throw new UserError(
        "swamp datastore log reads the commit log from its storage, not through serve. Run it on the machine that holds serve's datastore, without --server.",
      );
    }
    const { repoDir, datastoreResolver } = await requireInitializedRepoReadOnly(
      {
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: cliCtx.outputMode,
      },
    );
    if (resolverEngine(datastoreResolver) !== "v3") {
      throw new UserError(
        "swamp datastore log reads a v3 datastore's commit log; this repository's datastore is v2, which keeps no commit log.",
      );
    }
    // its serve-upstream entry does not apply, so this is the storage itself
    const location = await v3DatastoreConfigOf(
      repoDir,
      datastoreResolver.config(),
    );
    // a bucket datastore's local copy is brought up to date before it is read
    await ensureV3CopyCurrent(repoDir, location, "read");
    const commitsDb = v3SharedCommitsDbPath(location.path);
    if (!(await exists(commitsDb))) {
      throw new UserError(
        `There is no v3 commit log at ${commitsDb} on this machine. Run swamp datastore log where the datastore is, as on serve's machine.`,
      );
    }
    const store = v3DatastoreFor(repoDir, location).commitStore;
    const ctx = createLibSwampContext({ logger: cliCtx.logger });
    await consumeStream(
      datastoreLog(ctx, {
        source: location.path,
        history: () => store.history(),
        changesSince: (cursor, limit) => store.changesSince(cursor, limit),
        newestChanges: (limit) => store.newestChanges(limit),
      }, {
        ...(options.since !== undefined ? { since: options.since } : {}),
        limit: options.limit,
      }),
      createDatastoreLogRenderer(cliCtx.outputMode).handlers(),
    );
  });
