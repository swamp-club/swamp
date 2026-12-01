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
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import "../src/domain/models/models.ts";
import { createContext, explicitRepoDir } from "../src/cli/context.ts";
import { setStartupRepo } from "../src/cli/startup_repo.ts";
import { runWorkspacePromote } from "../src/cli/workspace_promote_run.ts";
import { serverLoginHint } from "../src/domain/auth/server_login_hint.ts";
import { UserError } from "../src/domain/errors.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { ItemDigest } from "../src/domain/promotion/item_digest.ts";
import { PromotionItem } from "../src/domain/promotion/promotion_item.ts";
import { PromotionRecord } from "../src/domain/promotion/promotion_record.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { PromotionRecordFileRepository } from "../src/infrastructure/persistence/promotion_record_file_repository.ts";
import type { WorkspacePromoteData } from "../src/libswamp/workspace/promote.ts";
import {
  grant,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import {
  type PromoteHost,
  type PromoteHostOptions,
  READ_REQUESTS,
  removeTree,
  startPromoteHost,
} from "./workspace_promote_fixture.ts";

await initializeLogging({});

const SECRET = "hunter2canary";
const REFERENCE = "${{ vault.get('prod', 'token') }}";
const REPO_ID = "repo-of-edge";
const sensitive = () => z.string().meta({ sensitive: true });

const CREDENTIALS = {
  record: z.record(z.string(), sensitive()),
  array: z.array(sensitive()),
  scalar: sensitive(),
} as const;

const LITERALS: Readonly<Record<keyof typeof CREDENTIALS, unknown>> = {
  record: { a: SECRET },
  array: [SECRET],
  scalar: SECRET,
};

interface Outcome {
  readonly data?: WorkspacePromoteData;
  readonly error?: UserError;
}

interface Promote {
  readonly type: string;
  readonly repo: ServeRepo;
  readonly dir: string;
  readonly config: string;
  behavior(
    side: "here" | "there",
    name: string,
    data?: Record<string, unknown>,
    file?: string,
  ): Promise<void>;
  workflow(
    side: "here" | "there",
    name: string,
    data?: Record<string, unknown>,
  ): Promise<void>;
  run(
    options?:
      & Partial<PromoteHostOptions>
      & {
        existing?: boolean;
        requestedName?: string;
        record?: Recorded;
        /** added to the host's address */
        path?: string;
      },
  ): Promise<Outcome & { host: PromoteHost }>;
}

interface Recorded {
  readonly repoId?: string;
  readonly serverName?: string;
  readonly sent?: readonly PromotionItem[];
}

async function contents(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const entry of walk(dir, { includeDirs: false })) {
    const path = relative(dir, entry.path);
    if (path.split(/[\\/]/)[0] === ".swamp") continue;
    files.set(path, await Deno.readTextFile(entry.path));
  }
  return files;
}

