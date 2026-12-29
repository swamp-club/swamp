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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { Action } from "../src/domain/access/action.ts";
import {
  type Principal,
  principalToString,
} from "../src/domain/access/principal.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  type ActiveRun,
  ActiveRunRegistry,
} from "../src/serve/active_run_registry.ts";
import { RunEventBuffer } from "../src/serve/run_event_buffer.ts";
import {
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

const ANN: Principal = { kind: "user", id: "ann" };
const BOB: Principal = { kind: "user", id: "bob" };
const LINE = "the run's own log line";

type Kind = "model" | "workflow";

const allow = (
  who: Principal,
  actions: Action[],
  kind: Grant["resource"]["kind"],
  pattern: string,
): Grant =>
  grant({
    subject: { kind: "user", name: who.id },
    actions,
    resource: { kind, pattern },
  });

/** a run whose events are all in its buffer, so an allowed attach ends */
function addRun(
  registry: ActiveRunRegistry,
  kind: Kind,
  overrides: Partial<ActiveRun> = {},
): string {
  const buffer = new RunEventBuffer(10);
  buffer.push({ kind: "method_output", line: LINE });
  buffer.finish({ kind: "done" });
  const runId = crypto.randomUUID();
  registry.register({
    runId,
    kind: kind === "model" ? "method-run" : "workflow-run",
    resourceName: "target",
    ...(kind === "model" ? { methodName: "noop" } : {}),
    buffer,
    controller: new AbortController(),
    startedAt: new Date(),
    completion: Promise.resolve(),
    principalId: principalToString(ANN),
    ...overrides,
  });
  return runId;
}

function eventsOf(run: ActiveRun): string {
  const events: unknown[] = [];
  run.buffer.subscribe({
    onEvent: (_seq, event) => events.push(event),
    onTerminal: () => {},
    onDetach: () => {},
  })();
  return JSON.stringify(events);
}

async function attach(
  repo: ServeRepo,
  registry: ActiveRunRegistry,
  grants: Grant[] | undefined,
  runId: string,
  who: Principal | null,
): Promise<Frame[]> {
  return await sendRequest(
    createServeCtx(repo, grants, { activeRunRegistry: registry }),
    { type: "run.attach", id: crypto.randomUUID(), payload: { runId } },
    who,
    // shorter than the run's own wait, so a follower let in fails here
    { awaitRuns: false, timeoutMs: 5_000 },
  );
}

function assertFollows(frames: Frame[], label: string): void {
  assertEquals(errorFrame(frames), undefined, label);
  assertEquals(frames[0].type, "run.attached", label);
  assertStringIncludes(JSON.stringify(frames), LINE, label);
}

function assertRefused(frames: Frame[], right: Action, label: string): void {
  assertEquals(frames.map((frame) => frame.type), ["error"], label);
  assertEquals(frames[0].error?.code, "unauthorized", label);
  assertStringIncludes(frames[0].error?.message ?? "", `'${right}'`, label);
}

async function withTargets(
  fn: (repo: ServeRepo, registry: ActiveRunRegistry) => Promise<void>,
): Promise<void> {
  await withServeRepo(async (repo) => {
    await saveWorkflow(repo, "target", await saveModel(repo, "target"));
    await fn(repo, new ActiveRunRegistry());
  });
}

Deno.test("attach: a method run is followed only by its starter or an admin", async () => {
  await withTargets(async (repo, registry) => {
    const runId = addRun(registry, "model");
    const run = (who: Principal) => allow(who, ["run"], "model", "target");
    assertFollows(
      await attach(repo, registry, [run(ANN)], runId, ANN),
      "the starter",
    );
    assertRefused(
      await attach(repo, registry, [run(BOB)], runId, BOB),
      "admin",
      "run",
    );
    assertRefused(
      await attach(
        repo,
        registry,
        [
          allow(BOB, ["run", "read", "write"], "model", "target"),
          allow(BOB, ["read"], "data", "*"),
        ],
        runId,
        BOB,
      ),
      "admin",
      "run, read and write",
    );
    assertFollows(
      await attach(
        repo,
        registry,
        [allow(BOB, ["admin"], "access", "*")],
        runId,
        BOB,
      ),
      "an admin",
    );
  });
});

Deno.test("attach: a workflow run is followed by its starter or anyone who may read the workflow", async () => {
  await withTargets(async (repo, registry) => {
    const runId = addRun(registry, "workflow");
    const can = (who: Principal, actions: Action[]) => [
      allow(who, actions, "workflow", "target"),
    ];
    assertFollows(
      await attach(repo, registry, can(ANN, ["run"]), runId, ANN),
      "the starter",
    );
    assertRefused(
      await attach(repo, registry, can(BOB, ["run"]), runId, BOB),
      "read",
      "run",
    );
    assertRefused(
      await attach(repo, registry, can(BOB, ["read"]), runId, BOB),
      "run",
      "read",
    );
    assertFollows(
      await attach(repo, registry, can(BOB, ["run", "read"]), runId, BOB),
      "run and read",
    );
    assertFollows(
      await attach(
        repo,
        registry,
        [allow(BOB, ["admin"], "access", "*")],
        runId,
        BOB,
      ),
      "an admin",
    );
  });
});

Deno.test("attach: a resumed run is followed by who started it and who resumed it", async () => {
  await withTargets(async (repo, registry) => {
    const runs = (who: Principal) => [allow(who, ["run"], "workflow", "*")];
    const continued = addRun(registry, "workflow", {
      kind: "workflow-resume",
      principalId: null,
      startedBy: principalToString(ANN),
    });
    assertFollows(
      await attach(repo, registry, runs(ANN), continued, ANN),
      "the starter of a run serve continued",
    );
    assertRefused(
      await attach(repo, registry, runs(BOB), continued, BOB),
      "read",
      "someone else",
    );
    const resumed = addRun(registry, "workflow", {
      kind: "workflow-resume",
      principalId: principalToString(BOB),
      startedBy: principalToString(ANN),
    });
    for (const who of [ANN, BOB]) {
      assertFollows(
        await attach(repo, registry, runs(who), resumed, who),
        who.id,
      );
    }
  });
});

Deno.test("attach: a nested run's id and an ended run's id are decided as the run they replay", async () => {
  await withTargets(async (repo, registry) => {
    const parent = addRun(registry, "workflow");
    const child = crypto.randomUUID();
    registry.addNestedRun(parent, child);
    const ended = addRun(registry, "workflow");
    registry.deregisterRetained(ended);
    for (const runId of [child, ended]) {
      const runs = (who: Principal) => [allow(who, ["run"], "workflow", "*")];
      assertFollows(
        await attach(repo, registry, runs(ANN), runId, ANN),
        "the starter",
      );
      assertRefused(
        await attach(repo, registry, runs(BOB), runId, BOB),
        "read",
        "run",
      );
    }
  });
});

Deno.test("attach: with no sign-in every run is followed", async () => {
  await withTargets(async (repo, registry) => {
    for (const kind of ["model", "workflow"] as const) {
      const runId = addRun(registry, kind, { principalId: null });
      assertFollows(
        await attach(repo, registry, undefined, runId, null),
        kind,
      );
    }
  });
});

Deno.test("attach: a run started through serve is held to its starter while it is in progress", async () => {
  const type = ModelType.create(`test/attach-${crypto.randomUUID()}`);
  let open!: () => void;
  let gate = Promise.resolve();
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    methods: {
      noop: {
        description: "waits until the test opens the gate",
        arguments: z.object({}),
        execute: async (_args, context) => {
          context.logger.info(LINE);
          await gate;
          return {};
        },
      },
    },
  });
  try {
    await withServeRepo(async (repo) => {
      const waiter = Definition.create({
        name: "waiter",
        type: type.normalized,
      });
      await repo.repoContext.definitionRepo.save(type, waiter);
      await saveWorkflow(repo, "waiting", waiter);
      const grants = [ANN, BOB].flatMap((who) => [
        allow(who, ["run"], "model", "waiter"),
        allow(who, ["run"], "workflow", "waiting"),
      ]);
      for (
        const [right, request] of [
          ["admin", {
            type: "model.method.run",
            payload: { modelIdOrName: "waiter", methodName: "noop" },
          }],
          ["read", {
            type: "workflow.run",
            payload: { workflowIdOrName: "waiting" },
          }],
        ] as const
      ) {
        gate = new Promise((resolve) => open = resolve);
        const registry = new ActiveRunRegistry();
        const ctx = createServeCtx(repo, grants, {
          activeRunRegistry: registry,
        });
        const started = sendRequest(
          ctx,
          { ...request, id: crypto.randomUUID() },
          ANN,
        );
        try {
          await waitFor(
            () => registry.list().some((run) => eventsOf(run).includes(LINE)),
            `${request.type} waiting at the gate`,
          );
          const { runId } = registry.list()[0];
          assertRefused(
            await attach(repo, registry, grants, runId, BOB),
            right,
            request.type,
          );
          const follows = attach(repo, registry, grants, runId, ANN);
          open();
          assertFollows(await follows, request.type);
        } finally {
          open();
          await started;
        }
      }
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});
