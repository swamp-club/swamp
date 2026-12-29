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

import { AsyncLocalStorage } from "node:async_hooks";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { createPromotionServer } from "../src/cli/promotion_server.ts";
import { PromotionSession } from "../src/cli/promotion_session.ts";
import { PromotionItem } from "../src/domain/promotion/promotion_item.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { PromotionRefusedError } from "../src/libswamp/workspace/promotion_server.ts";
import type { PromotionServer } from "../src/libswamp/workspace/promotion_server.ts";
import { handleConnection } from "../src/serve/connection.ts";
import "../src/domain/models/models.ts";
import {
  createServeCtx,
  saveModel,
  saveWorkflow,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

function portZero(handler: (socket: WebSocket) => void) {
  const upgrades: string[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      upgrades.push(req.headers.get("authorization") ?? "");
      const { socket, response } = Deno.upgradeWebSocket(req);
      handler(socket);
      return response;
    },
  );
  return { upgrades, server, address: `ws://127.0.0.1:${server.addr.port}` };
}

Deno.test("PromotionSession: more than the burst's fifty requests cost one upgrade, and a reopen one more with a new token", async () => {
  const { upgrades, server, address } = portZero((socket) => {
    socket.onmessage = (event) => {
      const { type, id, payload } = JSON.parse(event.data);
      socket.send(JSON.stringify({ type, id, payload }));
    };
  });
  let tokens = 0;
  const session = new PromotionSession({
    server: address,
    headers: {},
    resolveToken: () => Promise.resolve(`t${++tokens}`),
  });
  try {
    for (let n = 0; n < 75; n++) {
      assertEquals(
        await session.request({ type: "workflow.search", payload: n }),
        n,
      );
    }
    assertEquals(upgrades, ["Bearer t1"]);
    await session.close();
    await session.request({ type: "workflow.search", payload: 0 });
    assertEquals(upgrades, ["Bearer t1", "Bearer t2"]);
  } finally {
    await session.close();
    await server.shutdown();
  }
});

async function withPromotionServer(
  fn: (server: PromotionServer, repo: ServeRepo) => Promise<void>,
): Promise<void> {
  await withServeRepo(async (repo) => {
    const ctx = createServeCtx(repo);
    ctx.controlPlaneStore = new FileSystemControlPlaneStore(
      join(repo.repoDir, ".swamp"),
    );
    // a socket's events run outside the test's async context, and so would read
    // the developer's own config dir
    const inTest = AsyncLocalStorage.snapshot();
    const { upgrades, server, address } = portZero((socket) => {
      handleConnection(socket, ctx, null);
      const onMessage = socket.onmessage!;
      socket.onmessage = (event) => inTest(() => onMessage.call(socket, event));
    });
    const promotion = createPromotionServer(
      new PromotionSession({
        server: address,
        headers: {},
        resolveToken: () => Promise.resolve(undefined),
      }),
    );
    try {
      await fn(promotion, repo);
      assertEquals(upgrades.length, 1);
    } finally {
      await promotion.close();
      await server.shutdown();
    }
  });
}

Deno.test("PromotionServer: lists and reads a serve's items by the ids it lists", async () => {
  await withPromotionServer(async (server, repo) => {
    const model = await saveModel(repo, "dns", { team: "edge" });
    await saveWorkflow(repo, "nightly", model);

    const behaviors = await server.listBehaviors();
    const behavior = behaviors.items.find((item) => item.name === "dns")!;
    assertEquals(behavior, {
      id: model.id,
      name: "dns",
      type: repo.modelType.normalized,
    });
    const readBehavior = await server.readBehavior(behavior);
    assert(readBehavior.ok);
    assert(
      readBehavior.item.equals(
        PromotionItem.behavior(behavior.type, model.toData()),
      ),
    );

    const workflows = await server.listWorkflows();
    const workflow = workflows.items.find((item) => item.name === "nightly")!;
    const readWorkflow = await server.readWorkflow(workflow, {
      behaviors: behaviors.items,
      workflows: workflows.items,
    });
    assert(readWorkflow.ok);
    assertEquals(readWorkflow.id, workflow.id);

    assertEquals((await server.listVaults()).items, []);
    assertEquals((await server.listExtensions()).items, []);
    assertEquals(await server.listSchedules(), []);
  });
});

