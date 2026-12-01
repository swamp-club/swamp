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

import { assert, assertEquals } from "@std/assert";
import { stringify as stringifyYaml } from "@std/yaml";
import { z } from "zod";
import "../src/domain/models/models.ts";
import type {
  BridgeFrame,
  BridgePort,
  HostMessage,
} from "../packages/app-sdk/bridge.ts";
import { AppBroker } from "../packages/dashboard/src/apps/broker.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { PromotionItem } from "../src/domain/promotion/promotion_item.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  CALLER,
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  saveWorkflow,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const SECRET = "hunter2canary";
const REFERENCE = "${{ vault.get('prod', 'token') }}";
const secret = () => z.string().meta({ sensitive: true });

const READ = grant({ actions: ["read"] });
const READ_WRITE = grant({ actions: ["read", "write", "tag"] });
const ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

const ARGUMENTS = z.object({
  token: secret().optional(),
  list: z.array(secret()).optional(),
  entries: z.record(z.string(), secret()).optional(),
  region: z.string().optional(),
});

async function withType(
  fn: (type: ModelType) => Promise<void>,
  globalArguments: z.ZodTypeAny = ARGUMENTS,
): Promise<void> {
  const type = ModelType.create(`test/get-${crypto.randomUUID().slice(0, 8)}`);
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments,
    methods: {
      run: {
        description: "",
        kind: "read",
        arguments: ARGUMENTS,
        execute: () => Promise.resolve({}),
      },
    },
  });
  try {
    await fn(type);
  } finally {
    modelRegistry.invalidateType(type);
  }
}

async function save(
  repo: ServeRepo,
  type: ModelType,
  data: Record<string, unknown> = {},
): Promise<Definition> {
  const definition = Definition.create({
    name: `m-${crypto.randomUUID().slice(0, 8)}`,
    ...data,
  });
  await repo.repoContext.definitionRepo.save(type, definition);
  return definition;
}

/** stores what the save guard would refuse, by unloading the type */
async function saveUnguarded(
  repo: ServeRepo,
  type: ModelType,
  data: Record<string, unknown>,
): Promise<Definition> {
  const loaded = modelRegistry.get(type)!;
  modelRegistry.invalidateType(type);
  try {
    return await save(repo, type, data);
  } finally {
    modelRegistry.register(loaded);
  }
}

async function replyData(
  ctx: ConnectionContext,
  type: string,
  payload: Record<string, unknown>,
  id: string = crypto.randomUUID(),
): Promise<Record<string, unknown>> {
  const frames: Frame[] = await sendRequest(ctx, { type, id, payload });
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  return frames[0].payload!.data as Record<string, unknown>;
}

async function getDefinition(
  ctx: ConnectionContext,
  name: string,
  id?: string,
): Promise<Record<string, unknown> | undefined> {
  const data = await replyData(ctx, "model.get", {
    modelIdOrName: name,
    withDefinition: true,
  }, id);
  return data.definition as Record<string, unknown> | undefined;
}

Deno.test("model.get: a caller with read and write gets back what an edit saved", async () => {
  await withServeRepo((repo) =>
    withType(async (type) => {
      const model = await save(repo, type);
      const edited = {
        id: model.id,
        name: model.name,
        type: type.normalized,
        typeVersion: "2026.01.01.1",
        description: "edited",
        version: 2,
        tags: { env: "dev" },
        globalArguments: { token: REFERENCE, region: "us" },
        methods: { run: { arguments: { list: [REFERENCE] } } },
        inputs: { properties: { region: { type: "string", default: "us" } } },
        checks: { skip: ["slow"] },
      };
      const ctx = createServeCtx(repo, [
        READ_WRITE,
        grant({
          actions: ["read"],
          resource: { kind: "vault", pattern: "*" },
        }),
        ADMIN,
      ]);
      await replyData(ctx, "model.edit", {
        modelIdOrName: model.name,
        content: stringifyYaml(edited),
      });
      const definition = await getDefinition(ctx, model.name);
      assertEquals(
        definition,
        PromotionItem.behavior(type.normalized, edited).content,
      );
      const stored = await repo.repoContext.definitionRepo.findByName(
        type,
        model.name,
      );
      assert(
        PromotionItem.behavior(type.normalized, definition).equals(
          PromotionItem.behavior(type.normalized, stored!.toData()),
        ),
      );
    })
  );
});

