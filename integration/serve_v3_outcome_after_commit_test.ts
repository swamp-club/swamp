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
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { COMMIT_UNREACHABLE_CODE } from "../src/domain/datastore_v3/commit_log_unit_of_work.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import {
  type ActiveRun,
  ActiveRunRegistry,
} from "../src/serve/active_run_registry.ts";
import type { BufferTerminal } from "../src/serve/run_event_buffer.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  sendRequest,
} from "./serve_request_harness.ts";
import { type RowRepos, runCli } from "./usecase_sync_fixtures.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { closeV3DatastoresAfterFailure } from "../src/cli/v3_teardown.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { whenRunCommits } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { RunTrackerStore } from "../src/infrastructure/persistence/run_tracker_store.ts";
import { createWorkflowRunId } from "../src/domain/workflows/workflow_id.ts";
import { cancelSuspendedRunAndPush } from "../src/serve/suspended_run_cancel.ts";
import {
  faults,
  registerBigWriter,
  seedModel,
  seedWorkflow,
  withFaults,
} from "./v3_commit_fault_helpers.ts";

await initializeLogging({});

interface Followed {
  readonly events: string[];
  terminal?: BufferTerminal;
}

class FollowingRegistry extends ActiveRunRegistry {
  readonly followed: Followed[] = [];

  override register(run: ActiveRun): void {
    super.register(run);
    const followed: Followed = { events: [] };
    this.followed.push(followed);
    run.buffer.subscribe({
      onEvent: (_seq, event) => followed.events.push(event.kind),
      onTerminal: (terminal) => {
        followed.terminal = terminal;
      },
      onDetach: () => {},
    });
  }
}

function v3ServeCtx(
  repos: RowRepos,
  registry?: ActiveRunRegistry,
): ConnectionContext {
  return {
    ...createServeCtx(
      repos.serveRepo,
      undefined,
      registry === undefined ? {} : { activeRunRegistry: registry },
    ),
    holdRepliesUntilCommitted: true,
  };
}

async function methodRun(
  repos: RowRepos,
  cut: boolean,
  registry?: ActiveRunRegistry,
): Promise<Frame[]> {
  const type: ModelType = registerBigWriter(cut);
  try {
    const name = `big-${crypto.randomUUID().slice(0, 8)}`;
    await seedModel(repos, type, name);
    return await sendRequest(v3ServeCtx(repos, registry), {
      type: "model.method.run",
      id: crypto.randomUUID(),
      payload: { modelIdOrName: name, methodName: "write" },
    });
  } finally {
    modelRegistry.invalidateType(type);
  }
}

function eventKinds(frames: Frame[]): string[] {
  return frames
    .filter((frame) => frame.type === "event")
    .map((frame) => (frame.event as { kind: string }).kind);
}

Deno.test({
  name:
    "serve v3 outcome after commit: a method run whose commit cannot reach the storage sends no completed event, only the error (swamp-club#3759)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withFaults(async (repos) => {
      const frames = await methodRun(repos, true);
      assert(!eventKinds(frames).includes("completed"), JSON.stringify(frames));
      assert(
        !frames.some((frame) => frame.type === "done"),
        JSON.stringify(frames),
      );
      const error = errorFrame(frames)?.error;
      assertEquals(
        error?.code,
        COMMIT_UNREACHABLE_CODE,
        JSON.stringify(frames),
      );
      assertStringIncludes(error?.message ?? "", "steps had already run");
    });
  },
});

Deno.test({
  name:
    "serve v3 outcome after commit: a method run whose commit lands sends completed, then done (swamp-club#3759)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withFaults(async (repos) => {
      const frames = await methodRun(repos, false);
      assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
      const types = frames.map((frame) =>
        frame.type === "event"
          ? `event:${(frame.event as { kind: string }).kind}`
          : frame.type
      );
      const completed = types.indexOf("event:completed");
      assert(completed >= 0, types.join(", "));
      assert(types.indexOf("done") > completed, types.join(", "));
    });
  },
});

Deno.test({
  name:
    "serve v3 outcome after commit: a detached method run whose commit cannot reach the storage shows its followers no completed event, then the error (swamp-club#3759)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withFaults(async (repos) => {
      const registry = new FollowingRegistry();
      await methodRun(repos, true, registry);
      assertEquals(registry.followed.length, 1);
      const [followed] = registry.followed;
      assert(
        !followed.events.includes("completed"),
        followed.events.join(", "),
      );
      const terminal = followed.terminal;
      assert(terminal?.kind === "error", JSON.stringify(terminal));
      assertEquals(terminal.code, COMMIT_UNREACHABLE_CODE);
      assertStringIncludes(terminal.message, "steps had already run");
    });
  },
});

Deno.test({
  name:
    "serve v3 outcome after commit: a detached method run whose commit lands shows its followers completed, then done (swamp-club#3759)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withFaults(async (repos) => {
      const registry = new FollowingRegistry();
      await methodRun(repos, false, registry);
      assertEquals(registry.followed.length, 1);
      const [followed] = registry.followed;
      assert(
        followed.events.includes("completed"),
        followed.events.join(", "),
      );
      assertEquals(followed.terminal?.kind, "done");
    });
  },
});

for (const commits of [false, true]) {
  Deno.test({
    name: `serve v3 outcome after commit: a cancel through serve whose commit ${
      commits ? "lands ends" : "fails leaves"
    } the suspended run ${
      commits ? "in both its record and" : "as it was, in its record and"
    } run history (swamp-club#6346)`,
    ignore: Deno.build.os === "windows",
    async fn() {
      await withFaults(async (repos) => {
        const workflow = await seedWorkflow(repos, "unused", [
          Step.create({ name: "gate", task: StepTask.manualApproval("ok?") }),
        ]);
        await runCli({
          args: ["workflow", "run", workflow.name, "--repo-dir", repos.repoA]
            .concat("--json"),
        });
        const [{ id }] = await repos.a.repoContext.workflowRunRepo
          .findSummariesByStatus(workflow.id, "suspended");
        const ctx = v3ServeCtx(repos, new ActiveRunRegistry());
        const runTracker = RunTrackerStore.fromSwampDir(
          swampPath(repos.repoA),
          {
            whenRunCommits: (runId, change) =>
              whenRunCommits(ctx.repoContext, runId, change),
          },
        );
        try {
          faults.appendFails = !commits;
          const cancel = cancelSuspendedRunAndPush(
            { ...ctx, runTracker },
            { runId: id, reason: "stop" },
            () => true,
          );
          if (commits) {
            assertEquals((await cancel).status, "cancelled");
          } else {
            const error = await cancel.then(() => undefined, (e) => e);
            assert(error !== undefined, "the cancel reported success");
            await closeV3DatastoresAfterFailure(error);
          }
          faults.appendFails = false;
          const { repoContext } = await requireInitializedRepoUnlocked({
            repoDir: repos.repoA,
            outputMode: "json",
          });
          const run = await repoContext.workflowRunRepo.findById(
            workflow.id,
            createWorkflowRunId(id),
          );
          const expected = commits ? "cancelled" : "suspended";
          assertEquals(run?.status, expected);
          assertEquals(runTracker.findById(id)?.status, expected);
        } finally {
          runTracker.close();
        }
      });
    },
  });
}
