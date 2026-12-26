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
import { Ceiling } from "../src/domain/access/ceiling.ts";
import type { IntegrationLookup } from "../src/domain/access/integration_directory.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { processLockHolderMarker } from "../src/domain/datastore/lock_holder_marker.ts";
import {
  readLifecycleIntent,
  readLifecycleRecord,
  writeLifecycleIntent,
} from "../src/domain/models/lifecycle_store.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { requestServerResponse } from "../src/cli/remote_run.ts";
import { createModelLifecycleCommand } from "../src/cli/commands/model_lifecycle.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  createConnectionTeardown,
  handleMessage,
} from "../src/serve/connection.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import type { ModelLifecycleSetResponse } from "../src/serve/protocol.ts";
import { ModelLifecycleSetReplySchema } from "../src/serve/reply_schemas.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

const RUN_ONLY = [grant({ actions: ["read", "run"] })];
const WRITER = [grant({ actions: ["read", "run", "write"] })];
const ADMIN = [
  ...WRITER,
  grant({ actions: ["admin"], resource: { kind: "access", pattern: "*" } }),
];

interface Gated {
  type: ModelType;
  id: string;
  name: string;
}

/** a lifecycle type and one behavior of it, in the harness's repository */
async function withGated(
  fn: (repo: ServeRepo, gated: Gated) => Promise<void>,
): Promise<void> {
  await withServeRepo(async (repo) => {
    const type = ModelType.create(
      `@test/lifecycle-serve-${crypto.randomUUID().slice(0, 8)}`,
    );
    withMockedEnv(
      {},
      () =>
        modelRegistry.register({
          type,
          version: "2026.12.12.1",
          methods: {
            finish: {
              description: "Finish",
              arguments: z.object({}),
              execute: () => Promise.resolve({}),
            },
          },
          lifecycle: {
            states: ["draft", "done"],
            initial: "draft",
            final: ["done"],
            transitions: { finish: { from: ["draft"], to: "done" } },
          },
        }),
    );
    try {
      const definition = Definition.create({
        name: `change-${crypto.randomUUID().slice(0, 8)}`,
        type: type.normalized,
      });
      await repo.repoContext.definitionRepo.save(type, definition);
      await fn(repo, { type, id: definition.id, name: definition.name });
    } finally {
      modelRegistry.invalidateType(type);
    }
  });
}

function lifecycleSet(gated: Gated, state = "done") {
  return {
    type: "model.lifecycle.set",
    id: crypto.randomUUID(),
    payload: { modelIdOrName: gated.name, state },
  };
}

function key(repo: ServeRepo, gated: Gated) {
  return {
    repo: repo.repoContext.unifiedDataRepo,
    type: gated.type,
    modelId: gated.id,
    behaviorName: gated.name,
  };
}

async function stateOf(repo: ServeRepo, gated: Gated) {
  const read = await readLifecycleRecord(key(repo, gated));
  return read.kind === "read" ? read.value : undefined;
}

function refusedAs(frames: Frame[], text: string): boolean {
  const error = errorFrame(frames)?.error;
  return error?.code === "unauthorized" && error.message.includes(text);
}

Deno.test("serve lifecycle set: run without write is refused; write moves the state, settles the intent and records method null", async () => {
  await withGated(async (repo, gated) => {
    const refused = await sendRequest(
      createServeCtx(repo, RUN_ONLY),
      lifecycleSet(gated),
    );
    assert(refusedAs(refused, "write"), JSON.stringify(refused));
    assertEquals(await stateOf(repo, gated), undefined);

    await writeLifecycleIntent(key(repo, gated), {
      runId: "lost-run",
      method: "finish",
      from: "draft",
      to: "done",
      startedAt: "2026-12-12T00:00:00.000Z",
      settled: false,
    });
    const allowed = await sendRequest(
      createServeCtx(repo, WRITER),
      lifecycleSet(gated),
    );
    assertEquals(errorFrame(allowed), undefined, JSON.stringify(allowed));
    const reply = allowed.find((f) => f.type === "model.lifecycle.set");
    const data = (reply?.payload as { data: Record<string, unknown> }).data;
    assertEquals(data.state, "done");
    assertEquals(data.previousState, "draft");
    assertEquals(data.settledRunId, "lost-run");

    const record = await stateOf(repo, gated);
    assertEquals([record?.state, record?.method], ["done", null]);
    const intent = await readLifecycleIntent(key(repo, gated));
    assertEquals(intent.kind === "read" && intent.value.settled, true);
  });
});

Deno.test("serve lifecycle set: an integration token is refused by its ceiling, even with run on the behavior", async () => {
  await withGated(async (repo, gated) => {
    const runOnBehaviors: IntegrationLookup = {
      standingOf: () => ({
        kind: "active",
        ceiling: Ceiling.parse({
          version: 1,
          ceiling: [{ actions: ["read", "run"], resource: "model:*" }],
        }),
      }),
    };
    const frames = await sendRequest(
      createServeCtx(repo, WRITER, { integrations: runOnBehaviors }),
      lifecycleSet(gated),
      undefined,
      { client: "integration:lifecycle-test" },
    );
    assert(
      errorFrame(frames)?.error?.code === "unauthorized",
      JSON.stringify(frames),
    );
    assertEquals(await stateOf(repo, gated), undefined);
  });
});

