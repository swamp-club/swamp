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
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  closeV3Datastores,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { runAsUserConfigEdit } from "../src/infrastructure/datastore_v3/config_edit_scope.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import type { ServeAuthConfig } from "../src/domain/access/serve_auth_config.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { handleWorkflowDelete } from "../src/serve/handlers/workflow_handlers.ts";
import { createSyncGate, withSyncGate } from "../src/serve/sync_gate.ts";

await initializeLogging({});

const RUNS = 120;

const AUTH: ServeAuthConfig = {
  mode: "none",
  admins: [],
  allowedCollectives: [],
  allowedUsers: [],
  oauthProvider: "",
  groupsField: "",
  restrictedModelTypes: [],
  restrictedCommands: [],
  approveRequiresExplicitGrant: false,
  signalRequiresExplicitGrant: false,
  tagRequiresExplicitGrant: false,
  stepsRequireExplicitGrant: false,
};

interface Frame {
  type: string;
  payload?: { deleted: number; total: number };
  error?: { message: string };
}

async function withV3Repo(
  fn: (repoDir: string, datastorePath: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-workflow-delete-batched-" }),
  );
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
    await Deno.writeTextFile(
      markerPath,
      (await Deno.readTextFile(markerPath)).trimEnd() + "\n" + [
        "datastore:",
        "  type: filesystem",
        `  path: ${JSON.stringify(datastorePath)}`,
        "  format: 3",
      ].join("\n") + "\n",
    );
    await fn(repoDir, datastorePath);
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function seed(repoDir: string, runs: number) {
  const opened = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  const { repoContext } = opened;
  const workflow = Workflow.create({
    name: `batched-${crypto.randomUUID().slice(0, 8)}`,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "write",
            task: StepTask.model("writer", "execute"),
          }),
        ],
      }),
    ],
  });
  await runAsUserConfigEdit(() =>
    runInRootUnitOfWork(
      repoContext,
      { flush: undefined },
      () => repoContext.workflowRepo.save(workflow),
    )
  );
  await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
    for (let i = 0; i < runs; i++) {
      const run = WorkflowRun.create(workflow);
      run.start();
      await repoContext.workflowRunRepo.save(workflow.id, run);
    }
  });
  const ctx = {
    repoDir,
    repoContext,
    datastoreConfig: opened.datastoreConfig,
    datastoreResolver: opened.datastoreResolver,
    authConfig: AUTH,
    syncGate: createSyncGate(),
  } as unknown as ConnectionContext;
  return { ...opened, workflow, ctx };
}

function socketOf(onFrame: (frame: Frame) => void): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send: (data: string) => onFrame(JSON.parse(data)),
    close() {},
  } as unknown as WebSocket;
}

async function deleteOver(
  ctx: ConnectionContext,
  workflowId: string,
  onFrame: (frame: Frame, controller: AbortController) => void = () => {},
): Promise<Frame[]> {
  const frames: Frame[] = [];
  const controller = new AbortController();
  await handleWorkflowDelete(
    socketOf((frame) => {
      frames.push(frame);
      onFrame(frame, controller);
    }),
    ctx,
    crypto.randomUUID(),
    { workflowIdOrName: workflowId },
    controller,
    null,
  );
  return frames;
}

Deno.test("workflow delete on v3: serve commits one tombstone per run, a batch at a time, and a write queued during it lands before it ends", async () => {
  await withV3Repo(async (repoDir) => {
    const { ctx, workflow, datastoreConfig, repoContext } = await seed(
      repoDir,
      RUNS,
    );
    if (isCustomDatastoreConfig(datastoreConfig)) throw new Error("not v3");
    const store = v3DatastoreFor(repoDir, datastoreConfig).commitStore;
    const before = (await store.changesSince(0, 100_000)).at(-1)!.cursor;

    const order: string[] = [];
    let queued: Promise<void> | undefined;
    const frames = await deleteOver(ctx, workflow.id, (frame) => {
      order.push(frame.type);
      if (frame.type === "workflow.delete.part") {
        queued ??= withSyncGate(ctx.syncGate, () => {
          order.push("other write");
          return Promise.resolve();
        });
      }
    });
    await queued;

    assertEquals(frames.at(-1)?.type, "workflow.delete");
    assertEquals(order.indexOf("other write"), 1);
    assertEquals(
      frames.filter((f) => f.type === "workflow.delete.part").map((f) =>
        f.payload!.deleted
      ),
      [50, 100, 120],
    );

    // one commit per run, as before batching; a repo-local definition is a
    // file, not a commit
    const changes = await store.changesSince(before, 100_000);
    assertEquals(changes.length, RUNS);
    assertEquals(
      new Set(changes.map((c) => c.commit.partition.toString())).size,
      RUNS,
    );
    for (const { commit } of changes) {
      assertEquals(commit.partition.kind, "run");
      assertEquals(
        commit.ops.map((op) =>
          op.kind === "tombstone" ? op.intent.kind : op.kind
        ),
        ["run.delete"],
      );
    }
    assertEquals(await repoContext.workflowRepo.findById(workflow.id), null);
    assertEquals(
      (await repoContext.workflowRunRepo.findAllByWorkflowId(workflow.id))
        .length,
      0,
    );
  });
});

Deno.test("workflow delete on v3: a delete cancelled after a batch keeps the workflow and the rest of its runs, and running it again finishes", async () => {
  await withV3Repo(async (repoDir) => {
    const { ctx, workflow, repoContext } = await seed(repoDir, RUNS);

    const cancelled = await deleteOver(
      ctx,
      workflow.id,
      (frame, controller) => {
        if (frame.type === "workflow.delete.part") controller.abort();
      },
    );

    assertEquals(cancelled.at(-1)?.type, "error");
    assertStringIncludes(
      cancelled.at(-1)!.error!.message,
      `after 50 of ${RUNS} runs`,
    );
    assertEquals(
      (await repoContext.workflowRepo.findById(workflow.id))?.name,
      workflow.name,
    );
    assertEquals(
      (await repoContext.workflowRunRepo.findAllByWorkflowId(workflow.id))
        .length,
      RUNS - 50,
    );

    const again = await deleteOver(ctx, workflow.id);

    assertEquals(again.at(-1)?.type, "workflow.delete");
    assertEquals(await repoContext.workflowRepo.findById(workflow.id), null);
  });
});
