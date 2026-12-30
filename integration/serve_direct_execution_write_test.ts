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
import { z } from "zod";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const NAME = "regional";

async function withRegionType(
  fn: (type: ModelType, ran: string[]) => Promise<void>,
): Promise<void> {
  const ran: string[] = [];
  const type = ModelType.create(
    `test/regional-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    globalArguments: z.object({
      region: z.string(),
      zone: z.string().optional(),
    }),
    methods: {
      ping: {
        description: "records that it ran",
        kind: "read",
        arguments: z.object({}),
        execute: () => {
          ran.push("ping");
          return Promise.resolve({});
        },
      },
    },
  });
  try {
    await fn(type, ran);
  } finally {
    modelRegistry.invalidateType(type);
  }
}

// named grants, so a write decided on the type or on another name fails
function grants(type: ModelType, writable: boolean): Grant[] {
  return [
    grant({
      actions: ["read", "run"],
      resource: { kind: "model", pattern: NAME },
    }),
    grant({
      actions: ["run"],
      resource: { kind: "model", pattern: type.normalized },
    }),
    ...(writable
      ? [grant({
        actions: ["write"],
        resource: { kind: "model", pattern: NAME },
      })]
      : []),
  ];
}

function directRun(type: ModelType, region: string, zone?: string) {
  return {
    type: "model.method.run",
    id: crypto.randomUUID(),
    payload: {
      modelIdOrName: NAME,
      methodName: "ping",
      typeArg: type.normalized,
      definitionName: NAME,
      inputs: { region, ...(zone === undefined ? {} : { zone }) },
    },
  };
}

// a refusal decided during the run arrives as the run's error event
function runErrorCode(frames: Frame[]): string | undefined {
  for (const frame of frames) {
    const event = frame.event as
      | { kind?: string; error?: { code?: string } }
      | undefined;
    if (event?.kind === "error") return event.error?.code;
  }
  return errorFrame(frames)?.error?.code;
}

async function storedGlobals(repo: ServeRepo): Promise<unknown> {
  const found = await repo.repoContext.definitionRepo.findByNameGlobal(NAME);
  return found?.definition.globalArguments;
}

async function storedRegion(repo: ServeRepo): Promise<unknown> {
  const found = await repo.repoContext.definitionRepo.findByNameGlobal(NAME);
  return found ? found.definition.globalArguments.region : null;
}

for (const detached of [false, true]) {
  const path = detached ? "detached" : "synchronous";

  Deno.test(`serve direct execution (${path}): creating a behavior needs write on it`, async () => {
    await withRegionType(async (type, ran) => {
      await withServeRepo(async (repo) => {
        const runOnly = createServeCtx(repo, grants(type, false), {
          detached,
        });
        const refused = await sendRequest(
          runOnly,
          directRun(type, "eu"),
          undefined,
          { awaitRuns: detached },
        );
        assertEquals(runErrorCode(refused), "unauthorized");
        assertEquals(await storedRegion(repo), null);
        assertEquals(ran, []);

        const writer = createServeCtx(repo, grants(type, true), { detached });
        const created = await sendRequest(
          writer,
          directRun(type, "eu"),
          undefined,
          { awaitRuns: detached },
        );
        assertEquals(runErrorCode(created), undefined);
        assertEquals(await storedRegion(repo), "eu");
        assertEquals(ran, ["ping"]);
      });
    });
  });

  Deno.test(`serve direct execution (${path}): changing a behavior's global arguments needs write, running it unchanged does not`, async () => {
    await withRegionType(async (type, ran) => {
      await withServeRepo(async (repo) => {
        await repo.repoContext.definitionRepo.save(
          type,
          Definition.create({
            name: NAME,
            type: type.normalized,
            globalArguments: { region: "us" },
          }),
        );
        const runOnly = createServeCtx(repo, grants(type, false), {
          detached,
        });

        const changed = await sendRequest(
          runOnly,
          directRun(type, "eu"),
          undefined,
          { awaitRuns: detached },
        );
        assertEquals(runErrorCode(changed), "unauthorized");
        assertEquals(await storedRegion(repo), "us");
        assertEquals(ran, []);

        const unchanged = await sendRequest(
          runOnly,
          directRun(type, "us"),
          undefined,
          { awaitRuns: detached },
        );
        assertEquals(runErrorCode(unchanged), undefined);
        assertEquals(ran, ["ping"]);
      });
    });
  });

  Deno.test(`serve direct execution (${path}): leaving out a global argument an earlier run gave drops it, and needs write`, async () => {
    await withRegionType(async (type, ran) => {
      await withServeRepo(async (repo) => {
        const send = async (writable: boolean, region: string, zone?: string) =>
          runErrorCode(
            await sendRequest(
              createServeCtx(repo, grants(type, writable), { detached }),
              directRun(type, region, zone),
              undefined,
              { awaitRuns: detached },
            ),
          );
        assertEquals(await send(true, "eu", "a"), undefined);

        assertEquals(await send(false, "eu"), "unauthorized");
        assertEquals(await storedGlobals(repo), { region: "eu", zone: "a" });
        assertEquals(ran, ["ping"]);

        assertEquals(await send(false, "eu", "a"), undefined);
        assertEquals(await send(true, "eu"), undefined);
        assertEquals(await storedGlobals(repo), { region: "eu" });
        assertEquals(ran, ["ping", "ping", "ping"]);
      });
    });
  });
}

