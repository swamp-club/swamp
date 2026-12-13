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
import { assertEquals } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
import { z } from "zod";
import {
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";

await initializeLogging({});

const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));
const IGNORE_WINDOWS = Deno.build.os === "windows";
const BEHAVIOR = "deployer";

function src(path: string): string {
  return toFileUrl(join(REPO_ROOT, ...path.split("/"))).href;
}

const LIFECYCLE = `{
  states: ["draft", "deployed", "retired"],
  initial: "draft",
  final: ["retired"],
  transitions: {
    deploy: { from: ["draft"], to: "deployed" },
    retire: { from: ["deployed"], to: "retired" },
  },
}`;

// the child starts a transitioning run whose body stops after its side effect,
// so only a SIGKILL ends it; it goes through modelMethodRun, which wraps the
// repository in the composite every run uses
function crashingChild(repoDir: string, typeName: string): string {
  return `
import ${JSON.stringify(src("src/domain/models/models.ts"))};
import { z } from "zod";
import { initializeLogging } from ${
    JSON.stringify(src("src/infrastructure/logging/logger.ts"))
  };
import { modelRegistry } from ${
    JSON.stringify(src("src/domain/models/model.ts"))
  };
import { ModelType } from ${
    JSON.stringify(src("src/domain/models/model_type.ts"))
  };
import {
  libSwampContextForRepo,
  requireInitializedRepoUnlocked,
} from ${JSON.stringify(src("src/cli/repo_context.ts"))};
import { runInRootUnitOfWork } from ${
    JSON.stringify(src("src/infrastructure/persistence/repo_unit_of_work.ts"))
  };
import { modelMethodRun } from ${
    JSON.stringify(src("src/libswamp/models/run.ts"))
  };
import { createModelMethodRunDeps } from ${
    JSON.stringify(src("src/serve/deps.ts"))
  };

setInterval(() => {}, 1000);
await initializeLogging({});
modelRegistry.register({
  type: ModelType.create(${JSON.stringify(typeName)}),
  version: "2026.12.13.1",
  methods: {
    deploy: {
      description: "Calls a provider, then never returns",
      arguments: z.object({}),
      execute: async () => {
        console.log("READY {}");
        return await new Promise(() => {});
      },
    },
    retire: {
      description: "Retire",
      arguments: z.object({}),
      execute: async () => ({}),
    },
  },
  lifecycle: ${LIFECYCLE},
});
const { repoContext } = await requireInitializedRepoUnlocked({
  repoDir: ${JSON.stringify(repoDir)},
  outputMode: "json",
});
const deps = await createModelMethodRunDeps(${
    JSON.stringify(repoDir)
  }, repoContext, {});
await runInRootUnitOfWork(repoContext, {
  flush: undefined,
  pushWhen: "completed",
}, async () => {
  for await (
    const event of modelMethodRun(
      libSwampContextForRepo(repoContext, {
        signal: new AbortController().signal,
      }),
      deps,
      {
        modelIdOrName: ${JSON.stringify(BEHAVIOR)},
        methodName: "deploy",
        inputs: {},
        lastEvaluated: false,
        skipAllReports: true,
      },
    )
  ) {
    if (event.kind === "error") throw new Error(event.error.message);
  }
  throw new Error("the run ended; it should block until killed");
});
`;
}

async function runChildAndKill(program: string): Promise<void> {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "-"],
    // deno.json at the repo root resolves the program's bare imports
    cwd: REPO_ROOT,
    env: { SWAMP_EXPERIMENTAL_LIFECYCLES: "1" },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    // a hang guard, not a timing assertion: a child that never reaches READY
    // is killed so the test fails on its output instead of stalling
    signal: AbortSignal.timeout(120_000),
  }).spawn();
  const stderr = new Response(child.stderr).text();
  const writer = child.stdin.getWriter();
  try {
    await writer.write(new TextEncoder().encode(program));
  } finally {
    await writer.close();
  }
  const stdout = child.stdout.pipeThrough(new TextDecoderStream())
    .getReader();
  let text = "";
  while (!/^READY [^\n]*\n/m.test(text)) {
    const { value, done } = await stdout.read();
    if (done) break;
    text += value;
  }
  if (!/^READY /m.test(text)) {
    await stdout.cancel();
    const status = await child.status;
    throw new Error(
      `child exited ${status.code} before READY:\n${text}\n${await stderr}`,
    );
  }
  child.kill("SIGKILL");
  await stdout.cancel();
  const status = await child.status;
  assertEquals(status.signal, "SIGKILL", await stderr);
}