async function withPromote(fn: (p: Promote) => Promise<void>): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-promote-" }),
  );
  const dir = explicitRepoDir(join(root, "edge"));
  const config = join(root, "config");
  const type = ModelType.create(
    `test/promote-${crypto.randomUUID().slice(0, 8)}`,
  );
  const globals = z.object({
    zone: z.string().optional(),
    ...Object.fromEntries(
      Object.entries(CREDENTIALS).map(([name, s]) => [name, s.optional()]),
    ),
  });
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: globals,
    methods: {
      run: {
        description: "runs",
        kind: "read",
        arguments: z.object({
          secret: z.object(
            Object.fromEntries(
              Object.entries(CREDENTIALS).map((
                [name, s],
              ) => [name, s.optional()]),
            ),
          ).optional(),
        }),
        execute: () => Promise.resolve({}),
      },
    },
  });
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.mkdir(config);
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\nrepoId: ${REPO_ID}\n`,
    );
    await Deno.writeTextFile(
      join(config, "workspaces.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaces: [{
          name: "edge",
          path: dir,
          createdAt: "2026-01-01T00:00:00.000Z",
        }],
      }),
    );
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_HOME: join(root, "home"),
        SWAMP_CONFIG_DIR: config,
      },
      () =>
        withServeRepo(async (repo) => {
          const write = async (path: string, data: unknown) => {
            await Deno.mkdir(dirname(path), { recursive: true });
            await Deno.writeTextFile(path, stringifyYaml(data));
          };
          const at = (side: "here" | "there") =>
            side === "here" ? dir : repo.repoDir;
          await fn({
            type: type.normalized,
            repo,
            dir,
            config,
            behavior: (side, name, data = {}, file = name) =>
              write(
                join(at(side), "models", type.normalized, `${file}.yaml`),
                {
                  id: crypto.randomUUID(),
                  name,
                  version: 1,
                  type: type.normalized,
                  tags: {},
                  globalArguments: {},
                  methods: {},
                  ...data,
                },
              ),
            workflow: (side, name, data = {}) => {
              const id = crypto.randomUUID();
              return write(
                join(at(side), "workflows", `workflow-${id}.yaml`),
                {
                  id,
                  name,
                  version: 1,
                  jobs: [{
                    name: "main",
                    steps: [{
                      name: "run",
                      task: {
                        type: "model_method",
                        modelIdOrName: "dns",
                        methodName: "run",
                      },
                    }],
                  }],
                  ...data,
                },
              );
            },
            run: async ({
              existing = true,
              requestedName,
              record,
              path = "",
              ...hostOptions
            } = {}) => {
              const host = startPromoteHost({
                name: "edge",
                repo,
                hosted: { state: "ready", wanted: "active" },
                ...hostOptions,
              });
              await using _host = host;
              if (record !== undefined) {
                await startRecord(host.address, record);
              }
              const before = [await contents(dir), await contents(config)];
              const outcome = await promote(
                dir,
                `${host.address}${path}`,
                existing,
                requestedName,
              );
              assertEquals(
                [await contents(dir), await contents(config)],
                before,
                "a dry run writes nothing here",
              );
              assertEquals(
                host.requests.filter((type) => !READ_REQUESTS.has(type)),
                [],
                "a dry run sends only reads",
              );
              assertEquals(
                JSON.stringify(outcome.data ?? outcome.error?.message)
                  .includes(SECRET),
                false,
              );
              return { ...outcome, host };
            },
          });
        }),
    );
  } finally {
    modelRegistry.invalidateType(type);
    await removeTree(root);
  }
}

async function startRecord(
  address: string,
  { repoId = REPO_ID, serverName = "edge", sent = [] }: Recorded,
): Promise<void> {
  const record = PromotionRecord.start({
    workspace: "edge",
    serverAddress: address,
    repoId,
    serverName,
  });
  for (const item of sent) record.setSent(item, ItemDigest.of(item));
  await new PromotionRecordFileRepository().start(record);
}

async function promote(
  dir: string,
  server: string,
  existing: boolean,
  requestedName: string | undefined,
): Promise<Outcome> {
  const logs: string[] = [];
  const original = console.log;
  console.log = (line: string) => logs.push(line);
  setStartupRepo({ kind: "workspace", name: "edge", repoDir: dir });
  try {
    await runWorkspacePromote(createContext({ json: true, quiet: true }), {
      workspace: "edge",
      server,
      existing,
      ...(requestedName === undefined ? {} : { requestedName }),
    });
    return { data: JSON.parse(logs.join("\n")) };
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return { error };
  } finally {
    setStartupRepo(undefined);
    console.log = original;
  }
}

function item(outcome: Outcome, key: string) {
  assert(outcome.data, outcome.error?.message);
  const found = outcome.data.items.find((i) => i.key === key);
  assert(found, `${key} is in the plan`);
  return found;
}

function sentBehavior(type: string, name: string, zone: string) {
  return PromotionItem.behavior(type, {
    id: crypto.randomUUID(),
    name,
    version: 1,
    tags: {},
    globalArguments: { zone },
    methods: {},
  });
}

const zone = (zone: string) => ({ globalArguments: { zone } });

Deno.test("workspace promote --dry-run: every state, over one connection to the host and one to the workspace", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "same", zone("a"));
    await p.behavior("there", "same", zone("a"));
    await p.behavior("here", "fresh", zone("a"));
    await p.behavior("here", "changed", zone("new"));
    await p.behavior("there", "changed", zone("old"));
    await p.behavior("there", "gone-here", zone("old"));
    await p.behavior("here", "gone-there", zone("old"));
    await p.behavior("here", "server-changed", zone("old"));
    await p.behavior("there", "server-changed", zone("new"));
    await p.behavior("here", "conflict", zone("b"));
    await p.behavior("there", "conflict", zone("c"));
    await p.behavior("there", "servers-own", zone("x"));
    await p.workflow("here", "nightly", { trigger: { schedule: "0 3 * * *" } });
    const outcome = await p.run({
      existing: false,
      record: {
        sent: [
          "changed",
          "gone-here",
          "gone-there",
          "server-changed",
          "conflict",
        ].map((name) => sentBehavior(p.type, name, "old")),
      },
    });
    assert(outcome.data, outcome.error?.message);
    assertEquals(
      Object.fromEntries(
        outcome.data.items.map(({ key, state, action }) => [key, [
          state,
          action,
        ]]),
      ),
      {
        "behavior:same": ["in_sync", "none"],
        "behavior:fresh": ["new", "create_and_edit"],
        "behavior:changed": ["changed", "edit"],
        "behavior:gone-here": ["removed_here", "none"],
        "behavior:gone-there": ["removed_there", "none"],
        "behavior:server-changed": ["server_changed", "none"],
        "behavior:conflict": ["conflict", "none"],
        "workflow:nightly": ["new", "create_and_edit"],
      },
    );
    assertEquals(item(outcome, "workflow:nightly").addsSchedule, true);
    assertEquals(outcome.data.record, "found");
    assertEquals(outcome.host.upgrades, ["/", "/w/edge"]);
  });
});

Deno.test("workspace promote --dry-run: a vault's type is compared without listing its keys", async () => {
  await withPromote(async (p) => {
    for (const dir of [p.dir, p.repo.repoDir]) {
      const id = crypto.randomUUID();
      const path = join(dir, "vaults", "local_encryption", `${id}.yaml`);
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(
        path,
        stringifyYaml({
          id,
          name: "prod",
          type: "local_encryption",
          config: {},
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
    }
    const outcome = await p.run();
    assertEquals(item(outcome, "vault:prod").state, "in_sync");
    assertEquals(outcome.host.requests.includes("vault.list-keys"), false);
  });
});

for (const shape of ["record", "array", "scalar"] as const) {
  const literal = { [shape]: LITERALS[shape] };
  const forms = {
    "a method's argument": {
      methods: { run: { arguments: { secret: literal } } },
    },
    "a global argument": { globalArguments: literal },
  };
  for (const [form, data] of Object.entries(forms)) {
    Deno.test(`workspace promote --dry-run: a literal here in ${form}, a ${shape}, is not sent and is named by its path`, async () => {
      await withPromote(async (p) => {
        await p.behavior("here", "dns", data);
        const found = item(await p.run(), "behavior:dns");
        assertEquals([found.action, found.reason], ["none", "vault_rule"]);
        assertEquals(found.refusedArguments.length > 0, true);
        assert(found.refusedArguments.every((path) => path.includes(shape)));
      });
    });

    Deno.test(`workspace promote --dry-run: a literal there in ${form}, a ${shape}, cannot be compared`, async () => {
      await withPromote(async (p) => {
        await p.behavior("here", "dns", zone("a"));
        await p.behavior("there", "dns", data);
        const found = item(await p.run(), "behavior:dns");
        assertEquals([found.action, found.reason], ["none", "cannot_compare"]);
        assertEquals(found.incomparable?.reason, "no_definition");
      });
    });
  }
}

Deno.test("workspace promote --dry-run: vault references in sensitive arguments are compared", async () => {
  await withPromote(async (p) => {
    const data = {
      globalArguments: { scalar: REFERENCE },
      methods: { run: { arguments: { secret: { array: [REFERENCE] } } } },
    };
    await p.behavior("here", "dns", data);
    await p.behavior("there", "dns", data);
    assertEquals(item(await p.run(), "behavior:dns").state, "in_sync");
  });
});

Deno.test("workspace promote --dry-run: a listing that fails stops", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns");
    const { error } = await p.run({
      changeCtx: (ctx) => {
        ctx.repoContext = {
          ...ctx.repoContext,
          vaultConfigRepo: undefined as never,
        };
      },
    });
    assert(error);
    assertStringIncludes(error.message, "vault_search_failed");
  });
});

Deno.test("workspace promote --dry-run: an item a listing names whose read fails is reported and never new", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("a"));
    await p.behavior("there", "dns", zone("b"));
    const outcome = await p.run({
      before: ({ type }) => {
        if (type !== "model.get") return;
        Deno.removeSync(
          join(p.repo.repoDir, "models", p.type, "dns.yaml"),
        );
      },
    });
    const found = item(outcome, "behavior:dns");
    assertEquals([found.action, found.reason], ["none", "cannot_compare"]);
    assertEquals(found.incomparable?.reason, "refused");
    assert(found.incomparable?.code);
  });
});

Deno.test("workspace promote --dry-run: two server behaviors of one name are not read and not sent", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("a"));
    await p.behavior("there", "dns", zone("b"), "one");
    await p.behavior("there", "dns", zone("c"), "two");
    const outcome = await p.run();
    const found = item(outcome, "behavior:dns");
    assertEquals([found.action, found.reason], ["none", "cannot_compare"]);
    assertEquals(found.incomparable?.reason, "duplicated");
    assertEquals(outcome.host.requests.includes("model.get"), false);
  });
});

Deno.test("workspace promote --dry-run: a record of another repo is reported and not used", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("a"));
    await p.behavior("there", "dns", zone("b"));
    const record = {
      repoId: "another",
      sent: [sentBehavior(p.type, "dns", "b")],
    };
    const refused = await p.run({ existing: false, record });
    assertEquals(refused.error?.code, "already_exists");
    const outcome = await p.run({ record });
    assertEquals(outcome.data?.record, "other_repo");
    assertEquals(item(outcome, "behavior:dns").state, "conflict");
  });
});

Deno.test("workspace promote --dry-run: one repoId expression that resolves to two ids shares no record", async () => {
  await withPromote(async (p) => {
    await Deno.writeTextFile(
      join(p.dir, ".swamp.yaml"),
      "swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\nrepoId: ${{ env.SWAMP_TEST_PROMOTE_REPO_ID }}\n",
    );
    const repoId = crypto.randomUUID();
    const record = { repoId };
    const recordAs = (id: string) =>
      withMockedEnv(
        { SWAMP_TEST_PROMOTE_REPO_ID: id },
        async () => (await p.run({ record })).data?.record,
      );
    assertEquals(await recordAs(repoId), "found");
    assertEquals(await recordAs(crypto.randomUUID()), "other_repo");
  });
});

Deno.test("workspace promote --dry-run: --name defaults to the record's, and another needs --existing", async () => {
  await withPromote(async (p) => {
    const record = { serverName: "edge-prod" };
    const hosted = { name: "edge-prod", record };
    assertEquals(
      (await p.run({ ...hosted, existing: false })).data?.serverName,
      "edge-prod",
    );
    const other = { name: "edge", requestedName: "edge", record };
    assertEquals(
      (await p.run({ ...other, existing: false })).error?.code,
      "already_exists",
    );
    assertEquals((await p.run(other)).data?.serverName, "edge");
  });
});

Deno.test("workspace promote --dry-run: a workspace that is missing or not ready stops before its serve is asked", async () => {
  await withPromote(async (p) => {
    for (
      const [hosted, code, command] of [
        [undefined, "not_found", "swamp serve workspace create edge"],
        [
          { state: "stopped", wanted: "suspended" },
          "workspace_not_ready",
          "swamp serve workspace resume edge",
        ],
      ] as const
    ) {
      const { error, host } = await p.run({ hosted });
      assertEquals(error?.code, code);
      assertStringIncludes(error!.message, command);
      assertStringIncludes(error!.message, host.address);
      assertEquals(host.upgrades, ["/"]);
    }
  });
});

Deno.test("workspace promote --dry-run: a workspace that cannot be sent whole asks no server", async () => {
  await withPromote(async (p) => {
    const path = join(p.dir, "extensions", "models", "own.ts");
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, "export {};\n");
    const { error, host } = await p.run();
    assertEquals(error?.code, "workspace_refused");
    assertStringIncludes(error!.message, "own.ts");
    assertEquals(host.upgrades, []);
  });
});

Deno.test("workspace promote --dry-run: a token in the env that --server binds to the host never reaches the workspace", async () => {
  await withPromote(async (p) => {
    const file = join(dirname(p.dir), "token");
    await Deno.writeTextFile(file, "ops.hunter2");
    for (
      const env of [
        { SWAMP_SERVER_TOKEN: "ops.hunter2" },
        { SWAMP_SERVER_TOKEN_FILE: file },
      ]
    ) {
      const { data, host } = await withMockedEnv(env, () => p.run());
      assert(data);
      assertEquals(host.upgrades, ["/", "/w/edge"]);
      assertEquals(host.credentials, ["Bearer ops.hunter2", ""]);
      const hint = serverLoginHint(`${host.address}/w/edge`);
      assertStringIncludes(hint, `it is for the host at ${host.address}`);
      assertEquals(hint.includes(".swamp.yaml"), false);
    }
  });
});

Deno.test("workspace promote --dry-run: a path that is not the host's stops before anything is compared with the root", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("a"));
    for (const path of ["/foo", "/W/edge", "//w//edge"]) {
      const { error, host } = await p.run({ path });
      assertEquals(error?.code, "wrong_workspace", path);
      assertEquals(host.upgrades.length, 1);
      assertEquals(host.requests, ["workspace.get"]);
    }
  });
});

Deno.test("workspace promote --dry-run: a listing grants deny is named with the grant that gives it", async () => {
  await withPromote(async (p) => {
    const read = (kind: "model" | "vault" | "workflow") =>
      grant({ actions: ["read"], resource: { kind, pattern: "*" } });
    const held = [];
    for (
      const [kind, listing, needed] of [
        ["model", "extensions", "behavior:*"],
        ["vault", "vaults", "vault:*"],
        ["workflow", "workflows", "workflow:*"],
      ] as const
    ) {
      const { error } = await p.run({ grants: [...held] });
      assertEquals(error?.code, "unauthorized");
      assertStringIncludes(error!.message, `did not list its ${listing}`);
      assertStringIncludes(error!.message, `read on ${needed}`);
      held.push(read(kind));
    }
    assert((await p.run({ grants: held })).data);
  });
});

Deno.test("workspace promote --dry-run: a type that is not loaded is told as that and not as a literal", async () => {
  await withPromote(async (p) => {
    const gone = `@test/gone-${crypto.randomUUID().slice(0, 8)}`;
    const path = join(p.dir, "models", gone, "dns.yaml");
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      stringifyYaml({
        id: crypto.randomUUID(),
        name: "dns",
        version: 1,
        type: gone,
        tags: {},
        globalArguments: {},
        methods: {},
      }),
    );
    const found = item(await p.run(), "behavior:dns");
    assertEquals(found.reason, "type_not_loaded");
    assertEquals(found.unloadedType, gone);
    assertEquals(found.refusedArguments, []);
  });
});