Deno.test("PromotionServer: a created item edited with another's content reads back as that content", async () => {
  await withPromotionServer(async (server, repo) => {
    await server.createBehavior(repo.modelType.normalized, "dns");
    const created = (await server.listBehaviors()).items.find((item) =>
      item.name === "dns"
    )!;
    const sent = PromotionItem.behavior(repo.modelType.normalized, {
      id: crypto.randomUUID(),
      name: "dns",
      version: 1,
      tags: { team: "edge" },
      globalArguments: { zone: "ex\u0085ample" },
    });
    await server.editBehavior(created, sent.content);
    const read = await server.readBehavior(created);
    assert(read.ok);
    assertEquals(read.id, created.id, "the server's id is kept");
    assertEquals(read.item.content.globalArguments, {
      zone: "ex\u0085ample",
    });
    assertEquals(read.item.content.tags, { team: "edge" });

    await server.createWorkflow("nightly");
    const workflow = (await server.listWorkflows()).items.find((item) =>
      item.name === "nightly"
    )!;
    const workflowRead = await server.readWorkflow(workflow, {
      behaviors: [created],
      workflows: [workflow],
    });
    assert(workflowRead.ok);
    await server.editWorkflow(workflow, {
      ...workflowRead.item.content,
      description: "from here",
    });
    const edited = await server.readWorkflow(workflow, {
      behaviors: [created],
      workflows: [workflow],
    });
    assert(edited.ok);
    assertEquals(edited.item.content.description, "from here");
  });
});

Deno.test("PromotionServer: an edit that names another item is refused, and the session goes on", async () => {
  await withPromotionServer(async (server, repo) => {
    const dns = await saveModel(repo, "dns");
    const error = await assertRejects(
      () =>
        server.editBehavior(
          { id: dns.id, name: "dns" },
          { ...dns.toData(), type: repo.modelType.normalized, name: "other" },
        ),
      PromotionRefusedError,
      "Refusing to rename",
    );
    assert(error.code);
    assertEquals((await server.listBehaviors()).items.length, 1);
  });
});

Deno.test("PromotionServer: a vault is created and its keys are listed", async () => {
  await withPromotionServer(async (server) => {
    await server.createVault("local_encryption", "secrets");
    assertEquals(
      (await server.listVaults()).items.map((item) => item.name),
      ["secrets"],
    );
    assertEquals(await server.listVaultKeys("secrets"), []);
  });
});

Deno.test("PromotionServer: a schedule an edit added is listed, paused and listed as paused", async () => {
  await withPromotionServer(async (server, repo) => {
    const model = await saveModel(repo, "dns");
    const workflow = await saveWorkflow(repo, "nightly", model);
    const ref = { id: workflow.id, name: workflow.name };
    const unscheduled = await assertRejects(
      () => server.pauseSchedule(ref, "promoted"),
      PromotionRefusedError,
      "has no schedule to pause",
    );
    assert(unscheduled.code);

    const read = await server.readWorkflow(ref, {
      behaviors: [{ id: model.id, name: model.name }],
      workflows: [ref],
    });
    assert(read.ok);
    await server.editWorkflow(ref, {
      ...read.item.content,
      trigger: { schedule: "0 3 * * *" },
    });
    const entry = {
      workflowId: workflow.id,
      workflowName: "nightly",
      schedule: "0 3 * * *",
    };
    assertEquals(await server.listSchedules(), [{ ...entry, paused: false }]);
    await server.pauseSchedule(ref, "promoted");
    assertEquals(await server.listSchedules(), [{ ...entry, paused: true }]);
  });
});
