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
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { FilesystemDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { RunModelResult } from "../src/domain/models/model.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import { setRemoteStepDispatcher } from "../src/domain/remote/remote_dispatch.ts";
import type { StepAccessTarget } from "../src/domain/vaults/run_step_access.ts";
import {
  RunVaultAccess,
  runWithVaultAccess,
} from "../src/domain/vaults/run_vault_access.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { acquireModelLocks } from "../src/cli/repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import { workflowRun } from "../src/libswamp/workflows/run.ts";
import {
  createStepLockHook,
  createWorkflowRunDeps,
} from "../src/serve/deps.ts";
import { runWorker } from "../src/worker/connect.ts";
import "../src/domain/models/models.ts";
import {
  type Orchestrator,
  startOrchestrator,
  TEST_RUNNER_COMMAND,
} from "./remote_execution_harness.ts";
import {
  CALLER_TYPE,
  LEDGER_TYPE,
  ledgerHooks,
} from "./remote_run_model_test_models.ts";

await initializeLogging({});

const SECRET = "canary-6362-5ca1ab1e";

interface Fixture {
  dir: string;
  o: Orchestrator;
  config: FilesystemDatastoreConfig;
  caller: Definition;
  ledger: Definition;
  /** runs the caller's `call` as a step, placed on the worker unless local */
  call: (
    inputs: Record<string, unknown>,
    options?: { local?: boolean },
  ) => Promise<{ status: string; detail: string }>;
  read: (
    type: ModelType,
    definition: Definition,
    name: string,
  ) => Promise<Record<string, unknown> | null>;
  outcome: () => Promise<RunModelResult>;
}

async function withFixture(fn: (fx: Fixture) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-remote-run-model-" });
  try {
    const o = await startOrchestrator(dir, { dispatchScope: true });
    const stop = new AbortController();
    let worker: Promise<unknown> | undefined;
    try {
      setRemoteStepDispatcher(o.dispatchService);
      const vault = await VaultService.fromRepository(dir);
      await vault.put("local", "note", SECRET);
      worker = runWorker({
        url: o.serverUrl,
        token: await o.mintToken("rm-worker"),
        labels: { tier: "it" },
        swampVersion: "test",
        cacheDir: join(dir, "worker-cache"),
        signal: stop.signal,
        runnerCommand: TEST_RUNNER_COMMAND,
      }).catch(() => {});
      await waitFor(
        () => o.gateway.workers().length === 1,
        "worker enrollment",
        { timeoutMs: 30_000 },
      );
      const define = async (type: ModelType, name: string) => {
        const definition = Definition.create({ name, type: type.normalized });
        await o.repoContext.definitionRepo.save(type, definition);
        return definition;
      };
      const caller = await define(CALLER_TYPE, "caller");
      const ledger = await define(LEDGER_TYPE, "ledger");
      const config: FilesystemDatastoreConfig = {
        type: "filesystem",
        path: join(dir, ".swamp"),
      };
      const read: Fixture["read"] = async (type, definition, name) => {
        const bytes = await o.repoContext.unifiedDataRepo.getContent(
          type,
          definition.id,
          name,
        );
        return bytes && JSON.parse(new TextDecoder().decode(bytes));
      };
      await fn({
        dir,
        o,
        config,
        caller,
        ledger,
        read,
        outcome: async () => {
          const outcome = await read(CALLER_TYPE, caller, "outcome");
          assert(outcome !== null, "the caller wrote no outcome");
          assert(outcome.pid !== Deno.pid, "the caller ran on the worker");
          return JSON.parse(outcome.result as string);
        },
        call: async (inputs, options) => {
          const workflow = Workflow.create({
            name: `wf-${crypto.randomUUID()}`,
            jobs: [Job.create({
              name: "main",
              steps: [Step.create({
                name: "call",
                task: StepTask.model("caller", "call", inputs),
                ...(options?.local ? {} : { labels: { tier: "it" } }),
              })],
            })],
          });
          await o.repoContext.workflowRepo.save(workflow);
          const deps = await createWorkflowRunDeps(
            dir,
            o.repoContext,
            config,
            createStepLockHook(
              dir,
              o.repoContext,
              config,
              undefined,
              undefined,
            ),
          );
          const events = await collect(
            workflowRun(
              createLibSwampContext(),
              deps,
              {
                workflowIdOrName: workflow.name,
                initiatedBy: "user:alice",
              } as Parameters<typeof workflowRun>[2],
            ),
          );
          const run = await o.repoContext.workflowRunRepo
            .findLatestByWorkflowId(workflow.id);
          return {
            status: run?.status ?? "none",
            detail: JSON.stringify(events.at(-1)),
          };
        },
      });
    } finally {
      ledgerHooks.entered = () => {};
      ledgerHooks.wait = () => Promise.resolve();
      stop.abort();
      await worker;
      setRemoteStepDispatcher(null);
      await o.shutdown();
      o.repoContext.catalogStore.close();
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else await Deno.remove(dir, { recursive: true });
  }
}

function remoteTest(name: string, fn: (fx: Fixture) => Promise<void>) {
  Deno.test({
    name: `remote runModel: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () => withFixture(fn),
  });
}

const RECORD = { definition: "ledger", method: "record" };

remoteTest(
  "a worker's call writes the target's data on the orchestrator, called by and initiated as a local call",
  async (fx) => {
    const ledgerRecord = async () => {
      const entry = await fx.read(LEDGER_TYPE, fx.ledger, "entry");
      const record = await fx.o.repoContext.unifiedDataRepo.findByName(
        LEDGER_TYPE,
        fx.ledger.id,
        "entry",
      );
      return {
        entry,
        initiatedBy: record?.tags.initiatedBy,
        step: record?.tags.step,
      };
    };

    const local = await fx.call({ request: RECORD }, { local: true });
    assertEquals(local.status, "succeeded", local.detail);
    const expected = await ledgerRecord();

    const remote = await fx.call({ request: RECORD });
    assertEquals(remote.status, "succeeded", remote.detail);
    assertEquals(await ledgerRecord(), expected);
    assertEquals(expected.entry?.pid, Deno.pid);
    assertEquals(JSON.parse(expected.entry?.calledBy as string), {
      kind: "behavior",
      modelType: CALLER_TYPE.normalized,
      modelName: "caller",
      method: "call",
    });

    const result = await fx.outcome();
    assert(result.ok);
    assertEquals(
      result.resources.map((r) => [r.name, r.specName, r.version]),
      [["entry", "entry", 2]],
    );
    const outputs = await fx.o.repoContext.outputRepo.findByDefinition(
      LEDGER_TYPE,
      fx.ledger.id,
    );
    assertEquals(outputs.length, 2);
    assert(outputs.every((o) => o.provenance.triggeredBy === "model"));
  },
);

remoteTest("the nested run waits for its target's lock", async (fx) => {
  let entered = false;
  ledgerHooks.entered = () => entered = true;
  const held = await acquireModelLocks(
    fx.config,
    [{ modelType: LEDGER_TYPE.normalized, modelId: fx.ledger.id }],
    fx.dir,
    undefined,
    fx.o.repoContext.catalogStore,
    undefined,
    { repoContext: fx.o.repoContext },
  );
  let running: ReturnType<Fixture["call"]>;
  try {
    running = fx.call({ request: RECORD });
    // the lease says a nested run was asked for before its lock is requested
    await waitFor(
      async () => {
        const leases = await fx.o.repoContext.dataQueryService.query(
          'modelType == "swamp/step-lease" && specName == "lease"',
          { loadAttributes: true },
        ) as Array<{ attributes?: Record<string, unknown> }>;
        return leases.some((l) => l.attributes?.hasWrites === true);
      },
      "the nested run to be requested",
      { timeoutMs: 30_000 },
    );
    assertEquals(entered, false);
  } finally {
    await held.release();
  }
  const { status, detail } = await running;
  assertEquals(status, "succeeded", detail);
  assertEquals(entered, true);
});

remoteTest(
  "a call on the caller's own behavior runs under the lock the step holds",
  async (fx) => {
    const { status, detail } = await fx.call({
      request: { definition: "caller", method: "note" },
    });
    assertEquals(status, "succeeded", detail);
    assertEquals((await fx.outcome()).ok, true);
    assertEquals(
      (await fx.read(CALLER_TYPE, fx.caller, "entry"))?.text,
      "a note",
    );
  },
);

remoteTest(
  "a failed run, a refused grant and a type out of a worker's reach come back as values",
  async (fx) => {
    const messageOf = async (request: Record<string, unknown>) => {
      const { status, detail } = await fx.call({ request });
      assertEquals(status, "succeeded", detail);
      const result = await fx.outcome();
      assert(!result.ok);
      assertEquals(result.error.stack, undefined);
      return result.error.message;
    };

    assertEquals(
      await messageOf({ definition: "ledger", method: "fail" }),
      "ledger refused a note",
    );

    const judged: StepAccessTarget[] = [];
    const refused = await runWithVaultAccess(
      RunVaultAccess.create({
        stepPolicy: {
          principal: "user:alice",
          decide: (target) => {
            judged.push(target);
            return { allowed: target.name === "caller", reason: "no grant" };
          },
        },
      }),
      () => messageOf(RECORD),
    );
    assertStringIncludes(refused, "is refused for user:alice: no grant");
    assertEquals(judged.at(-1)?.name, "ledger");

    assertStringIncludes(
      await messageOf({
        modelType: "command/shell",
        name: "new-shell",
        method: "execute",
      }),
      'cannot run behavior type "command/shell"',
    );
    assertEquals(
      await fx.o.repoContext.definitionRepo.findByNameGlobal("new-shell"),
      null,
    );
    assertEquals(await fx.read(LEDGER_TYPE, fx.ledger, "entry"), null);
  },
);

remoteTest(
  "a target cannot reach for the worker what the worker cannot",
  async (fx) => {
    for (const modelType of ["command/shell", "swamp/serve-member"]) {
      const { status, detail } = await fx.call({
        request: { definition: "ledger", method: "relay" },
        relayed: { modelType, name: "relayed-target", method: "execute" },
      });
      assertEquals(status, "succeeded", detail);
      const entry = await fx.read(LEDGER_TYPE, fx.ledger, "entry");
      assertStringIncludes(entry?.text as string, "remote worker cannot run");
    }
    assertEquals(
      await fx.o.repoContext.definitionRepo.findByNameGlobal("relayed-target"),
      null,
    );
  },
);

remoteTest("an unawaited call ends inside the step", async (fx) => {
  ledgerHooks.wait = () =>
    waitFor(
      async () => await fx.read(CALLER_TYPE, fx.caller, "outcome") !== null,
      "the caller to go on without its nested run",
    );
  const { status, detail } = await fx.call({ request: RECORD, awaited: false });
  assertEquals(status, "succeeded", detail);
  assertEquals(
    (await fx.read(LEDGER_TYPE, fx.ledger, "entry"))?.text,
    "a note",
  );
});

remoteTest(
  "a value the worker loaded into an unmarked argument is stored by the nested run as written",
  async (fx) => {
    const { status, detail } = await fx.call({
      request: RECORD,
      text: "${{ vault.get('local', 'note') }}",
    });
    assertEquals(status, "succeeded", detail);
    const entry = await fx.read(LEDGER_TYPE, fx.ledger, "entry");
    assertEquals(entry?.text, SECRET);
  },
);

remoteTest(
  "a secret the worker loaded into a marked argument is masked in what the nested run stores",
  async (fx) => {
    const { status, detail } = await fx.call({
      request: RECORD,
      secret: "${{ vault.get('local', 'note') }}",
    });
    assertEquals(status, "succeeded", detail);
    const entry = await fx.read(LEDGER_TYPE, fx.ledger, "entry");
    assertEquals(entry?.text, "***");
    const found: string[] = [];
    for await (
      const file of walk(join(fx.dir, ".swamp"), { includeDirs: false })
    ) {
      if ((await Deno.readTextFile(file.path)).includes(SECRET)) {
        found.push(file.path);
      }
    }
    assertEquals(found, []);
  },
);

remoteTest(
  "a worker lost during the nested run fails the step, cancels the run and starts no second one",
  async (fx) => {
    let runs = 0;
    let cancelled = false;
    ledgerHooks.entered = () => runs++;
    ledgerHooks.wait = (signal) =>
      // a second run, which would be a bug, ends at once so the count reports it
      runs > 1
        ? Promise.resolve()
        : new Promise((_, reject) =>
          signal.addEventListener("abort", () => {
            cancelled = true;
            reject(new DOMException("cancelled", "AbortError"));
          }, { once: true })
        );
    const running = fx.call({ request: RECORD });
    await waitFor(() => runs === 1, "the nested run to start", {
      timeoutMs: 30_000,
    });
    fx.o.dropConnections();
    const { status } = await running;
    assertEquals(status, "failed");
    assertEquals(cancelled, true);
    assertEquals(runs, 1);
  },
);
