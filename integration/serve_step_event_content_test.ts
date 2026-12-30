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
import { z } from "zod";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { Action } from "../src/domain/access/action.ts";
import type { Principal } from "../src/domain/access/principal.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveWorkflow,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const ANN: Principal = { kind: "user", id: "ann" };
const BOB: Principal = { kind: "user", id: "bob" };
const STORED = "madeup-stored-value";
const MARKED = "madeup-marked-7731";

const allow = (
  who: Principal,
  actions: Action[],
  kind: Grant["resource"]["kind"],
): Grant =>
  grant({
    subject: { kind: "user", name: who.id },
    actions,
    resource: { kind, pattern: "*" },
  });

const kindsShowing = (frames: Frame[]): unknown[] =>
  frames.filter((frame) => JSON.stringify(frame).includes(STORED))
    .map((frame) => (frame.event as { kind?: string } | undefined)?.kind);

Deno.test("run stream: step events carry no stored data", async () => {
  const type = ModelType.create(`test/steps-${crypto.randomUUID()}`);
  let gate = Promise.resolve();
  modelRegistry.register({
    type,
    version: "2026.12.30.1",
    resources: {
      out: {
        description: "what the method stores",
        schema: z.object({ value: z.string(), password: z.string() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {
      noop: {
        description: "stores a value",
        arguments: z.object({
          password: z.string().default(MARKED).meta({ sensitive: true }),
        }),
        execute: async (args: { password: string }, context) => {
          await gate;
          return {
            dataHandles: [
              await context.writeResource!("out", "out", {
                value: STORED,
                password: args.password,
              }),
            ],
          };
        },
      },
    },
  });
  try {
    await withServeRepo(async (repo) => {
      const model = Definition.create({
        name: "keeper",
        type: type.normalized,
      });
      await repo.repoContext.definitionRepo.save(type, model);
      await saveWorkflow(repo, "steps", model);
      const registry = new ActiveRunRegistry();
      const ctx = createServeCtx(repo, [
        ...[ANN, BOB].flatMap((who) => [
          allow(who, ["run", "read"], "workflow"),
          allow(who, ["run"], "model"),
        ]),
        allow(ANN, ["read"], "data"),
      ], { activeRunRegistry: registry });
      const send = (who: Principal, type: string, payload: object) =>
        sendRequest(ctx, {
          type,
          id: crypto.randomUUID(),
          payload: payload as Record<string, unknown>,
        }, who);
      const run = (who: Principal) =>
        send(who, "workflow.run", { workflowIdOrName: "steps" });

      const opened = Promise.withResolvers<void>();
      gate = opened.promise;
      const running = run(ANN);
      let attached: Promise<Frame[]>;
      try {
        await waitFor(() => registry.list().length === 1, "the run to start");
        const [{ runId }] = registry.list();
        attached = send(BOB, "run.attach", { runId });
      } finally {
        opened.resolve();
      }
      const reader = await running;
      assertEquals(errorFrame(reader), undefined);
      assertEquals(kindsShowing(reader), ["completed"]);
      assert(!JSON.stringify(reader).includes(MARKED), "in the result");

      for (
        const [how, frames] of [
          ["ran it", await run(BOB)],
          ["attached to it", await attached],
        ] as const
      ) {
        assertEquals(errorFrame(frames), undefined, how);
        assertStringIncludes(JSON.stringify(frames), "step_completed", how);
        assertEquals(kindsShowing(frames), [], how);
        assert(!JSON.stringify(frames).includes(MARKED), how);
      }
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
});
