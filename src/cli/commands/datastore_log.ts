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
  type DatastoreLogData,
  type DatastoreLogInput,
  datastoreLogInputRefusal,
} from "../../libswamp/datastores/log.ts";
import { createDatastoreLogRenderer } from "../../presentation/renderers/datastore_log.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  serverWithoutCredentials,
  withRemoteOptions,
} from "../remote_run.ts";
import { v3DatastoreFor } from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import { v3SharedCommitsDbPath } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { resolverEngine } from "../../domain/datastore/datastore_path_resolver.ts";
import { UserError } from "../../domain/errors.ts";
import type { OutputMode } from "../../presentation/output/output.ts";
import type { DatastoreLogResponse } from "../../serve/protocol.ts";
import { DatastoreLogReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const datastoreLogCommand = withRemoteOptions(
  new Command()
    .name("log")
    .description(
      "List the commits of a v3 datastore's commit log\n\n" +
        "Reads the storage .swamp.yaml names: run it where that storage is, as on serve's machine, or through serve with --server. Control plane changes (schedule pauses, app approvals, token secrets) are files under _control, not commits, so they are not listed.",
    )
    .example("The newest commits", "swamp datastore log")
    .example(
      "Everything committed after a cursor, such as a cut-over's switch cursor",
      "swamp datastore log --since 4182 --json",
    )
    .example(
      "Through the running serve, as an admin",
      "swamp datastore log --server https://swamp.example.com",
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
    ),
  {
    server:
      "List the commit log of the serve at this URL (ws:// or http://), as an admin, instead of reading the storage here. Only this flag sends it to serve: SWAMP_SERVE_URL and a serverAddress in .swamp.yaml do not",
  },
).action(async function (options: AnyOptions) {
  const cliCtx = createContext(options as GlobalOptions, [
    "datastore",
    "log",
  ]);
  const input = {
    ...(options.since !== undefined ? { since: options.since } : {}),
    limit: options.limit,
  };
  // only the flag: serve's own checkout carries a serverAddress, and a
  // migration reads its log with serve stopped
  if (options.server !== undefined) {
    if (options.repoDir !== undefined) {
      throw new UserError(
        "--repo-dir does not apply with --server: serve lists its own datastore's commit log.",
      );
    }
    await datastoreLogThroughServe(options, input, cliCtx.outputMode);
    return;
  }
  if (
    options.token !== undefined || options.tokenFile !== undefined ||
    options.caCert !== undefined
  ) {
    throw new UserError(
      "--token, --token-file and --ca-cert apply only with --server: without it, swamp datastore log reads the storage here.",
    );
  }
  // its serve-upstream entry does not apply, so this is the storage itself,
  // never a serve-bound copy
  const { repoDir, datastoreResolver, v3Location } =
    await requireInitializedRepoReadOnly({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: cliCtx.outputMode,
    });
  if (resolverEngine(datastoreResolver) !== "v3" || v3Location === undefined) {
    throw new UserError(
      "swamp datastore log reads a v3 datastore's commit log; this repository's datastore is v2, which keeps no commit log. swamp datastore migrate-v3 moves it to v3.",
    );
  }
  // the repository context above already made a bucket datastore's copy current
  const commitsDb = v3SharedCommitsDbPath(v3Location.path);
  if (!(await exists(commitsDb))) {
    throw new UserError(
      `There is no v3 commit log at ${commitsDb} on this machine. Run swamp datastore log where the datastore is, or through serve with --server.`,
    );
  }
  const store = v3DatastoreFor(repoDir, v3Location).commitStore;
  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  await consumeStream(
    datastoreLog(ctx, {
      source: v3Location.path,
      history: () => store.history(),
      changesSince: (cursor, limit) => store.changesSince(cursor, limit),
      newestChanges: (limit) => store.newestChanges(limit),
      storedCursorRange: () => store.storedCursorRange(),
    }, input),
    createDatastoreLogRenderer(cliCtx.outputMode).handlers(),
  );
});

export async function datastoreLogThroughServe(
  options: AnyOptions,
  input: DatastoreLogInput,
  outputMode: OutputMode,
  request: typeof requestServerResponse<DatastoreLogResponse> =
    requestServerResponse,
): Promise<void> {
  const refusal = datastoreLogInputRefusal(input);
  if (refusal !== undefined) throw new UserError(refusal.message);
  const server = options.server as string;
  const token = await resolveServerTokenFromOptions(server, options);
  const response = await request(
    { server, token },
    { type: "datastore.log", payload: input },
    DatastoreLogReplySchema,
  );
  const display = serverWithoutCredentials(server);
  await consumeStream(
    (async function* () {
      yield {
        kind: "completed" as const,
        data: response.data as DatastoreLogData,
      };
    })(),
    createDatastoreLogRenderer(
      outputMode,
      display !== undefined ? { server: display } : {},
    ).handlers(),
  );
}
