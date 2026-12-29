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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import type { MethodContext, ModelDefinition } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import {
  NodeLocalRunError,
  runMethodOnThisNode,
} from "./node_local_method_run.ts";

const TYPE = ModelType.create("@test/node-local");
const INSTANCE_ID = "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11";

type Body = (context: MethodContext) => Promise<void>;

function modelWith(bodies: Record<string, Body>): ModelDefinition {
  const methods: ModelDefinition["methods"] = {};
  for (const [name, body] of Object.entries(bodies)) {
    methods[name] = {
      description: name,
      arguments: z.object({}),
      execute: async (_args, context) => {
        await body(context);
        return {};
      },
    };
  }
  return {
    type: TYPE,
    version: "2026.12.18.1",
    globalArguments: z.object({}),
    resources: {
      sbom: {
        schema: z.object({}).passthrough(),
        lifetime: "infinite",
        garbageCollection: 1,
      },
      secret: {
        schema: z.object({}).passthrough(),
        lifetime: "infinite",
        garbageCollection: 1,
        sensitiveOutput: true,
      },
    },
    files: {
      log: {
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 1,
      },
    },
    methods,
  };
}

async function withRepoDir(fn: (repoDir: string) => Promise<void>) {
  const repoDir = await Deno.makeTempDir({ prefix: "node-local-run-" });
  try {
    await fn(repoDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

function run(
  repoDir: string,
  bodies: Record<string, Body>,
  method: string,
  extra: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  const model = modelWith(bodies);
  return runMethodOnThisNode({
    modelType: TYPE.normalized,
    method,
    definitionName: "@test/node-local/sbom",
    repoDir,
    instanceId: INSTANCE_ID,
    lookupModel: (type) =>
      Promise.resolve(type.normalized === TYPE.normalized ? model : undefined),
    logger: getLogger(["test", "node-local"]),
    ...extra,
  });
}

Deno.test("runMethodOnThisNode: returns the resources written, the context naming this serve instance", async () => {
  await withRepoDir(async (repoDir) => {
    let seen: MethodContext | undefined;
    const result = await run(repoDir, {
      collect: async (context) => {
        seen = context;
        await context.writeResource!("sbom", "sbom", {
          instance: context.serve?.instanceId,
          packages: ["a", "b"],
        });
      },
    }, "collect");
    assertEquals(result.resources, [{
      specName: "sbom",
      name: "sbom",
      content: { instance: INSTANCE_ID, packages: ["a", "b"] },
    }]);
    assertEquals(seen?.serve, { instanceId: INSTANCE_ID });
    assertEquals(seen?.definition.name, "@test/node-local/sbom");
    assertEquals(seen?.globalArgs, {});
    assertEquals([...Deno.readDirSync(repoDir)], []);
  });
});

Deno.test("runMethodOnThisNode: refuses file writers, nested runs, gates, vault and definition access", async () => {
  await withRepoDir(async (repoDir) => {
    const refusals: string[] = [];
    const note = async (fn: () => Promise<unknown> | unknown) => {
      try {
        const value = await fn();
        refusals.push(JSON.stringify(value));
      } catch (error) {
        refusals.push((error as Error).message);
      }
    };
    await run(repoDir, {
      collect: async (context) => {
        await note(() => context.createFileWriter!("log", "log"));
        await note(() =>
          context.runModel!({ definition: "other", method: "run" })
        );
        await note(() =>
          context.approveWorkflowGate!(
            {
              runId: "r",
              stepName: "s",
            } as Parameters<
              NonNullable<MethodContext["approveWorkflowGate"]>
            >[0],
          )
        );
        await note(() => context.vaultService!.put("v", "k", "secret"));
        await note(() =>
          context.definitionRepository.findByNameGlobal("other")
        );
      },
    }, "collect");
    assertEquals(refusals.length, 5);
    for (const refused of refusals) {
      assertStringIncludes(refused, "not available in a node-local run");
    }
  });
});

Deno.test("runMethodOnThisNode: a sensitive resource is refused, never sent to a vault", async () => {
  await withRepoDir(async (repoDir) => {
    const error = await assertRejects(
      () =>
        run(repoDir, {
          collect: async (context) => {
            await context.writeResource!("secret", "secret", { key: "x" });
          },
        }, "collect"),
      NodeLocalRunError,
    );
    assertStringIncludes(error.message, "not available in a node-local run");
  });
});

Deno.test("runMethodOnThisNode: a failing method, an unknown type and an unknown method reject", async () => {
  await withRepoDir(async (repoDir) => {
    await assertRejects(
      () =>
        run(repoDir, {
          collect: () => Promise.reject(new Error("collector broke")),
        }, "collect"),
      NodeLocalRunError,
      "collector broke",
    );
    await assertRejects(
      () => run(repoDir, {}, "missing"),
      NodeLocalRunError,
      "has no method missing",
    );
    await assertRejects(
      () =>
        runMethodOnThisNode({
          modelType: "@test/absent",
          method: "collect",
          definitionName: "x",
          repoDir,
          instanceId: INSTANCE_ID,
          lookupModel: () => Promise.resolve(undefined),
          logger: getLogger(["test"]),
        }),
      NodeLocalRunError,
      "No installed extension provides type",
    );
  });
});

Deno.test("runMethodOnThisNode: a method that ignores its signal is cut off at the timeout", async () => {
  await withRepoDir(async (repoDir) => {
    const { promise: hang, resolve: release } = Promise.withResolvers<void>();
    let aborted = false;
    try {
      await assertRejects(
        () =>
          run(
            repoDir,
            {
              collect: async (context) => {
                context.signal.addEventListener("abort", () => {
                  aborted = true;
                });
                await hang;
              },
            },
            "collect",
            { timeoutMs: 20 },
          ),
        NodeLocalRunError,
        "did not finish within 20 ms",
      );
      assertEquals(aborted, true);
    } finally {
      release();
    }
  });
});

Deno.test("runMethodOnThisNode: stopping the caller's signal ends the wait at once", async () => {
  await withRepoDir(async (repoDir) => {
    const { promise: hang, resolve: release } = Promise.withResolvers<void>();
    const stop = new AbortController();
    const { promise: started, resolve: markStarted } = Promise.withResolvers<
      void
    >();
    try {
      const pending = run(
        repoDir,
        {
          collect: async () => {
            markStarted();
            await hang;
          },
        },
        "collect",
        { signal: stop.signal },
      );
      await started;
      stop.abort();
      await assertRejects(() => pending, NodeLocalRunError, "stopped");
    } finally {
      release();
    }
  });
});