Deno.test("model.get: only a caller who may also edit the behavior gets its definition", async () => {
  await withServeRepo((repo) =>
    withType(async (type) => {
      const model = await save(repo, type, {
        globalArguments: { token: REFERENCE },
        tags: { env: "prod" },
      });
      const deny = grant({ effect: "deny", actions: ["write"] });
      for (
        const [label, grants, expected] of [
          ["read", [READ], false],
          ["read and write", [READ_WRITE], true],
          ["read and run", [grant({ actions: ["read", "run"] })], false],
          ["a deny on write", [READ_WRITE, deny], false],
          ["a deny on write, admin", [READ, ADMIN, deny], false],
          ["admin", [ADMIN], true],
          [
            "write on another behavior",
            [
              READ,
              grant({
                actions: ["write"],
                resource: { kind: "model", pattern: "other" },
              }),
            ],
            false,
          ],
          [
            "write under a condition it fails",
            [
              READ,
              grant({ actions: ["write"], condition: 'tags.env == "dev"' }),
            ],
            false,
          ],
        ] as const
      ) {
        const data = await replyData(
          createServeCtx(repo, [...grants]),
          "model.get",
          {
            modelIdOrName: model.name,
            withDefinition: true,
          },
        );
        assertEquals("definition" in data, expected, label);
        assertEquals(data.globalArguments, { token: "***" }, label);
      }
      assert(await getDefinition(createServeCtx(repo), model.name));
    })
  );
});

Deno.test("model.get and workflow.get: a request that does not ask for the definition gets the reply it got before", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "unasked");
    const workflow = await saveWorkflow(repo, "flow", model);
    for (const ctx of [createServeCtx(repo), createServeCtx(repo, [ADMIN])]) {
      for (
        const [type, payload] of [
          ["model.get", { modelIdOrName: model.name }],
          ["workflow.get", { workflowIdOrName: workflow.name }],
        ] as const
      ) {
        const asked = await replyData(ctx, type, {
          ...payload,
          withDefinition: true,
        });
        const { definition, ...rest } = asked;
        assert(definition, type);
        for (const flag of [{}, { withDefinition: false }]) {
          assertEquals(
            await replyData(ctx, type, { ...payload, ...flag }),
            rest,
          );
        }
      }
    }
  });
});

Deno.test("model.get: no request of an app and no integration gets a definition", async () => {
  await withServeRepo((repo) =>
    withType(async (type) => {
      const model = await save(repo, type);
      const ctx = createServeCtx(repo, [READ_WRITE, ADMIN]);
      assertEquals(await getDefinition(ctx, model.name, "app:1"), undefined);
      const frames = await sendRequest(
        ctx,
        {
          type: "model.get",
          id: crypto.randomUUID(),
          payload: { modelIdOrName: model.name, withDefinition: true },
        },
        CALLER,
        { client: "integration:app" },
      );
      assertEquals(errorFrame(frames)?.error?.code, "unauthorized");
      assert(!JSON.stringify(frames).includes('"definition"'));
    })
  );
});

Deno.test("model.get: the id the apps broker sends is one serve gives no definition", async () => {
  const host: BridgePort = {
    onmessage: null,
    postMessage: (_message: HostMessage) => {},
    close: () => {},
  } as BridgePort;
  const sent: BridgeFrame[] = [];
  new AppBroker(host, {
    app: {
      name: "@acme/cost",
      title: "Cost",
      local: false,
      capabilities: ["catalog:read"],
      run: [],
      methods: [],
    },
    theme: { mode: "light", tokens: {} },
    connected: true,
    path: "/",
    host: {
      sendFrame: (frame) => sent.push(frame),
      isHttpRead: () => false,
      request: () => Promise.resolve({}),
      subscribeHealth: () => () => {},
      navigate: () => {},
      close: () => {},
    },
  });
  await withServeRepo((repo) =>
    withType(async (type) => {
      const model = await save(repo, type);
      host.onmessage?.({
        data: {
          kind: "frame",
          frame: {
            type: "model.get",
            id: "chosen",
            payload: { modelIdOrName: model.name, withDefinition: true },
          },
        },
      });
      assertEquals(sent.length, 1);
      const ctx = createServeCtx(repo, [READ_WRITE]);
      assertEquals(
        await getDefinition(ctx, model.name, sent[0].id),
        undefined,
      );
      assert(await getDefinition(ctx, model.name));
    })
  );
});

Deno.test("model.get: a restricted type needs the admin its edit needs, and a control-plane record never has a definition", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "restricted");
    const options = { restrictedModelTypes: [repo.modelType.normalized] };
    const definitionFor = (grants: ReturnType<typeof grant>[]) =>
      getDefinition(createServeCtx(repo, grants, options), model.name);
    assertEquals(await definitionFor([READ_WRITE]), undefined);
    assert(await definitionFor([READ_WRITE, ADMIN]));
    assertEquals(
      await definitionFor([
        READ,
        ADMIN,
        grant({ effect: "deny", actions: ["write"] }),
      ]),
      undefined,
    );

    const group = Definition.create({ name: "ops-group" });
    await repo.repoContext.definitionRepo.save(
      ModelType.create("swamp/group"),
      group,
    );
    assertEquals(
      await getDefinition(createServeCtx(repo, [ADMIN]), group.name),
      undefined,
    );
  }, { scopedType: true });
});

