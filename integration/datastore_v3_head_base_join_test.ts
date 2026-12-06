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

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { join } from "@std/path";
import { Commit } from "../src/domain/datastore_v3/commit.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import { tombstoneOp } from "../src/domain/datastore_v3/op.ts";
import {
  PartitionKey,
  partitionOf,
} from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  ServeCatchUp,
  serveLogCheck,
} from "../src/infrastructure/datastore_v3/serve_catch_up.ts";
import {
  clearServeUnreachableLatches,
  ServeDatastoreClient,
} from "../src/infrastructure/datastore_v3/serve_datastore_client.ts";
import { removeTempDir } from "../src/infrastructure/datastore_v3/serve_upstream_test_helpers.ts";
import { ServeUpstreamState } from "../src/infrastructure/datastore_v3/serve_upstream_state.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { HeadBaseDriver } from "../src/infrastructure/datastore_v3/head_base/head_base_driver.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import { InProcessFolder } from "../src/infrastructure/datastore_v3/head_base/head_base_folder_port.ts";
import { removeFoldGeneration } from "../src/infrastructure/datastore_v3/head_base/head_base_fold.ts";
import {
  seedHistory,
  type Server,
  withServer,
  writer,
} from "./serve_datastore_api_harness.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { grant } from "./serve_request_harness.ts";

/** the reply's body ends after its first chunk, as a dropped connection does */
async function cutShort(reply: Promise<Response>): Promise<Response> {
  const response = await reply;
  const reader = response.body!.getReader();
  const first = await reader.read();
  await reader.cancel();
  return new Response(
    new ReadableStream({
      start(controller) {
        if (!first.done) controller.enqueue(first.value.slice(0, 20));
        controller.close();
      },
    }),
    { status: response.status, headers: response.headers },
  );
}

interface Joined {
  readonly requests: string[];
  readonly cursor: number;
  readonly heads: Record<string, number>;
  readonly marks: unknown;
}

/** a fresh member copy's first catch-up, and what it then holds */
async function join_(
  server: Server,
  headBase: boolean,
  cut = false,
): Promise<Joined> {
  const requests: string[] = [];
  const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-join-" });
  const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
  const origin = new URL(server.url).origin;
  const client = new ServeDatastoreClient({
    baseUrl: origin,
    token: "alice-token",
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const route = url.pathname.split("/").slice(5).join("/");
      requests.push(route);
      if (cut && route === "head-base") return cutShort(fetch(input, init));
      return fetch(input, init);
    },
  });
  client.checkLog(serveLogCheck(state, origin, dir));
  if (!headBase) client.takesHeadBase = () => false;
  const copy = SqliteCommitStore.open(join(dir, "commits.db"), {
    follower: true,
  });
  const lifetime = new AbortController();
  try {
    await new ServeCatchUp({
      client,
      commitStore: copy,
      state,
      copyDir: dir,
      namespace: "",
    }).catchUp(lifetime.signal);
    const partition = PartitionKey.parse(
      `model--${
        encodeURIComponent(server.modelType.normalized)
      }--${server.model.id}`,
    );
    const heads: Record<string, number> = {};
    heads[partition.toString()] = (await copy.head("", partition)).seq;
    return {
      requests,
      cursor: state.feedCursor(),
      heads,
      marks: (await copy.compactedPartition("", partition))?.names ?? [],
    };
  } finally {
    lifetime.abort();
    clearServeUnreachableLatches();
    client.close();
    state.close();
    await copy.close();
    await removeTempDir(dir);
  }
}

