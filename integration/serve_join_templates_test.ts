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

import "../src/domain/models/models.ts";
import { assert, assertEquals, assertFalse } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { clearServeUnreachableLatches } from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { type DiskSpace, JoinTemplates } from "../src/serve/join_templates.ts";
import { currentProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";
import {
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";
import {
  BOB_GRANTS,
  CAROL_GRANTS,
  type Member,
  type MemberState,
  openMember,
  saveVersion,
  seed,
  stateOf,
} from "./join_snapshot_harness.ts";

await initializeLogging({});

async function joined(
  server: Server,
  root: string,
  name: string,
  token: string,
  options: {
    readonly noJoin?: boolean;
    readonly afterManifest?: () => Promise<void>;
  } = {},
): Promise<{ state: MemberState; baseReads: number; partStatuses: number[] }> {
  const member: Member = await openMember(server, root, name, token, options);
  try {
    const signal = new AbortController().signal;
    await member.template.catchUp(signal);
    await member.template.catchUp(signal);
    return {
      state: await stateOf(server, member),
      baseReads: member.baseReads(),
      partStatuses: member.partStatuses(),
    };
  } finally {
    await member.template.close();
  }
}

// serve answers a build's requests in its own runtime, never the template's
let answeredOutsideServe = 0;

async function withTemplates(
  fn: (
    server: Server,
    root: string,
    templates: () => JoinTemplates,
    secretId: string,
  ) => Promise<void>,
  limits: {
    readonly diskBytes?: number;
    readonly maxTemplates?: number;
    readonly artifactStaleCommits?: number;
    /** the log serve says it keeps, when not its own */
    readonly logId?: () => string | undefined;
    /** no budget set: it follows the store, capped by this disk */
    readonly diskSpace?: () => Promise<DiskSpace | undefined>;
    readonly afterArtifact?: () => Promise<void>;
  } = {},
): Promise<void> {
  answeredOutsideServe = 0;
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-templates-" }),
  );
  let templates: JoinTemplates | undefined;
  try {
    await withServer(
      [...writer(), ...BOB_GRANTS, ...CAROL_GRANTS],
      async (server) => {
        const seeded = await seed(server, 8, 5);
        await templates!.start();
        try {
          await fn(server, root, () => templates!, seeded.secretId);
        } finally {
          await templates!.stop();
        }
      },
      undefined,
      {
        joinSnapshotsFrom: (answerAs, v3) => {
          const serveRuntime = currentProcessRuntime();
          templates = new JoinTemplates({
            root: join(root, "templates"),
            namespace: "",
            serverUrl: "http://join-template.invalid",
            ...(limits.diskSpace !== undefined
              ? {
                diskSpace: limits.diskSpace,
                storeBytes: () => Promise.resolve(0),
              }
              : { diskBytes: limits.diskBytes ?? Number.MAX_SAFE_INTEGER }),
            ...(limits.maxTemplates === undefined
              ? {}
              : { maxTemplates: limits.maxTemplates }),
            ...(limits.artifactStaleCommits === undefined
              ? {}
              : { artifactStaleCommits: limits.artifactStaleCommits }),
            refreshMs: 50,
            builds: () => true,
            answerAs: (req, caller, recorder) => {
              if (currentProcessRuntime() !== serveRuntime) {
                answeredOutsideServe++;
              }
              return answerAs(req, caller, recorder);
            },
            compactionPoint: () => v3.commitStore.compactionPoint(),
            logId: limits.logId ?? (() => v3.commitStore.logId()),
            ...(limits.afterArtifact === undefined
              ? {}
              : { afterArtifact: limits.afterArtifact }),
          });
          return templates;
        },
      },
    );
  } finally {
    clearServeUnreachableLatches();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

Deno.test({
  name:
    "join templates: a caller whose grants answer as a template's builder's installs it and equals its own classic join; one with wider grants never does",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates, secretId) => {
      // bob's first join finds none and asks for one
      const first = await joined(server, root, "bob-first", "bob-token");
      assert(first.baseReads > 0, "bob's first join loads the base");
      await waitFor(
        () => templates().size === 1,
        "bob's template to be built",
        {
          timeoutMs: 60_000,
        },
      );

      const carolClassic = await joined(
        server,
        root,
        "carol-classic",
        "carol-token",
        { noJoin: true },
      );
      const carol = await joined(server, root, "carol", "carol-token");
      assertEquals(carol.baseReads, 0, "carol installed bob's template");
      assertEquals(carol.state.files, carolClassic.state.files);
      assertEquals(carol.state.readModel, carolClassic.state.readModel);
      assertEquals(carol.state.catalog, carolClassic.state.catalog);
      assertEquals(carol.state.commits, carolClassic.state.commits);
      assertFalse(JSON.stringify(carol.state).includes(secretId));

      // alice may read the hidden behavior: bob's template never answers for her
      const alice = await joined(server, root, "alice", "alice-token");
      assert(alice.baseReads > 0, "alice's join loads the base");
      assert(JSON.stringify(alice.state).includes(secretId));
      assertEquals(
        answeredOutsideServe,
        0,
        "every build request was answered in serve's runtime",
      );
    });
  },
});