Deno.test("serve workflow run: a direct step leaving out a global argument an earlier run gave drops it", async () => {
  await withRegionType(async (type, ran) => {
    await withServeRepo(async (repo) => {
      const ctx = createServeCtx(repo, [
        grant({}),
        grant({ resource: { kind: "workflow", pattern: "*" } }),
      ]);
      for (
        const [name, globals] of [
          ["both", { region: "eu", zone: "a" }],
          ["one", { region: "eu" }],
        ] as const
      ) {
        await repo.repoContext.workflowRepo.save(Workflow.create({
          name,
          jobs: [Job.create({
            name: "main",
            steps: [Step.create({
              name: "ping",
              task: StepTask.directExecution(
                type.normalized,
                NAME,
                "ping",
                {},
                globals,
              ),
            })],
          })],
        }));
        const frames = await sendRequest(ctx, {
          type: "workflow.run",
          id: crypto.randomUUID(),
          payload: { workflowIdOrName: name },
        });
        assertEquals(runErrorCode(frames), undefined);
        assertEquals(await storedGlobals(repo), globals);
      }
      assertEquals(ran, ["ping", "ping"]);
    });
  });
});

async function authored(repo: ServeRepo, type: ModelType): Promise<string> {
  const { definitionRepo } = repo.repoContext;
  const definition = Definition.create({
    name: NAME,
    type: type.normalized,
    globalArguments: { region: "us", zone: "a" },
  });
  await definitionRepo.save(type, definition);
  return definitionRepo.getPath(type, definition.id);
}

for (const detached of [false, true]) {
  Deno.test(
    `serve direct execution (${
      detached ? "detached" : "synchronous"
    }): a writer's other argument over models/ holds for that run only, and the run names it`,
    async () => {
      await withRegionType(async (type, ran) => {
        await withServeRepo(async (repo) => {
          const path = await authored(repo, type);
          const before = await Deno.readTextFile(path);
          const frames = await sendRequest(
            createServeCtx(repo, grants(type, true), { detached }),
            directRun(type, "secret-eu"),
            undefined,
            { awaitRuns: detached },
          );
          assertEquals(runErrorCode(frames), undefined);
          assertEquals(ran, ["ping"]);
          assertEquals(await Deno.readTextFile(path), before);
          const [output] = await repo.repoContext.outputRepo.findAll(type);
          assertEquals(output.provenance.runOnlyArguments, ["region"]);
          if (detached) return;
          const kinds = frames.map((f) =>
            (f.event as { kind?: string } | undefined)?.kind
          );
          assertEquals(kinds.includes("global_args_updated"), false);
          const said = frames.map((f) => f.event as Record<string, unknown>)
            .find((e) => e?.kind === "global_args_run_only");
          assertEquals(said?.argumentNames, ["region"]);
          assertEquals(said?.definitionPath, path);
          assertEquals(JSON.stringify(said).includes("secret-eu"), false);
        });
      });
    },
  );
}

Deno.test("serve direct execution: a restricted type's argument is changed for one run only by an admin", async () => {
  await withRegionType(async (type, ran) => {
    await withServeRepo(async (repo) => {
      await authored(repo, type);
      const send = async (admin: boolean) =>
        runErrorCode(
          await sendRequest(
            createServeCtx(repo, [
              ...grants(type, true),
              ...(admin
                ? [grant({
                  actions: ["admin"],
                  resource: { kind: "access", pattern: "*" },
                })]
                : []),
            ], { restrictedModelTypes: [type.normalized] }),
            directRun(type, "eu"),
          ),
        );
      assertEquals(await send(false), "unauthorized");
      assertEquals(ran, []);
      assertEquals(await send(true), undefined);
      assertEquals(ran, ["ping"]);
      assertEquals(await storedRegion(repo), "us");
    });
  });
});

Deno.test("serve direct execution: a restricted type's definition is saved only for an admin", async () => {
  await withRegionType(async (type, ran) => {
    await withServeRepo(async (repo) => {
      const admin = createServeCtx(repo, [
        ...grants(type, true),
        grant({
          actions: ["admin"],
          resource: { kind: "access", pattern: "*" },
        }),
      ], { restrictedModelTypes: [type.normalized] });
      const created = await sendRequest(admin, directRun(type, "eu"));
      assertEquals(runErrorCode(created), undefined);
      assertEquals(await storedRegion(repo), "eu");
      assert(ran.length === 1);

      const writer = createServeCtx(repo, grants(type, true), {
        restrictedModelTypes: [type.normalized],
      });
      const refused = await sendRequest(writer, directRun(type, "ap"));
      assertEquals(runErrorCode(refused), "unauthorized");
      assertEquals(await storedRegion(repo), "eu");
    });
  });
});

Deno.test("serve workflow run: a direct step's other argument over models/ holds for that step only", async () => {
  await withRegionType(async (type, ran) => {
    await withServeRepo(async (repo) => {
      const path = await authored(repo, type);
      const before = await Deno.readTextFile(path);
      await repo.repoContext.workflowRepo.save(Workflow.create({
        name: "w",
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "ping",
            task: StepTask.directExecution(type.normalized, NAME, "ping", {}, {
              region: "eu",
            }),
          })],
        })],
      }));
      const frames = await sendRequest(
        createServeCtx(repo, [
          grant({}),
          grant({ resource: { kind: "workflow", pattern: "*" } }),
        ]),
        {
          type: "workflow.run",
          id: crypto.randomUUID(),
          payload: { workflowIdOrName: "w" },
        },
      );
      assertEquals(runErrorCode(frames), undefined);
      assertEquals(ran, ["ping"]);
      assertEquals(await Deno.readTextFile(path), before);
      const [output] = await repo.repoContext.outputRepo.findAll(type);
      assertEquals(output.provenance.runOnlyArguments, ["region"]);
    });
  });
});