Deno.test({
  name:
    "head base join: a fresh member installs serve's head base with no tail to read, and holds what a paged join holds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let driver: HeadBaseDriver | undefined;
    const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-fold-" });
    try {
      await withServer(
        writer(),
        async (server) => {
          await seedHistory(server, 300);
          const store = server.v3.commitStore;
          const fence = store.writerFence();
          await store.compactHistory(120, {
            ...(fence !== undefined ? { fence } : {}),
          });
          await driver!.refresh(new AbortController().signal);

          const paged = await join_(server, false);
          const headed = await join_(server, true);

          assert(paged.requests.includes("base"), "the paged join read base");
          assert(
            paged.requests.some((r) => r === "changes"),
            "the paged join read the tail",
          );
          assert(
            headed.requests.includes("head-base"),
            "the head-base join asked for it",
          );
          assert(
            !headed.requests.includes("base"),
            "the head-base join paged no base",
          );
          assertEquals(headed.cursor, paged.cursor);
          assertEquals(headed.heads, paged.heads);
          assertEquals(headed.marks, paged.marks);
        },
        undefined,
        {
          headBase: (server) => {
            driver = new HeadBaseDriver({
              namespace: server.v3.namespace,
              copy: () => server.v3.commitStore,
              bound: () => server.v3.commitStore.highWaterMark().cursor,
              offering: () => true,
              folder: () => new InProcessFolder(dir, server.v3.namespace),
              removeGeneration: removeFoldGeneration,
            });
            return driver;
          },
        },
      );
    } finally {
      await driver?.stop();
      await removeTempDir(dir);
    }
  },
});

async function withHeadBaseServer(
  fn: (server: Server) => Promise<void>,
  folds = true,
  peerFollowers?: number,
  grants: Grant[] = writer(),
): Promise<void> {
  let driver: HeadBaseDriver | undefined;
  const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-fold-" });
  try {
    await withServer(
      grants,
      async (server) => {
        await seedHistory(server, 300);
        const store = server.v3.commitStore;
        const fence = store.writerFence();
        await store.compactHistory(120, {
          ...(fence !== undefined ? { fence } : {}),
        });
        if (folds) await driver!.refresh(new AbortController().signal);
        await fn(server);
      },
      undefined,
      {
        ...(peerFollowers === undefined ? {} : { peerFollowers }),
        headBase: (server) => {
          driver = new HeadBaseDriver({
            namespace: server.v3.namespace,
            copy: () => server.v3.commitStore,
            bound: () => server.v3.commitStore.highWaterMark().cursor,
            offering: () => true,
            folder: () => new InProcessFolder(dir, server.v3.namespace),
            removeGeneration: removeFoldGeneration,
          });
          return driver;
        },
      },
    );
  } finally {
    await driver?.stop();
    await removeTempDir(dir);
  }
}

Deno.test({
  name:
    "head base join: a head base cut short is discarded and the member pages serve's base from the start",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withHeadBaseServer(async (server) => {
      const paged = await join_(server, false);
      const cut = await join_(server, true, true);
      assert(cut.requests.includes("head-base"), "it asked for a head base");
      assert(cut.requests.includes("base"), "it fell back to paging");
      assertEquals(cut.cursor, paged.cursor);
      assertEquals(cut.heads, paged.heads);
      assertEquals(cut.marks, paged.marks);
    });
  },
});

Deno.test({
  name:
    "head base join: when no node holds a fold but followers exist, the member asks five times on fresh connections and then pages",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withHeadBaseServer(
      async (server) => {
        const joined = await join_(server, true);
        assertEquals(
          joined.requests.filter((route) => route === "head-base").length,
          5,
        );
        assert(joined.requests.includes("base"), "it fell back to paging");
      },
      false,
      1,
    );
  },
});

Deno.test({
  name:
    "head base join: a single-serve team's fresh join asks for a head base once, then reads its feed",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withHeadBaseServer(async (server) => {
      const joined = await join_(server, true);
      assertEquals(
        joined.requests.filter((route) => route === "head-base").length,
        1,
      );
    }, false);
  },
});

