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
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "@std/assert";
import { Command } from "@cliffy/command";
import { join } from "@std/path";
import { z } from "zod";
import {
  createModelMethodRunCommand,
  MODEL_METHOD_RUN_SYNTAX,
} from "../src/cli/commands/model_method_run.ts";
import { registerCompletionTypes } from "../src/cli/completion_types.ts";
import {
  resetImplicitServeRouting,
  setImplicitServeRouting,
} from "../src/cli/remote_run.ts";
import { Commit } from "../src/domain/datastore_v3/commit.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import { createIntent } from "../src/domain/datastore_v3/intent.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import { serveUpstreamLocalRoot } from "../src/infrastructure/datastore_v3/serve_upstream_binding.ts";
import {
  COMMITS_DB_FILE,
  v3OutboxPath,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import { parseResourceSelector } from "../src/domain/access/resource_selector.ts";
import { outboxEntryStatusesOf } from "../src/libswamp/datastores/status.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type Client,
  endCommand,
  refuseServe,
  type Scratch,
  type Serve,
  serveEnv,
  withClientEnv,
  withScratch,
} from "./serve_upstream_fixtures.ts";
import type { GrantSpec } from "./serve_upstream_server.ts";

await initializeLogging({});

// alice-token authenticates as user:caller; no admin, and nothing on vaults.
// Never *, which allows what serve cannot resolve: a grant on the type covers
// a behavior not there yet, and one on data names each behavior
const mayRun = (pattern: string): GrantSpec => ({
  user: "caller",
  actions: ["read", "write", "run"],
  kind: "model",
  pattern,
});
const mayUse = (pattern: string, names: readonly string[]) => [
  mayRun(pattern),
  ...names.map((name) => ({
    user: "caller",
    actions: ["read", "write"],
    kind: "data",
    pattern: name,
  })),
];
const NAMES = ["warm", "one", "two", "three", "unborn", "after"];

const VAULT_FILE = `id: fdd42bc9-0862-49b3-b897-f9ba2fc5f3a5
name: default
type: local_encryption
config:
  auto_generate: true
createdAt: '2026-12-29T15:50:47.052Z'
`;

function registerMethods(type: ModelType): void {
  modelRegistry.invalidateType(type);
  const execute = async (
    _args: unknown,
    // deno-lint-ignore no-explicit-any
    context: any,
  ) => ({
    dataHandles: [await context.writeResource("out", "out", { body: "x" })],
  });
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({}),
    resources: {
      out: {
        description: "One data version per run",
        schema: z.object({ body: z.string() }),
        lifetime: "infinite",
        garbageCollection: 10,
      },
    },
    methods: {
      write: {
        description: "Writes one data version",
        kind: "update",
        arguments: z.object({}),
        execute,
      },
      // runs offline for a new name, as only a read method may
      look: {
        description: "Looks, and records what it saw",
        kind: "read",
        arguments: z.object({}),
        execute,
      },
    },
  });
}

/** a member's run in this thread; fails with the error it ended with */
async function run(
  scratch: Scratch,
  client: Client,
  serve: Serve,
  method: "write" | "look",
  name: string,
): Promise<void> {
  const exitCode = Deno.exitCode;
  try {
    await withClientEnv(
      scratch,
      serveEnv(serve, "alice-token"),
      ["model", "method", "run"],
      async () => {
        const root = registerCompletionTypes(new Command())
          .globalOption("--json", "JSON output") as unknown as Command;
        root.command(
          "cmd",
          createModelMethodRunCommand(MODEL_METHOD_RUN_SYNTAX),
        );
        setImplicitServeRouting(false);
        try {
          await root.parse([
            "cmd",
            `@${serve.modelType.normalized}`,
            method,
            name,
            "--json",
            "--repo-dir",
            client.repoDir,
          ]);
        } finally {
          resetImplicitServeRouting();
          await endCommand();
        }
      },
    );
    assert(
      Deno.exitCode === exitCode || Deno.exitCode === 0,
      `exit code ${Deno.exitCode}`,
    );
  } finally {
    Deno.exitCode = exitCode;
  }
}

async function withOutbox<T>(
  client: Client,
  serve: Serve,
  fn: (outbox: SqliteCommitOutbox) => Promise<T>,
): Promise<T> {
  const outbox = new SqliteCommitOutbox(
    v3OutboxPath(
      join(
        serveUpstreamLocalRoot(client.repoDir, serve.origin, ""),
        COMMITS_DB_FILE,
      ),
    ),
  );
  try {
    return await fn(outbox);
  } finally {
    await outbox.close();
  }
}