Deno.test("serve lifecycle set: a restricted type needs admin", async () => {
  await withGated(async (repo, gated) => {
    const options = { restrictedModelTypes: [gated.type.normalized] };
    const refused = await sendRequest(
      createServeCtx(repo, WRITER, options),
      lifecycleSet(gated),
    );
    assert(refusedAs(refused, "access:*"), JSON.stringify(refused));
    const allowed = await sendRequest(
      createServeCtx(repo, ADMIN, options),
      lifecycleSet(gated),
    );
    assertEquals(errorFrame(allowed), undefined, JSON.stringify(allowed));
    assertEquals((await stateOf(repo, gated))?.state, "done");
  });
});

Deno.test("serve lifecycle set: writes the record while holding the behavior's model lock, the one a method run takes", async () => {
  await withGated(async (repo, gated) => {
    const repoData = repo.repoContext.unifiedDataRepo;
    const save = repoData.save.bind(repoData);
    const heldAtWrite: boolean[] = [];
    repoData.save = (type, modelId, data, content) => {
      if (data.name === "_lifecycle") {
        heldAtWrite.push(
          processLockHolderMarker.holdsModel(type.normalized, modelId),
        );
      }
      return save(type, modelId, data, content);
    };
    try {
      const frames = await sendRequest(
        createServeCtx(repo, WRITER),
        lifecycleSet(gated),
      );
      assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
    } finally {
      repoData.save = save;
    }
    assertEquals(heldAtWrite, [true]);
  });
});

Deno.test("serve lifecycle set: an unknown state is refused with its code", async () => {
  await withGated(async (repo, gated) => {
    const frames = await sendRequest(
      createServeCtx(repo, WRITER),
      lifecycleSet(gated, "archived"),
    );
    assertEquals(
      errorFrame(frames)?.error?.code,
      "lifecycle_state_unknown",
    );
  });
});

function serveOverSocket(ctx: ConnectionContext) {
  return Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      const activeRequests = new Map<string, AbortController>();
      socket.onmessage = (event) =>
        handleMessage(socket, ctx, activeRequests, event);
      const teardown = createConnectionTeardown({
        ctx,
        activeRequests,
        activeSubscriptions: new Set(),
        subscriptionTimers: new Map(),
        sessionTimeout: null,
        workerAttachment: undefined,
      });
      socket.onclose = () => teardown(true);
      return response;
    },
  );
}

Deno.test({
  name:
    "serve lifecycle set: the CLI's request reaches a running serve and its reply passes the CLI's schema",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withGated(async (repo, gated) => {
      const serve = serveOverSocket(createServeCtx(repo));
      try {
        const reply = await requestServerResponse<ModelLifecycleSetResponse>(
          { server: `http://127.0.0.1:${serve.addr.port}`, headers: {} },
          {
            type: "model.lifecycle.set",
            payload: { modelIdOrName: gated.name, state: "done" },
          },
          ModelLifecycleSetReplySchema,
        );
        assertEquals(reply.data.state, "done");
        assertEquals(reply.data.previousState, "draft");
        assertEquals((await stateOf(repo, gated))?.method, null);
      } finally {
        await serve.shutdown();
      }
    });
  },
});

/** a behavior of a plain type sharing the lifecycle behavior's definition id */
async function withTwin(
  repo: ServeRepo,
  gated: Gated,
  fn: (plainType: ModelType) => Promise<void>,
): Promise<void> {
  const plainType = ModelType.create(
    // sorts first, so a lookup by id alone reaches the twin
    `@test/a-lifecycle-twin-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    type: plainType,
    version: "2026.12.12.1",
    methods: {
      finish: {
        description: "Finish",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  });
  try {
    const twin = Definition.create({
      name: `twin-${crypto.randomUUID().slice(0, 8)}`,
      type: plainType.normalized,
    });
    const definitions = repo.repoContext.definitionRepo;
    await definitions.save(plainType, twin);
    // save keeps ids unique, so the shared id comes from a copied file, as
    // it would in a repository; the scans leave the id cache on the twin
    const path = definitions.getPath(plainType, twin.id);
    await Deno.writeTextFile(
      path,
      (await Deno.readTextFile(path)).replace(
        `id: ${twin.id}`,
        `id: ${gated.id}`,
      ),
    );
    await definitions.findByNameGlobal(gated.name);
    await definitions.findByNameGlobal(twin.name);
    await fn(plainType);
  } finally {
    modelRegistry.invalidateType(plainType);
  }
}

async function versionsUnder(repo: ServeRepo, type: ModelType, id: string) {
  return (await repo.repoContext.unifiedDataRepo.listVersions(
    type,
    id,
    "_lifecycle",
  )).length;
}

Deno.test("serve lifecycle set: with one id under two types, it never writes under a type it did not authorize and lock", async () => {
  await withGated(async (repo, gated) => {
    await withTwin(repo, gated, async (plainType) => {
      const frames = await sendRequest(
        createServeCtx(repo, WRITER),
        lifecycleSet(gated),
      );
      // findById(type, id) refuses when its id-only cache names the twin's
      // file; once it scans the type instead, this becomes a write under gated
      assertEquals(errorFrame(frames)?.error?.code, "not_found");
      assertEquals(await versionsUnder(repo, gated.type, gated.id), 0);
      assertEquals(await versionsUnder(repo, plainType, gated.id), 0);
    });
  });
});

Deno.test("cli lifecycle set: with one id under two types, the write lands only under the type it resolved and locked", async () => {
  await initializeLogging({});
  await withGated(async (repo, gated) => {
    await withTwin(repo, gated, async (plainType) => {
      await createModelLifecycleCommand("behavior").parse([
        "set",
        gated.name,
        "done",
        "--repo-dir",
        repo.repoDir,
      ]);
      assertEquals(await versionsUnder(repo, gated.type, gated.id), 1);
      assertEquals(await versionsUnder(repo, plainType, gated.id), 0);
    });
  });
});