Deno.test({
  name:
    "head base join: a fresh copy of a serve that has not compacted still starts from the head base",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let driver: HeadBaseDriver | undefined;
    const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-fold-" });
    try {
      await withServer(
        writer(),
        async (server) => {
          await seedHistory(server, 50);
          await driver!.refresh(new AbortController().signal);
          const paged = await join_(server, false);
          const headed = await join_(server, true);
          assert(headed.requests.includes("head-base"), "it asked first");
          assertEquals(
            headed.requests.filter((route) => route === "changes").length <=
              paged.requests.filter((route) => route === "changes").length,
            true,
          );
          assertEquals(headed.cursor, paged.cursor);
          assertEquals(headed.heads, paged.heads);
          // an uncompacted serve's paged join holds no marks
        },
        undefined,
        {
          headBase: (server) => {
            driver = new HeadBaseDriver({
              namespace: server.v3.namespace,
              copy: () => server.v3.commitStore,
              bound: () => server.v3.commitStore.highWaterMark().cursor,
              offering: () => true,
              folder: () => new InProcessFolder(dir, server.v3.namespace),
              removeGeneration: removeFoldGeneration,
            });
            return driver;
          },
        },
      );
    } finally {
      await driver?.stop();
      await removeTempDir(dir);
    }
  },
});

/** removes `versions` of seedHistory's name, one commit each, after its seqs */
async function removeSeeded(
  server: Server,
  fromSeq: number,
  versions: readonly number[],
): Promise<void> {
  const type = server.modelType.normalized;
  const partition = partitionOf({
    kind: "model",
    type: server.modelType,
    id: server.model.id,
  });
  const fence = server.v3.commitStore.writerFence();
  let seq = fromSeq;
  for (const version of versions) {
    await server.v3.commitStore.append(Commit.create({
      seq: ++seq,
      partition,
      namespace: server.v3.namespace,
      txnId: crypto.randomUUID(),
      writer: { host: "host-a", pid: 4242, instance: "cli-1" },
      at: "2026-11-04T00:00:00.000Z",
      ...(fence === undefined ? {} : { fence }),
      ops: [
        tombstoneOp({
          intent: createIntent({
            kind: "data.delete",
            model: modelRef(server.modelType, server.model.id),
            name: "seeded",
            version,
          }),
          key: RecordKey.create(
            `data/${type}/${server.model.id}/seeded/${version}/metadata.yaml`,
          ),
        }),
      ],
    }));
  }
  await server.v3.catchUp();
}

Deno.test({
  name:
    "head base join: a member that installs a fold whose marks run ahead of its head, then reads the removals past it, holds what a paged join holds",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let driver: HeadBaseDriver | undefined;
    let bound = 0;
    const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-fold-" });
    try {
      await withServer(
        writer(),
        async (server) => {
          await seedHistory(server, 300);
          const store = server.v3.commitStore;
          const fence = store.writerFence();
          await store.compactHistory(120, {
            ...(fence !== undefined ? { fence } : {}),
          });
          bound = store.highWaterMark().cursor;
          // past the fold's head: the copy's live marks already hold these
          await removeSeeded(server, 300, [250, 251, 252, 290]);
          await driver!.refresh(new AbortController().signal);
          assertEquals(driver!.hold("probe")?.generation.head, bound);

          const paged = await join_(server, false);
          const headed = await join_(server, true);
          assert(headed.requests.includes("head-base"), "it installed one");
          assertEquals(headed.cursor, paged.cursor);
          assertEquals(headed.heads, paged.heads);
          assertEquals(headed.marks, paged.marks);
        },
        undefined,
        {
          headBase: (server) => {
            driver = new HeadBaseDriver({
              namespace: server.v3.namespace,
              copy: () => server.v3.commitStore,
              bound: () => bound,
              offering: () => true,
              folder: () => new InProcessFolder(dir, server.v3.namespace),
              removeGeneration: removeFoldGeneration,
            });
            return driver;
          },
        },
      );
    } finally {
      await driver?.stop();
      await removeTempDir(dir);
    }
  },
});