Deno.test("model.get: a retag between the read check and the read is decided on the definition returned", async () => {
  await withServeRepo((repo) =>
    withType(async (type) => {
      const model = await save(repo, type, { tags: { env: "dev" } });
      const retagged = Definition.fromData({
        ...model.toData(),
        tags: { env: "prod" },
      });
      let lookups = 0;
      const definitionRepo = new Proxy(repo.repoContext.definitionRepo, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          if (
            key !== "findByNameGlobal" && key !== "findByNameGlobalFromIndex"
          ) {
            return value.bind(target);
          }
          return (name: string) =>
            lookups++ === 0
              ? value.call(target, name)
              : Promise.resolve({ definition: retagged, type });
        },
      });
      for (
        const [first, second] of [["read", "write"], ["write", "read"]] as const
      ) {
        lookups = 0;
        const ctx = createServeCtx(
          { ...repo, repoContext: { ...repo.repoContext, definitionRepo } },
          [
            grant({ actions: [first] }),
            grant({ actions: [second], condition: 'tags.env == "dev"' }),
          ],
        );
        const data = await replyData(ctx, "model.get", {
          modelIdOrName: model.name,
          withDefinition: true,
        });
        assertEquals(data.tags, { env: "prod" });
        assert(!("definition" in data), second);
        assert(lookups >= 2);
      }
    })
  );
});

Deno.test("model.get: a refused value, global or of a method, in a scalar, an array and a record, is never in a reply", async () => {
  await withServeRepo((repo) =>
    withType(async (type) => {
      const ctx = createServeCtx(repo, [READ_WRITE, ADMIN]);
      for (
        const args of [
          { token: SECRET },
          { token: `\${{ literal('${SECRET}') }}` },
          { list: [REFERENCE, SECRET] },
          { entries: { key: SECRET } },
        ]
      ) {
        for (
          const held of [
            { globalArguments: args },
            { methods: { run: { arguments: args } } },
          ]
        ) {
          const model = await saveUnguarded(repo, type, held);
          const data = await replyData(ctx, "model.get", {
            modelIdOrName: model.name,
            withDefinition: true,
          });
          assert(!("definition" in data), JSON.stringify(held));
          assert(!JSON.stringify(data).includes(SECRET));
        }
      }
      for (const keyword of ["default", "enum"]) {
        const model = await save(repo, type, {
          inputs: { properties: { token: { [keyword]: [SECRET] } } },
        });
        const data = await replyData(ctx, "model.get", {
          modelIdOrName: model.name,
          withDefinition: true,
        });
        assert(!JSON.stringify(data).includes(SECRET), keyword);
      }
    })
  );
});

Deno.test("model.get: an input default that a reshaping global schema moves into a sensitive argument is never in a reply", async () => {
  const plain = z.object({
    plain: z.string().optional(),
    token: z.string().optional(),
  });
  for (
    const globals of [
      plain.overwrite(({ plain }) => ({ token: plain })),
      plain.overwrite(({ plain }) => ({ token: plain })).optional(),
      z.record(z.string().toLowerCase(), z.string()),
    ]
  ) {
    await withServeRepo((repo) =>
      withType(async (type) => {
        const model = await save(repo, type, {
          inputs: { properties: { plain: { default: SECRET } } },
        });
        const data = await replyData(
          createServeCtx(repo, [READ_WRITE]),
          "model.get",
          { modelIdOrName: model.name, withDefinition: true },
        );
        assert(!("definition" in data));
        assert(!JSON.stringify(data).includes(SECRET));
      }, globals)
    );
  }
});

Deno.test("model.get: a type that is not loaded gives no definition and the read still answers", async () => {
  await withServeRepo(async (repo) => {
    const model = await save(repo, repo.modelType);
    modelRegistry.invalidateType(repo.modelType);
    const data = await replyData(
      createServeCtx(repo, [READ_WRITE, ADMIN]),
      "model.get",
      { modelIdOrName: model.name, withDefinition: true },
    );
    assertEquals(data.name, model.name);
    assert(!("definition" in data));
  });
});

Deno.test("workflow.get: a reader gets the definition an edit saved, whole", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "step-model");
    const workflow = await saveWorkflow(repo, "flow", model);
    const edited = {
      ...JSON.parse(JSON.stringify(workflow.toData())),
      description: "edited",
      concurrency: 2,
      vaults: ["prod"],
    };
    const ctx = createServeCtx(repo);
    await replyData(ctx, "workflow.edit", {
      workflowIdOrName: workflow.name,
      content: stringifyYaml(edited),
    });
    const reader = createServeCtx(repo, [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "flow" },
      }),
    ]);
    const data = await replyData(reader, "workflow.get", {
      workflowIdOrName: workflow.name,
      withDefinition: true,
    });
    assertEquals(data.definition, edited);
    const app = await replyData(
      reader,
      "workflow.get",
      { workflowIdOrName: workflow.name, withDefinition: true },
      "app:1",
    );
    assert(!("definition" in app));

    const refused = await sendRequest(createServeCtx(repo, [READ]), {
      type: "workflow.get",
      id: crypto.randomUUID(),
      payload: { workflowIdOrName: workflow.name, withDefinition: true },
    });
    assertEquals(errorFrame(refused)?.error?.code, "unauthorized");
    assert(!JSON.stringify(refused).includes("definition"));
  });
});
