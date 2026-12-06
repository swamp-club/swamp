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
    globalArguments: z.object({ region: z.string() }),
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

function directRun(type: ModelType, region: string) {
  return {
    type: "model.method.run",
    id: crypto.randomUUID(),
    payload: {
      modelIdOrName: NAME,
      methodName: "ping",
      typeArg: type.normalized,
      definitionName: NAME,
      inputs: { region },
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
}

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