const createsOf = (
  log: Awaited<ReturnType<Serve["log"]>>,
  name: string,
) =>
  log.filter((entry) =>
    entry.keys.some((key) =>
      key.startsWith("auto-definitions/") && key.endsWith(`/${name}.yaml`)
    )
  );

function memberTest(
  name: string,
  fn: (scratch: Scratch, serve: Serve, member: Client) => Promise<void>,
): void {
  Deno.test({
    name: `team mode: ${name} (swamp-club#6579)`,
    // serve runs in a worker, and the client keeps its connections pooled
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await withScratch(async (scratch) => {
        const serve = await scratch.serve({
          grants: [],
          managedConfig: true,
        });
        await serve.setGrants(mayUse(serve.modelType.normalized, NAMES));
        registerMethods(serve.modelType);
        const member = await scratch.client("member", { managedConfig: true });
        await fn(scratch, serve, member);
      });
    },
  });
}

memberTest(
  "a member whose clone carries a vault file serve does not show them keeps writing, and never sends it",
  async (scratch, serve, member) => {
    const dir = join(member.repoDir, "vaults", "local_encryption");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "default.yaml"), VAULT_FILE);
    for (const name of ["one", "two", "three"]) {
      await run(scratch, member, serve, "write", name);
    }
    const log = await serve.log();
    for (const name of ["one", "two", "three"]) {
      assertEquals(createsOf(log, name).length, 1, name);
    }
    assertEquals(
      log.filter((entry) => entry.keys.some((key) => key.includes("vaults/"))),
      [],
    );
    const { entries } = await withOutbox(member, serve, (o) => o.entries());
    assertEquals(entries, []);
  },
);

memberTest(
  "a member with a vault file serve does not show them can still work offline",
  async (scratch, serve, member) => {
    const dir = join(member.repoDir, "vaults", "local_encryption");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "default.yaml"), VAULT_FILE);
    await run(scratch, member, serve, "write", "warm");
    await refuseServe(
      serve.origin,
      () => run(scratch, member, serve, "look", "warm"),
    );
    const queued = await withOutbox(member, serve, (o) => o.entries());
    assert(queued.entries.length > 0, "the offline run is saved");
    await run(scratch, member, serve, "write", "warm");
    const left = await withOutbox(member, serve, (o) => o.entries());
    assertEquals(left.entries, []);
  },
);

memberTest(
  "a member's first run of a new name while serve is away is sent once it is back, and later commands work",
  async (scratch, serve, member) => {
    await run(scratch, member, serve, "write", "warm");
    await refuseServe(
      serve.origin,
      () => run(scratch, member, serve, "look", "unborn"),
    );
    const queued = await withOutbox(member, serve, (o) => o.entries());
    assert(queued.entries.length >= 2, "a definition and its data");
    await run(scratch, member, serve, "write", "warm");
    await run(scratch, member, serve, "write", "unborn");
    const log = await serve.log();
    assertEquals(createsOf(log, "unborn").length, 1);
    const left = await withOutbox(member, serve, (o) => o.entries());
    assertEquals(left.entries, []);
  },
);

memberTest(
  "a member who may run a behavior but not read its data keeps what they ran offline, is told what to ask for, and it lands once granted",
  async (scratch, serve, member) => {
    await serve.setGrants([mayRun(serve.modelType.normalized)]);
    await run(scratch, member, serve, "write", "warm");
    await refuseServe(
      serve.origin,
      () => run(scratch, member, serve, "look", "warm"),
    );
    const runs = async () =>
      (await serve.log()).filter(({ partition }) =>
        partition.startsWith("model--")
      );
    // their own first version is not shown back, so nothing vouches for it
    await run(scratch, member, serve, "write", "warm");
    assertEquals((await runs()).length, 2);
    const kept = await withOutbox(member, serve, (o) => o.entries());
    const data = outboxEntryStatusesOf(kept.entries).find(({ code }) =>
      code === "unreadable-moved"
    );
    const asked = data?.reason?.match(/--allow (\w+) --on ([^\s)]+)/);
    assertExists(asked, data?.reason);
    assertEquals([asked[1], asked[2]], ["read", "data:warm"]);

    await serve.setGrants([
      mayRun(serve.modelType.normalized),
      {
        user: "caller",
        actions: [asked[1]],
        ...parseResourceSelector(asked[2]),
      },
    ]);
    await run(scratch, member, serve, "write", "warm");
    const left = await withOutbox(member, serve, (o) => o.entries());
    assertEquals(outboxEntryStatusesOf(left.entries), []);
    const landed = await runs();
    assertEquals(landed.length, 4);
    const [late] = landed.filter(({ txnId }) => txnId === data?.txnId);
    assertExists(late, "what was kept landed");
    // it ran before the version serve holds, which stays the latest
    const rawOf = (keys: readonly string[]) =>
      keys.flatMap((key) => key.match(/\/out\/(\d+)\/raw$/)?.[1] ?? []);
    assertEquals(rawOf(late.keys), ["4", "5"], "itself, then the latest again");
  },
);