async function withV3Repo(
  fn: (repoDir: string, typeName: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-lifecycle-crash-" }),
  );
  const typeName = `test/crash-${crypto.randomUUID().slice(0, 8)}`;
  const type = ModelType.create(typeName);
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir, { recursive: true });
    const homeDir = join(repoDir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    const markerPath = join(repoDir, ".swamp.yaml");
    const marker = await Deno.readTextFile(markerPath);
    await Deno.writeTextFile(
      markerPath,
      marker.trimEnd() + "\n" + [
        "datastore:",
        "  type: filesystem",
        `  path: ${JSON.stringify(datastorePath)}`,
        "  format: 3",
      ].join("\n") + "\n",
    );
    withMockedEnv(
      { SWAMP_EXPERIMENTAL_LIFECYCLES: "1" },
      () =>
        modelRegistry.register({
          type,
          version: "2026.12.13.1",
          methods: {
            deploy: {
              description: "Deploy",
              arguments: z.object({}),
              execute: () => Promise.resolve({}),
            },
            retire: {
              description: "Retire",
              arguments: z.object({}),
              execute: () => Promise.resolve({}),
            },
            explode: {
              description: "A body that throws",
              arguments: z.object({}),
              execute: () => Promise.reject(new Error("provider failed")),
            },
            guarded: {
              description: "Refused by its pre-flight check",
              arguments: z.object({}),
              execute: () => Promise.resolve({}),
            },
          },
          checks: {
            blocker: {
              description: "Always refuses",
              appliesTo: ["guarded"],
              execute: () => Promise.resolve({ pass: false, errors: ["no"] }),
            },
          },
          lifecycle: {
            states: ["draft", "deployed", "retired"],
            initial: "draft",
            final: ["retired"],
            transitions: {
              deploy: { from: ["draft"], to: "deployed" },
              retire: { from: ["deployed"], to: "retired" },
              explode: { from: ["draft"], to: "deployed" },
              guarded: { from: ["draft"], to: "deployed" },
            },
          },
        }),
    );
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    await runInRootUnitOfWork(
      repoContext,
      { flush: undefined },
      () =>
        repoContext.definitionRepo.save(
          type,
          Definition.create({ name: BEHAVIOR, globalArguments: {} }),
        ),
    );
    await closeV3Datastores();
    await fn(repoDir, typeName);
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync();
    modelRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/** the run's error code, or undefined when it succeeded */
async function runMethod(
  repoDir: string,
  method: string,
): Promise<string | undefined> {
  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  const deps = await createModelMethodRunDeps(repoDir, repoContext, {});
  let code: string | undefined;
  await runInRootUnitOfWork(repoContext, {
    flush: undefined,
    pushWhen: "completed",
  }, async () => {
    for await (
      const event of modelMethodRun(
        libSwampContextForRepo(repoContext, {
          signal: new AbortController().signal,
        }),
        deps,
        {
          modelIdOrName: BEHAVIOR,
          methodName: method,
          inputs: {},
          lastEvaluated: false,
          skipAllReports: true,
        },
      )
    ) {
      if (event.kind === "error") code = event.error.code ?? "error";
    }
  });
  await closeV3Datastores();
  return code;
}

Deno.test({
  name:
    "lifecycle v3: a run killed mid-body leaves its intent committed, so the next run is refused as a lost transition until lifecycle set repairs it (POSIX)",
  ignore: IGNORE_WINDOWS,
  fn: async () => {
    await withV3Repo(async (repoDir, typeName) => {
      await runChildAndKill(crashingChild(repoDir, typeName));

      assertEquals(
        await runMethod(repoDir, "deploy"),
        "lifecycle_transition_lost",
      );
      assertEquals(
        await runMethod(repoDir, "retire"),
        "lifecycle_transition_lost",
      );

      const { repoContext } = await requireInitializedRepoUnlocked({
        repoDir,
        outputMode: "json",
      });
      const found = await repoContext.definitionRepo.findByNameGlobal(BEHAVIOR);
      const events: { kind: string }[] = [];
      await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
        for await (
          const event of modelLifecycleSet(
            libSwampContextForRepo(repoContext, {
              signal: new AbortController().signal,
            }),
            createModelLifecycleSetDeps(
              repoContext.definitionRepo,
              repoContext.unifiedDataRepo,
            ),
            {
              modelType: found!.type,
              modelId: found!.definition.id,
              state: "deployed",
            },
          )
        ) events.push(event);
      });
      await closeV3Datastores();
      assertEquals(events.filter((e) => e.kind === "error"), []);
      assertEquals(await runMethod(repoDir, "retire"), undefined);
    });
  },
});

Deno.test("lifecycle v3: a successful transitioning run commits its intent and its record, with no conflict at the run's end", async () => {
  await withV3Repo(async (repoDir) => {
    assertEquals(await runMethod(repoDir, "deploy"), undefined);
    assertEquals(await runMethod(repoDir, "retire"), undefined);
    assertEquals(await runMethod(repoDir, "deploy"), "wrong_state");
  });
});

Deno.test("lifecycle v3: a body that throws settles its intent, so the next run proceeds", async () => {
  await withV3Repo(async (repoDir) => {
    assertEquals(
      await runMethod(repoDir, "explode"),
      "method_execution_failed",
    );
    assertEquals(await runMethod(repoDir, "deploy"), undefined);
  });
});

Deno.test("lifecycle v3: a run its pre-flight check refuses writes no intent, so the next run proceeds", async () => {
  await withV3Repo(async (repoDir) => {
    const refused = await runMethod(repoDir, "guarded");
    assertEquals(refused !== undefined, true);
    assertEquals(await runMethod(repoDir, "deploy"), undefined);
  });
});