Deno.test({
  name:
    "join templates: across a fold with no partly readable commit, a template built at an older point still serves",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates, secretId) => {
      await joined(server, root, "bob-first", "bob-token");
      await waitFor(() => templates().size === 1, "bob's template", {
        timeoutMs: 60_000,
      });
      const built = await server.v3.commitStore.compactionPoint();
      const store = server.v3.commitStore;
      const fence = store.writerFence();
      await store.compactHistory(Number.MAX_SAFE_INTEGER, {
        ...(fence !== undefined ? { fence } : {}),
      });
      assert(
        await store.compactionPoint() > built,
        "serve folded past the template's base",
      );
      const carol = await joined(server, root, "carol", "carol-token");
      assertEquals(carol.baseReads, 0, "carol installed past the fold");
      assertFalse(JSON.stringify(carol.state).includes(secretId));
    });
  },
});

Deno.test({
  name:
    "join templates: once serve keeps another log, a template of the old one is never offered, and a new one is built (swamp-club#5316)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let reset: string | undefined;
    await withTemplates(async (server, root, templates) => {
      await joined(server, root, "bob-first", "bob-token");
      await waitFor(() => templates().size === 1, "bob's template", {
        timeoutMs: 60_000,
      });
      const before = templates().built;
      reset = "a-log-after-a-reset";
      const bob = await joined(server, root, "bob-again", "bob-token");
      assert(bob.baseReads > 0, "the old log's template was not offered");
      await waitFor(() => templates().built > before, "a template rebuilt", {
        timeoutMs: 60_000,
      });
    }, { logId: () => reset });
  },
});

Deno.test({
  name:
    "join templates: with no budget set, a disk short of free space keeps no template, and one with room again builds it (swamp-club#5316)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const GiB = 1024 * 1024 * 1024;
    let free = GiB;
    await withTemplates(async (server, root, templates) => {
      await joined(server, root, "bob-first", "bob-token");
      await waitFor(() => templates().built === 1, "bob's build", {
        timeoutMs: 60_000,
      });
      assertEquals(templates().size, 0, "under the reserve, nothing is kept");
      // the disk has room again: the next join builds and keeps one
      free = 100 * GiB;
      await joined(server, root, "bob-second", "bob-token");
      await waitFor(() => templates().size === 1, "bob's template", {
        timeoutMs: 60_000,
      });
    }, { diskSpace: () => Promise.resolve({ free, total: 200 * GiB }) });
  },
});

