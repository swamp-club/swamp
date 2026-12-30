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

import { equal } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { SourcePlacement } from "../src/domain/remote/source_placement.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createWorkerListDeps,
  workerList,
} from "../src/libswamp/worker/list.ts";
import type { Workflow } from "../src/domain/workflows/workflow.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import type { EventSourceStatus } from "../src/serve/event_sources/event_source_host.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  type EventServe,
  eventServe,
  eventSettings,
  orderWorkflow,
  runsOf,
} from "./event_source_serve_harness.ts";
import type { ServeRepo } from "./serve_request_harness.ts";
import type { TrackedCtx } from "./serve_signal_harness.ts";
import {
  type SourceRig,
  type SourceUpstream,
  withSourceRig,
} from "./worker_event_source_harness.ts";

export const SLOW = { timeoutMs: 30_000 };

/** the repo of an orchestrator, as the serve that hosts its sources opens it */
export async function withRepoAt(
  repoDir: string,
  configDir: string,
  fn: (repo: ServeRepo) => Promise<void>,
): Promise<void> {
  await withMockedEnv({ SWAMP_CONFIG_DIR: configDir }, async () => {
    const opened = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    await fn({
      repoDir: opened.repoDir,
      repoContext: opened.repoContext,
      datastoreConfig: opened.datastoreConfig,
      datastoreResolver: opened
        .datastoreResolver as ConnectionContext["datastoreResolver"],
      modelType: ModelType.create("test/unused"),
    });
  });
}

export async function listedSources(
  { orchestrator: { repoContext } }: SourceRig,
): Promise<Record<string, string[] | undefined>> {
  const deps = createWorkerListDeps(
    repoContext.dataQueryService,
    repoContext.definitionRepo,
  );
  for await (
    const event of workerList(createLibSwampContext(), deps, {
      includeDisconnected: true,
    })
  ) {
    if (event.kind === "error") throw new Error(event.error.message);
    if (event.kind === "completed") {
      return Object.fromEntries(
        event.data.workers.map((w) => [w.name, w.eventSources]),
      );
    }
  }
  throw new Error("worker list did not complete");
}

export async function listsSources(
  rig: SourceRig,
  expected: Record<string, string[]>,
): Promise<void> {
  await waitFor(
    async () => equal(await listedSources(rig), expected),
    `worker list shows ${JSON.stringify(expected)}`,
    SLOW,
  );
}

export interface PlacedSource {
  readonly rig: SourceRig;
  readonly serve: EventServe;
  readonly status: () => EventSourceStatus;
  readonly workflow: Workflow;
  /** the runs its events started */
  readonly runs: () => ReturnType<typeof runsOf>;
  readonly running: (worker: string) => Promise<void>;
  /** while held, a source that ended is not placed again, however long the test takes */
  readonly starts: { held: boolean };
}

/** a serve whose one source is placed on the rig's workers, and leads */
export async function withPlacedSource(
  placement: SourcePlacement,
  fn: (placed: PlacedSource) => Promise<void>,
  options: Parameters<typeof withSourceRig>[1] & {
    readonly config?: Record<string, unknown>;
    readonly adjust?: (ctx: TrackedCtx) => void;
    readonly before?: (rig: SourceRig) => Promise<void>;
  } = {},
): Promise<void> {
  await withSourceRig(async (rig) => {
    await options.before?.(rig);
    await withRepoAt(
      rig.orchestrator.repoDir,
      join(rig.dir, "config"),
      async (repo) => {
        const workflow = await orderWorkflow(repo);
        const settings = await eventSettings(repo.repoDir, [{
          type: rig.type,
          workflow: workflow.name,
          config: { url: rig.upstream.url, mode: "known", ...options.config },
          ...placement,
        }]);
        const starts = { held: false };
        await using serve = eventServe(repo, settings, {
          placements: {
            take: (entry, options) =>
              starts.held
                ? { kind: "waiting", waitingFor: "the test" }
                : rig.placements.take(entry, options),
          },
          ...(options.adjust ? { adjust: options.adjust } : {}),
        });
        const status = () => serve.host.status()[0];
        serve.host.lead();
        await fn({
          rig,
          serve,
          status,
          starts,
          workflow,
          runs: () => runsOf(repo, workflow),
          running: (worker) =>
            waitFor(
              () => status().state === "running" && status().worker === worker,
              `the source runs on ${worker}`,
              SLOW,
            ),
        });
      },
    );
  }, { ...options, worker: { sourceKillGraceMs: 200, ...options.worker } });
}

/** holds every run record back until it is let go, so an emit stays pending */
export function heldRecords() {
  const free = Promise.withResolvers<void>();
  const state = { held: 0 };
  return {
    state,
    release: () => free.resolve(),
    adjust: (ctx: TrackedCtx) => {
      const runs = ctx.repoContext.workflowRunRepo;
      ctx.repoContext.workflowRunRepo = new Proxy(runs, {
        get(of, name) {
          const member = Reflect.get(of, name, of);
          if (typeof member !== "function") return member;
          if (name !== "save") return member.bind(of);
          return async (...args: unknown[]) => {
            state.held++;
            await free.promise;
            return member.apply(of, args);
          };
        },
      });
    },
  };
}

/** delivers what is not acknowledged again and again, as a broker does */
export async function acknowledgedAll(
  { queue }: SourceUpstream,
  count: number,
): Promise<void> {
  await waitFor(
    () => {
      if (queue.acknowledged() === count) return true;
      queue.redeliver();
      return false;
    },
    `${count} events acknowledged`,
    SLOW,
  );
}
