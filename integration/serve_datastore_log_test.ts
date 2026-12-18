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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { v3DatastoreConfigOf } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveData,
  saveModel,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

const ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

interface LogPage {
  source: string;
  headCursor: number;
  compactedThrough: number;
  entries: { cursor: number; kind: string; subject: string }[];
  nextCursor?: number;
}

type Repos = Parameters<Parameters<typeof withV3RowRepos>[1]>[0];

/** a unit of work lands as a single commit, so each name gets its own */
async function commitEach(repos: Repos, names: string[]): Promise<void> {
  const model = await runInRootUnitOfWork(
    repos.a.repoContext,
    { flush: undefined },
    () => saveModel(repos.serveRepo, "m1"),
  );
  for (const name of names) {
    await runInRootUnitOfWork(
      repos.a.repoContext,
      { flush: undefined },
      () => saveData(repos.serveRepo, model, name),
    );
  }
}

function pageOf(frames: Frame[]): LogPage {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const frame = frames.find((f) => f.type === "datastore.log") as
    | { payload: { data: LogPage } }
    | undefined;
  assert(frame !== undefined, JSON.stringify(frames));
  return frame.payload.data;
}

Deno.test({
  name:
    "serve datastore.log: an admin pages serve's own commit log; a caller without admin, and a v2 serve, are refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withV3RowRepos({}, async (repos) => {
      await commitEach(repos, ["first", "second"]);
      const admin = createServeCtx(repos.serveRepo, [ADMIN]);
      const newest = pageOf(
        await sendRequest(admin, { type: "datastore.log", id: "newest" }),
      );
      assert(newest.entries.length > 0);
      assertEquals(newest.headCursor, newest.entries.at(-1)!.cursor);
      assertEquals(
        newest.source,
        (await v3DatastoreConfigOf(repos.repoA, repos.a.datastoreConfig))
          .path,
      );

      const first = pageOf(
        await sendRequest(admin, {
          type: "datastore.log",
          id: "paged",
          payload: { since: 0, limit: 1 },
        }),
      );
      assertEquals(first.entries.map((e) => e.cursor), [1]);
      assertEquals(first.nextCursor, 1);

      const member = createServeCtx(repos.serveRepo, [grant({})]);
      const refused = errorFrame(
        await sendRequest(member, { type: "datastore.log", id: "member" }),
      );
      assert(refused !== undefined);
      assertStringIncludes(JSON.stringify(refused), "unauthorized");
    });
    await withServeRepo(async (repo) => {
      const refused = errorFrame(
        await sendRequest(createServeCtx(repo), {
          type: "datastore.log",
          id: "v2",
        }),
      );
      assert(refused !== undefined);
      assertStringIncludes(JSON.stringify(refused), "datastore_log_v2");
    });
  },
});