Deno.test({
  name:
    "join templates: a template dropped while its refresh writes an artifact never leaves that version current (swamp-club#5316)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let reset: string | undefined;
    let dropDuringRefresh: (() => Promise<void>) | undefined;
    let dropped = false;
    await withTemplates(async (server, root, templates) => {
      await joined(server, root, "bob-first", "bob-token");
      await waitFor(() => templates().size === 1, "bob's template", {
        timeoutMs: 60_000,
      });
      const ids = [...Deno.readDirSync(join(root, "templates"))]
        .filter((entry) => entry.isDirectory && entry.name !== "artifacts")
        .map((entry) => entry.name);
      // the next refresh's artifact is written, then serve's log moves and a
      // join drops the template before the refresh publishes
      dropDuringRefresh = async () => {
        dropDuringRefresh = undefined;
        reset = "a-log-after-a-reset";
        await joined(server, root, "bob-meanwhile", "bob-token");
        // as a drop still closing the template leaves its directory a while
        for (const id of ids) {
          await Deno.mkdir(join(root, "templates", id), { recursive: true });
        }
        dropped = true;
      };
      await waitFor(() => dropped, "the template dropped mid-refresh", {
        timeoutMs: 60_000,
      });
      await waitFor(() => templates().built >= 2, "a template rebuilt", {
        timeoutMs: 60_000,
      });
      assertEquals(templates().orphanedVersions, 0);
    }, {
      logId: () => reset,
      artifactStaleCommits: 0,
      afterArtifact: () => dropDuringRefresh?.() ?? Promise.resolve(),
    });
  },
});

Deno.test({
  name:
    "join templates: a serve with no budget offers no join snapshot, and a member loads the base (swamp-club#5316)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates) => {
      const member = await joined(server, root, "bob-first", "bob-token");
      assert(member.baseReads > 0, "the classic join");
      assertEquals(templates().requested, 0);
      assertEquals(templates().built, 0);
    }, { diskBytes: 0 });
  },
});

Deno.test({
  name:
    "join templates: a build over the disk budget is not kept, nor built again before serve folds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates) => {
      await joined(server, root, "bob-1", "bob-token");
      await waitFor(() => templates().built === 1, "the build to end", {
        timeoutMs: 60_000,
      });
      assertEquals(templates().size, 0);
      const second = await joined(server, root, "bob-2", "bob-token");
      assert(second.baseReads > 0);
      // the second join's manifest request decided, before it returned
      assertEquals(templates().requested, 1, "no build asked again");
      assertEquals(templates().built, 1);
    }, { diskBytes: 1 });
  },
});

Deno.test({
  name:
    "join templates: past the template limit the least recently used is dropped",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates) => {
      await joined(server, root, "bob-1", "bob-token");
      await waitFor(() => templates().built === 1, "bob's build", {
        timeoutMs: 60_000,
      });
      await joined(server, root, "alice-1", "alice-token");
      await waitFor(() => templates().built === 2, "alice's build", {
        timeoutMs: 60_000,
      });
      assertEquals(templates().size, 1);
      const alice = await joined(server, root, "alice-2", "alice-token");
      assertEquals(alice.baseReads, 0, "alice's template is the one kept");
      const bob = await joined(server, root, "bob-2", "bob-token");
      assert(bob.baseReads > 0, "bob's was dropped");
    }, { maxTemplates: 1 });
  },
});

Deno.test({
  name:
    "join templates: a refresh between a member's manifest and its parts serves it nothing of another version; it loads serve's base instead",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTemplates(async (server, root, templates, secretId) => {
      await joined(server, root, "bob-first", "bob-token");
      await waitFor(() => templates().size === 1, "bob's template", {
        timeoutMs: 60_000,
      });
      const carol = await joined(server, root, "carol", "carol-token", {
        afterManifest: async () => {
          const written = templates().artifactsWritten;
          await saveVersion(server, server.model.id, "vpc", 14);
          await waitFor(
            () => templates().artifactsWritten > written,
            "a new version published between the manifest and its parts",
            { timeoutMs: 60_000 },
          );
        },
      });
      assert(carol.baseReads > 0, "the parts were gone, so the base loaded");
      // serve itself refuses: the member's digest check is never what stops it
      assert(carol.partStatuses.length > 0);
      assertEquals(
        carol.partStatuses.filter((status) => status !== 410),
        [],
        "every part of the retired version was answered gone",
      );
      assertFalse(JSON.stringify(carol.state).includes(secretId));
    }, { artifactStaleCommits: 1 });
  },
});
