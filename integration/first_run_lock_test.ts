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
import { assert, assertEquals } from "@std/assert";
import { z } from "zod";
import { waitFor } from "@swamp-club/swamp-testing";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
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

const NAME = "tally";

interface Tally {
  type: ModelType;
  caller: ModelType;
  /** who is inside the method, in the order they entered */
  entered: string[];
  /** lets every held method go on */
  open: () => void;
}

/**
 * add reads the list, waits for the gate and writes it with its own id added,
 * so two adds that overlap lose one id
 */
async function withTally(fn: (tally: Tally) => Promise<void>): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const type = ModelType.create(`test/tally-${suffix}`);
  const caller = ModelType.create(`test/tally-caller-${suffix}`);
  const entered: string[] = [];
  let open!: () => void;
  const opened = new Promise<void>((resolve) => open = resolve);
  modelRegistry.register({
    type,
    version: "2026.01.01.1",
    resources: {
      list: {
        description: "ids",
        schema: z.object({ ids: z.array(z.string()) }),
        lifetime: "infinite",
        garbageCollection: 20,
      },
    },
    methods: {
      add: {
        description: "read, wait, write",
        arguments: z.object({ id: z.string(), fail: z.boolean().optional() }),
        execute: async (args, context) => {
          const { id, fail } = args as { id: string; fail?: boolean };
          const old = await context.readResource!("list") as
            | { ids: string[] }
            | null;
          entered.push(id);
          await opened;
          if (fail) throw new Error("add failed");
          return {
            dataHandles: [
              await context.writeResource!("list", "list", {
                ids: [...(old?.ids ?? []), id],
              }),
            ],
          };
        },
      },
    },
  });
  modelRegistry.register({
    type: caller,
    version: "2026.01.01.1",
    methods: {
      call: {
        description: "adds through runModel by type and name",
        arguments: z.object({ id: z.string() }),
        execute: async (args, context) => {
          const { id } = args as { id: string };
          const result = await context.runModel!({
            modelType: type.normalized,
            name: NAME,
            method: "add",
            arguments: { id },
          });
          if (!result.ok) throw new Error(result.error.message);
          return { dataHandles: [] };
        },
      },
    },
  });
  try {
    await fn({ type, caller, entered, open });
  } finally {
    open();
    modelRegistry.invalidateType(type);
    modelRegistry.invalidateType(caller);
  }
}

function run(
  type: ModelType,
  name: string,
  methodName: string,
  inputs: Record<string, unknown>,
) {
  return {
    type: "model.method.run",
    id: crypto.randomUUID(),
    payload: {
      modelIdOrName: name,
      methodName,
      typeArg: type.normalized,
      definitionName: name,
      inputs,
    },
  };
}

function direct(tally: Tally, id: string, extra: Record<string, unknown> = {}) {
  return run(tally.type, NAME, "add", { id, ...extra });
}

function nested(tally: Tally, id: string) {
  return run(tally.caller, `caller-${id}`, "call", { id });
}

function failure(frames: Frame[]): string | undefined {
  const event = frames.map((frame) =>
    frame.event as
      | { kind?: string; error?: { message?: string } }
      | undefined
  ).find((e) => e?.kind === "error");
  return event ? JSON.stringify(event) : errorFrame(frames)?.error?.message;
}

/** every version of the list under every id, stranded ones included */
async function stored(repo: ServeRepo, type: ModelType) {
  const definitions = (await repo.repoContext.definitionRepo
    .findAllIncludingAuto(type)).filter((d) => d.name === NAME);
  const owners = new Set(
    (await repo.repoContext.unifiedDataRepo.findAllForType(type))
      .filter((found) => found.data.name === "list")
      .map((found) => found.modelId),
  );
  const bytes = definitions.length === 1
    ? await repo.repoContext.unifiedDataRepo.getContent(
      type,
      definitions[0].id,
      "list",
    )
    : null;
  const ids = bytes
    ? (JSON.parse(new TextDecoder().decode(bytes)) as { ids: string[] }).ids
    : null;
  return { definitions: definitions.length, owners: owners.size, ids };
}

for (const detached of [false, true]) {
  const path = detached ? "detached" : "synchronous";
  const pairs = {
    "two direct runs": [direct, direct],
    "two runModel calls": [nested, nested],
    "a direct run, then a runModel call": [direct, nested],
    "a runModel call, then a direct run": [nested, direct],
  };
  for (const [label, [first, second]] of Object.entries(pairs)) {
    Deno.test(`first runs of one new name (${path}): ${label} serialize and keep both updates`, async () => {
      await withTally(async (tally) => {
        await withServeRepo(async (repo) => {
          const ctx = createServeCtx(repo, undefined, { detached });
          const runs = [
            sendRequest(ctx, first(tally, "a")),
            sendRequest(ctx, second(tally, "b")),
          ];
          await waitFor(
            () => tally.entered.length > 0,
            "a first run entered its method",
          );
          tally.open();
          for (const frames of await Promise.all(runs)) {
            assertEquals(failure(frames), undefined);
          }
          const { definitions, owners, ids } = await stored(repo, tally.type);
          assertEquals({ definitions, owners }, { definitions: 1, owners: 1 });
          assertEquals(ids?.toSorted(), ["a", "b"]);
        });
      });
    });
  }

  Deno.test(`a first run (${path}) that fails is answered once and lets the next run in`, async () => {
    await withTally(async (tally) => {
      tally.open();
      await withServeRepo(async (repo) => {
        const ctx = createServeCtx(repo, undefined, { detached });
        const failed = await sendRequest(
          ctx,
          direct(tally, "a", { fail: true }),
        );
        assert(failure(failed)?.includes("add failed"), JSON.stringify(failed));
        const terminal = (frames: Frame[]) =>
          frames.filter((f) => f.type === "done" || f.type === "error").length;
        const succeeded = await sendRequest(ctx, direct(tally, "b"));
        assertEquals(failure(succeeded), undefined);
        assertEquals(terminal(failed), terminal(succeeded));
        assertEquals((await stored(repo, tally.type)).ids, ["b"]);
      });
    });
  });

  Deno.test(`a first run (${path}) without write on the name locks and stores nothing`, async () => {
    await withTally(async (tally) => {
      tally.open();
      await withServeRepo(async (repo) => {
        const grants: Grant[] = [
          grant({
            actions: ["read", "run"],
            resource: { kind: "model", pattern: "*" },
          }),
        ];
        const frames = await sendRequest(
          createServeCtx(repo, grants, { detached }),
          direct(tally, "a"),
        );
        assert(failure(frames) !== undefined, JSON.stringify(frames));
        assertEquals(tally.entered, []);
        assertEquals(await stored(repo, tally.type), {
          definitions: 0,
          owners: 0,
          ids: null,
        });
      });
    });
  });
}