Deno.test({
  name:
    "head base join: an error after the head base is installed fails the catch-up without paging over it, and the next catch-up recovers",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withHeadBaseServer(async (server) => {
      const paged = await join_(server, false);
      const requests: string[] = [];
      const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-join-" });
      const state = ServeUpstreamState.open(join(dir, "serve_upstream.db"));
      const origin = new URL(server.url).origin;
      const client = new ServeDatastoreClient({
        baseUrl: origin,
        token: "alice-token",
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          requests.push(url.pathname.split("/").slice(5).join("/"));
          return fetch(input, init);
        },
      });
      client.checkLog(serveLogCheck(state, origin, dir));
      const copy = SqliteCommitStore.open(join(dir, "commits.db"), {
        follower: true,
      });
      const record = state.recordBaseLoaded.bind(state);
      let broken = true;
      state.recordBaseLoaded = (point, heads) => {
        if (broken) {
          broken = false;
          throw new Error("injected: the record after the install failed");
        }
        return record(point, heads);
      };
      const catchUp = () =>
        new ServeCatchUp({
          client,
          commitStore: copy,
          state,
          copyDir: dir,
          namespace: "",
        }).catchUp(new AbortController().signal);
      try {
        await assertRejects(catchUp, Error, "injected");
        assert(requests.includes("head-base"), "it installed a head base");
        assert(!requests.includes("base"), "it never paged over it");
        await catchUp();
        assertEquals(state.feedCursor(), paged.cursor);
      } finally {
        clearServeUnreachableLatches();
        client.close();
        state.close();
        await copy.close();
        await removeTempDir(dir);
      }
    });
  },
});

Deno.test({
  name:
    "head base join: the join records where its read went, for a head base installed and for one refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withHeadBaseServer(async (server) => {
      for (const cut of [false, true]) {
        await withCapturedSpans(async (spans) => {
          await join_(server, true, cut);
          const read = findSpan(spans, "swamp.datastore.v3.serve.head_base")
            .attributes;
          const number = (key: string) =>
            read[`swamp.datastore.v3.head_base.${key}`] as number;
          assert(number("headers_ms") >= 0, `headers_ms, cut ${cut}`);
          assert(number("first_byte_ms") >= 0, `first_byte_ms, cut ${cut}`);
          assert(number("compressed_bytes") > 0, `compressed, cut ${cut}`);
          assert(number("read_ms") >= number("stage_ms"), `read, cut ${cut}`);
          assert(number("wait_ms") >= 0, `wait, cut ${cut}`);
          assert(number("parse_ms") >= 0, `parse, cut ${cut}`);
          // a stream cut short may end before a whole gzip block expands
          if (!cut) {
            assert(number("expanded_bytes") > 0, "expanded");
            assert(number("rows") > 0, "rows");
          }
          assertEquals(
            typeof read["swamp.datastore.v3.head_base.install_ms"],
            cut ? "undefined" : "number",
          );
        });
      }
    });
  },
});

Deno.test({
  name:
    "head base join: an admin with an explicit deny on a model's data gets none of it, as a paged join gets none",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const denied = [
      ...writer(),
      grant({
        effect: "deny",
        actions: ["read"],
        resource: { kind: "data", pattern: "*" },
      }),
    ];
    let whole: Joined | undefined;
    await withHeadBaseServer(async (server) => {
      whole = await join_(server, true);
    });
    await withHeadBaseServer(
      async (server) => {
        const headed = await join_(server, true);
        const paged = await join_(server, false);
        assert(
          headed.requests.includes("head-base"),
          "it asked for a head base",
        );
        assert(!headed.requests.includes("base"), "it did not page");
        assertEquals(headed.marks, paged.marks);
        assertEquals(headed.marks, []);
      },
      true,
      undefined,
      denied,
    );
    assertNotEquals(whole!.marks, [], "an admin with no deny reads the data");
  },
});