memberTest(
  "a new name run offline without the grant for it is kept with what to ask for, and lands once granted",
  async (scratch, serve, member) => {
    await run(scratch, member, serve, "write", "warm");
    await serve.setGrants(mayUse("warm", ["warm"]));
    await refuseServe(
      serve.origin,
      () => run(scratch, member, serve, "look", "ungranted"),
    );
    // twice: the refusal is met again, and never becomes a possible duplicate
    await run(scratch, member, serve, "write", "warm");
    await run(scratch, member, serve, "write", "warm");
    const kept = await withOutbox(member, serve, (o) => o.entries());
    const [create, data] = outboxEntryStatusesOf(kept.entries);
    assertEquals([create.state, create.code], ["rejected", "grant-missing"]);
    const asked = create.reason?.match(/--allow (\w+) --on (\S+)$/);
    assertExists(asked, create.reason);
    assertEquals([data.state, data.waitsFor], ["offline", create.txnId]);
    assertEquals(createsOf(await serve.log(), "ungranted"), []);

    // exactly the grant it names, and the data's as the member had before
    await serve.setGrants([
      ...mayUse("warm", ["warm"]),
      {
        user: "caller",
        actions: [asked[1]],
        ...parseResourceSelector(asked[2]),
      },
    ]);
    await run(scratch, member, serve, "write", "warm");
    const log = await serve.log();
    assertEquals(createsOf(log, "ungranted").length, 1);
    const left = await withOutbox(member, serve, (o) => o.entries());
    assertEquals(left.entries, []);
  },
);

memberTest(
  "a new name of a restricted type run offline is kept, and names the admin access it needs",
  async (scratch, serve, member) => {
    await run(scratch, member, serve, "write", "warm");
    await refuseServe(
      serve.origin,
      () => run(scratch, member, serve, "look", "unborn"),
    );
    await serve.restrict([serve.modelType.normalized]);
    await run(scratch, member, serve, "write", "warm").catch(() => {});
    const kept = await withOutbox(member, serve, (o) => o.entries());
    const create = outboxEntryStatusesOf(kept.entries).find(({ code }) =>
      code === "grant-missing"
    );
    assertExists(create);
    assertStringIncludes(create.reason ?? "", "admin on access:*");
    assert(!create.reason?.includes("--allow run"), create.reason);
  },
);

memberTest(
  "a checkout an older swamp left with a refused change it cannot read back works again, and the change is given up",
  async (scratch, serve, member) => {
    await run(scratch, member, serve, "write", "warm");
    const partition = partitionOf({
      kind: "config",
      definitionKind: "vault",
      name: "default",
    });
    await withOutbox(member, serve, async (outbox) => {
      const chain = await outbox.chain();
      assertExists(chain);
      await outbox.prepare({
        unitId: crypto.randomUUID(),
        base: { seq: 0, txnId: undefined },
        commit: Commit.create({
          seq: 1,
          partition,
          namespace: "",
          txnId: crypto.randomUUID(),
          writer: { host: "gone", pid: 1, instance: crypto.randomUUID() },
          fence: chain.lastFence,
          at: new Date().toISOString(),
          ops: [
            await putOp({
              intent: createIntent({
                kind: "definition.create",
                definition: { kind: "vault", name: "default" },
              }),
              key: RecordKey.create(
                "config/vaults/local_encryption/default.yaml",
              ),
              inline: btoa(VAULT_FILE),
            }),
          ],
        }),
      });
    });
    await run(scratch, member, serve, "write", "warm");
    await run(scratch, member, serve, "write", "after");
    const left = await withOutbox(member, serve, (o) => o.entries());
    assertEquals(left.entries, []);
    assertEquals(createsOf(await serve.log(), "after").length, 1);
  },
);
