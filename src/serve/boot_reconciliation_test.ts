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

import { processHostIdentity } from "../infrastructure/runtime/process.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { entryRunRecorded, PendingRunEntries } from "./pending_run_entries.ts";
import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { UserError } from "../domain/errors.ts";
import { serverTokenSecretFingerprint } from "../domain/models/access/server_token_model.ts";
import { UNREADABLE_CONTENT_CODE } from "../domain/datastore/unreadable_content.ts";
import {
  type BootReconciliationDeps,
  checkTokenHealth,
  CLAIM_TTL_MS,
  cleanupExpiredClaims,
  hydrateLocalCache,
  type HydrateLocalCacheDeps,
  MAX_RECONCILE_ATTEMPTS,
  RECONCILE_ATTEMPTS_TTL_MS,
  reconcileRemoteInterruptedRuns,
  type ReconcileRemoteInterruptedRunsDeps,
  replayPendingRuns,
  type ReplayPendingRunsDeps,
  sweepStaleRecords,
  sweepTokenConsistency,
  teamModeRunLiveness,
  type TokenConsistencyDeps,
  webhookReplayTargets,
} from "./boot_reconciliation.ts";
import { parseWebhookFlag, WebhookService } from "./webhook.ts";
import type {
  DatastoreSyncOptions,
  DatastoreSyncService,
} from "../domain/datastore/datastore_sync_service.ts";
import type {
  PendingRunEntry,
  PendingRunOwner,
} from "../infrastructure/persistence/run_tracker_store.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  signalChange,
  type UnscopedChange,
  useUnscopedChangeReporterForTesting,
} from "../infrastructure/persistence/unit_of_work_scope.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type { HeartbeatRecord } from "./instance_heartbeat.ts";
import { ActiveRun, type ActiveRunData } from "../domain/models/active_run.ts";
import { Data } from "../domain/data/data.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";

await initializeLogging({});

const encoder = new TextEncoder();

interface DataItem {
  modelName: string;
  dataName: string;
  modelType: string;
  attrs: Record<string, unknown>;
}

function makeData(
  item: DataItem,
): { data: Data; modelType: ModelType; modelId: string } {
  const modelType = ModelType.create(item.modelType);
  const modelId = `def-${item.modelName}`;
  const data = Data.create({
    name: item.dataName,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "resource", modelName: item.modelName },
    ownerDefinition: { ownerType: "model-method", ownerRef: modelId },
  });
  return { data, modelType, modelId };
}

interface SaveCall {
  modelType: string;
  modelId: string;
  dataName: string;
  content: Record<string, unknown>;
}

function createHarness(
  items: Map<string, DataItem[]>,
  opts?: { failSave?: boolean; unreadable?: ReadonlySet<string> },
) {
  const saves: SaveCall[] = [];
  const contentMap = new Map<string, Uint8Array>();
  const dataByType = new Map<
    string,
    Array<{ data: Data; modelType: ModelType; modelId: string }>
  >();

  for (const [typeKey, typeItems] of items) {
    const dataItems: Array<
      { data: Data; modelType: ModelType; modelId: string }
    > = [];
    for (const item of typeItems) {
      const d = makeData(item);
      dataItems.push(d);
      const key = `${d.modelType.normalized}/${d.modelId}/${d.data.name}`;
      contentMap.set(key, encoder.encode(JSON.stringify(item.attrs)));
    }
    dataByType.set(typeKey, dataItems);
  }

  const deps: BootReconciliationDeps = {
    repoContext: {
      unifiedDataRepo: {
        findAllForType: (type: ModelType) => {
          return Promise.resolve(dataByType.get(type.normalized) ?? []);
        },
        getContent: (
          type: ModelType,
          modelId: string,
          dataName: string,
        ) => {
          const key = `${type.normalized}/${modelId}/${dataName}`;
          if (opts?.unreadable?.has(key)) {
            return Promise.reject(
              new UserError(`${key} is unreadable`, UNREADABLE_CONTENT_CODE),
            );
          }
          return Promise.resolve(contentMap.get(key) ?? null);
        },
        save: (
          type: ModelType,
          modelId: string,
          data: Data,
          content: Uint8Array,
        ) => {
          if (opts?.failSave) {
            return Promise.reject(new Error("save failed"));
          }
          const parsed = JSON.parse(
            new TextDecoder().decode(content),
          ) as Record<string, unknown>;
          saves.push({
            modelType: type.normalized,
            modelId,
            dataName: data.name,
            content: parsed,
          });
          return Promise.resolve({ version: 2 });
        },
      },
    } as unknown as RepositoryContext,
  };

  return { deps, saves, contentMap };
}

Deno.test("sweepStaleRecords: clean boot returns zeros with no writes", async () => {
  const h = createHarness(new Map());
  const result = await sweepStaleRecords(h.deps);

  assertEquals(result, {
    leases: 0,
    pendingDispatches: 0,
    workers: 0,
    deferredOwners: [],
    failed: 0,
  });
  assertEquals(h.saves.length, 0);
});

Deno.test("sweepStaleRecords: expires active leases", async () => {
  const h = createHarness(
    new Map([
      ["swamp/step-lease", [
        {
          modelName: "leases",
          dataName: "data-main",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "lease-1", state: "active" },
        },
        {
          modelName: "leases",
          dataName: "data-secondary",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "lease-2", state: "active" },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.leases, 2);
  assertEquals(h.saves.length, 2);
  assertEquals(h.saves[0].modelType, "swamp/step-lease");
  assertEquals(h.saves[0].content.state, "expired");
  assertEquals(h.saves[0].content.leaseId, "lease-1");
  assertEquals(h.saves[0].content.error, "orchestrator restart");
  assertEquals(typeof h.saves[0].content.endedAt, "string");
  assertEquals(h.saves[1].content.leaseId, "lease-2");
  assertEquals(h.saves[1].content.state, "expired");
});

Deno.test("sweepStaleRecords: an unreadable lease record is skipped, and the sweep goes on (swamp-club#3617)", async () => {
  const h = createHarness(
    new Map([
      ["swamp/step-lease", [
        {
          modelName: "leases",
          dataName: "data-torn",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "lease-torn", state: "active" },
        },
        {
          modelName: "leases",
          dataName: "data-main",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "lease-1", state: "active" },
        },
      ]],
    ]),
    { unreadable: new Set(["swamp/step-lease/def-leases/data-torn"]) },
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.leases, 1);
  assertEquals(h.saves.map((save) => save.content.leaseId), ["lease-1"]);
});

Deno.test("sweepStaleRecords: orphans waiting pending dispatches", async () => {
  const h = createHarness(
    new Map([
      ["swamp/pending-dispatch", [
        {
          modelName: "pending",
          dataName: "data-main",
          modelType: "swamp/pending-dispatch",
          attrs: { queueId: "q-1", state: "waiting" },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.pendingDispatches, 1);
  assertEquals(h.saves.length, 1);
  assertEquals(h.saves[0].modelType, "swamp/pending-dispatch");
  assertEquals(h.saves[0].content.state, "orphaned");
  assertEquals(h.saves[0].content.queueId, "q-1");
  assertEquals(typeof h.saves[0].content.endedAt, "string");
});

Deno.test("sweepStaleRecords: disconnects stale workers with full field update", async () => {
  const h = createHarness(
    new Map([
      ["swamp/worker", [
        {
          modelName: "worker-w1",
          dataName: "state-main",
          modelType: "swamp/worker",
          attrs: {
            name: "w1",
            status: "idle",
            activeDispatchIds: ["d-1", "d-2"],
            eventSources: ["orders"],
            lastSeenAt: "2026-01-01T00:00:00.000Z",
            verifyFailureReason: "probe failed",
          },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.workers, 1);
  assertEquals(h.saves.length, 1);
  assertEquals(h.saves[0].modelType, "swamp/worker");
  assertEquals(h.saves[0].content.status, "disconnected");
  assertEquals(h.saves[0].content.name, "w1");
  assertEquals(h.saves[0].content.activeDispatchIds, []);
  assertEquals(h.saves[0].content.eventSources, undefined);
  assertEquals(typeof h.saves[0].content.disconnectedAt, "string");
  assertEquals(typeof h.saves[0].content.lastSeenAt, "string");
  assertEquals(h.saves[0].content.verifyFailureReason, undefined);
});

Deno.test("sweepStaleRecords: save failure warns but continues sweeping", async () => {
  const h = createHarness(
    new Map([
      ["swamp/step-lease", [
        {
          modelName: "leases",
          dataName: "data-main",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "bad-lease", state: "active" },
        },
        {
          modelName: "leases",
          dataName: "data-secondary",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "good-lease", state: "active" },
        },
      ]],
    ]),
    { failSave: true },
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.leases, 0);
  assertEquals(h.saves.length, 0);
});

Deno.test("sweepStaleRecords: mixed save failure and success across model types", async () => {
  let saveCount = 0;
  const leaseItem = makeData({
    modelName: "leases",
    dataName: "data-main",
    modelType: "swamp/step-lease",
    attrs: { leaseId: "l1", state: "active" },
  });
  const leaseAttrs = { leaseId: "l1", state: "active" };

  const workerItem = makeData({
    modelName: "worker-w1",
    dataName: "state-main",
    modelType: "swamp/worker",
    attrs: { name: "w1", status: "busy" },
  });
  const workerAttrs = { name: "w1", status: "busy" };

  const contentMap = new Map<string, Uint8Array>();
  contentMap.set(
    `${leaseItem.modelType.normalized}/${leaseItem.modelId}/${leaseItem.data.name}`,
    encoder.encode(JSON.stringify(leaseAttrs)),
  );
  contentMap.set(
    `${workerItem.modelType.normalized}/${workerItem.modelId}/${workerItem.data.name}`,
    encoder.encode(JSON.stringify(workerAttrs)),
  );

  const saves: SaveCall[] = [];
  const deps: BootReconciliationDeps = {
    repoContext: {
      unifiedDataRepo: {
        findAllForType: (type: ModelType) => {
          if (type.normalized === "swamp/step-lease") {
            return Promise.resolve([leaseItem]);
          }
          if (type.normalized === "swamp/worker") {
            return Promise.resolve([workerItem]);
          }
          return Promise.resolve([]);
        },
        getContent: (
          type: ModelType,
          modelId: string,
          dataName: string,
        ) => {
          const key = `${type.normalized}/${modelId}/${dataName}`;
          return Promise.resolve(contentMap.get(key) ?? null);
        },
        save: (
          type: ModelType,
          modelId: string,
          data: Data,
          content: Uint8Array,
        ) => {
          saveCount++;
          if (saveCount === 1) {
            return Promise.reject(new Error("lease save failed"));
          }
          const parsed = JSON.parse(
            new TextDecoder().decode(content),
          ) as Record<string, unknown>;
          saves.push({
            modelType: type.normalized,
            modelId,
            dataName: data.name,
            content: parsed,
          });
          return Promise.resolve({ version: 2 });
        },
      },
    } as unknown as RepositoryContext,
  };

  const result = await sweepStaleRecords(deps);

  assertEquals(result.leases, 0);
  assertEquals(result.pendingDispatches, 0);
  assertEquals(result.workers, 1);
});

Deno.test("sweepStaleRecords: skips records with missing leaseId attribute", async () => {
  const h = createHarness(
    new Map([
      ["swamp/step-lease", [
        {
          modelName: "leases",
          dataName: "data-main",
          modelType: "swamp/step-lease",
          attrs: { state: "active" },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.leases, 0);
  assertEquals(h.saves.length, 0);
});

Deno.test("sweepStaleRecords: skips records with missing queueId attribute", async () => {
  const h = createHarness(
    new Map([
      ["swamp/pending-dispatch", [
        {
          modelName: "pending",
          dataName: "data-main",
          modelType: "swamp/pending-dispatch",
          attrs: { state: "waiting" },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.pendingDispatches, 0);
  assertEquals(h.saves.length, 0);
});

Deno.test("sweepStaleRecords: skips records with missing worker name attribute", async () => {
  const h = createHarness(
    new Map([
      ["swamp/worker", [
        {
          modelName: "worker-orphan",
          dataName: "state-main",
          modelType: "swamp/worker",
          attrs: { status: "idle" },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result.workers, 0);
  assertEquals(h.saves.length, 0);
});

interface ReplayedWebhook {
  pendingRunId: string;
  workflowIdOrName: string;
  route: string;
}

interface ReplayedCron {
  pendingRunId: string;
  workflowIdOrName: string;
}

function createReplayHarness(
  pending: PendingRunEntry[],
  opts: {
    hasWebhook?: boolean;
    hasCron?: boolean;
    configuredWebhookWorkflows?: ReadonlySet<string>;
    configuredWebhookRoutes?: ReadonlySet<string>;
    configuredCronWorkflows?: ReadonlySet<string>;
  } = {},
) {
  const deleted: string[] = [];
  const webhookReplays: ReplayedWebhook[] = [];
  const cronReplays: ReplayedCron[] = [];

  const claimed: { id: string; owner: PendingRunOwner }[] = [];
  const runTracker = {
    findAllPendingRuns: () => pending,
    deletePendingRun: (id: string) => deleted.push(id),
    claimPendingRun: (id: string, owner: PendingRunOwner) => {
      claimed.push({ id, owner });
      return true;
    },
  } as unknown as ReplayPendingRunsDeps["runTracker"];

  const webhookService = opts.hasWebhook !== false
    ? {
      enqueueForReplay: (entry: ReplayedWebhook) => webhookReplays.push(entry),
    } as unknown as ReplayPendingRunsDeps["webhookService"]
    : undefined;

  const scheduledExecution = opts.hasCron !== false
    ? {
      enqueueForReplay: (entry: ReplayedCron) => cronReplays.push(entry),
    } as unknown as ReplayPendingRunsDeps["scheduledExecution"]
    : undefined;

  const configuredWebhookWorkflows = opts.configuredWebhookWorkflows ??
    new Set(
      pending.filter((e) => e.source === "webhook").map((e) =>
        e.workflowIdOrName
      ),
    );
  const configuredWebhookRoutes = opts.configuredWebhookRoutes ??
    new Set(
      pending.filter((e) => e.source === "webhook" && e.route).map((e) =>
        e.route!
      ),
    );
  const configuredCronWorkflows = opts.configuredCronWorkflows ??
    new Set(
      pending.filter((e) => e.source === "cron").map((e) => e.workflowIdOrName),
    );

  const deps: ReplayPendingRunsDeps = {
    runTracker,
    webhookService,
    scheduledExecution,
    configuredWebhookWorkflows,
    configuredWebhookRoutes,
    configuredCronWorkflows,
  };

  return {
    deps,
    deleted,
    webhookReplays,
    cronReplays,
    claimed,
  };
}

Deno.test("replayPendingRuns: returns 0 with no pending runs", async () => {
  const h = createReplayHarness([]);
  assertEquals(await replayPendingRuns(h.deps), 0);
});

Deno.test("replayPendingRuns: replays webhook run to webhook service", async () => {
  const h = createReplayHarness([{
    id: "pr-1",
    source: "webhook",
    workflowIdOrName: "deploy-flow",
    payload: JSON.stringify({
      body: { ref: "main" },
      headers: { "x-sig": "abc" },
      route: "/hooks/deploy",
    }),
    route: "/hooks/deploy",
    createdAt: "2026-01-01T00:00:00Z",
  }]);

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.webhookReplays.length, 1);
  assertEquals(h.webhookReplays[0].workflowIdOrName, "deploy-flow");
  assertEquals(h.webhookReplays[0].pendingRunId, "pr-1");
});

Deno.test("replayPendingRuns: replays cron run to scheduled execution", async () => {
  const h = createReplayHarness([{
    id: "pr-2",
    source: "cron",
    workflowIdOrName: "nightly-sync",
    createdAt: "2026-01-01T00:00:00Z",
  }]);

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.cronReplays.length, 1);
  assertEquals(h.cronReplays[0].workflowIdOrName, "nightly-sync");
  assertEquals(h.cronReplays[0].pendingRunId, "pr-2");
});

Deno.test("replayPendingRuns: discards webhook run with corrupt payload", async () => {
  const h = createReplayHarness([{
    id: "pr-bad",
    source: "webhook",
    workflowIdOrName: "deploy-flow",
    payload: "not-json{{{",
    route: "/hooks/deploy",
    createdAt: "2026-01-01T00:00:00Z",
  }]);

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 0);
  assertEquals(h.webhookReplays.length, 0);
  assertEquals(h.deleted, ["pr-bad"]);
});

Deno.test("replayPendingRuns: discards run when no matching service", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-orphan",
      source: "webhook",
      workflowIdOrName: "some-flow",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    { hasWebhook: false },
  );

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 0);
  assertEquals(h.deleted, ["pr-orphan"]);
});

Deno.test("replayPendingRuns: replays mixed webhook and cron runs", async () => {
  const h = createReplayHarness([
    {
      id: "pr-1",
      source: "webhook",
      workflowIdOrName: "deploy",
      payload: JSON.stringify({ body: null, headers: {} }),
      route: "/hooks/ci",
      createdAt: "2026-01-01T00:00:01Z",
    },
    {
      id: "pr-2",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:00:02Z",
    },
  ]);

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 2);
  assertEquals(h.webhookReplays.length, 1);
  assertEquals(h.cronReplays.length, 1);
});

Deno.test("replayPendingRuns: webhook with no payload uses empty object", async () => {
  const h = createReplayHarness([{
    id: "pr-empty",
    source: "webhook",
    workflowIdOrName: "deploy",
    route: "/hooks/ci",
    createdAt: "2026-01-01T00:00:00Z",
  }]);

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.webhookReplays.length, 1);
});

Deno.test("replayPendingRuns: discards webhook entry with unconfigured workflow", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-unconfigured-wf",
      source: "webhook",
      workflowIdOrName: "unknown-workflow",
      payload: JSON.stringify({ body: null, headers: {} }),
      route: "/hooks/deploy",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    {
      configuredWebhookWorkflows: new Set(["my-workflow"]),
      configuredWebhookRoutes: new Set(["/hooks/deploy"]),
    },
  );

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 0);
  assertEquals(h.webhookReplays.length, 0);
  assertEquals(h.deleted, ["pr-unconfigured-wf"]);
});

Deno.test("replayPendingRuns: discards webhook entry with unconfigured route", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-unconfigured-route",
      source: "webhook",
      workflowIdOrName: "deploy-flow",
      payload: JSON.stringify({ body: null, headers: {} }),
      route: "/unknown",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    {
      configuredWebhookWorkflows: new Set(["deploy-flow"]),
      configuredWebhookRoutes: new Set(["/hooks/github"]),
    },
  );

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 0);
  assertEquals(h.webhookReplays.length, 0);
  assertEquals(h.deleted, ["pr-unconfigured-route"]);
});

Deno.test("replayPendingRuns: discards cron entry with unconfigured workflow", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-unconfigured-cron",
      source: "cron",
      workflowIdOrName: "unknown",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    {
      configuredCronWorkflows: new Set(["my-scheduled"]),
    },
  );

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 0);
  assertEquals(h.cronReplays.length, 0);
  assertEquals(h.deleted, ["pr-unconfigured-cron"]);
});

Deno.test("replayPendingRuns: replays valid webhook entry when workflow is configured", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-valid-wh",
      source: "webhook",
      workflowIdOrName: "deploy-flow",
      payload: JSON.stringify({ body: { ref: "main" }, headers: {} }),
      route: "/hooks/deploy",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    {
      configuredWebhookWorkflows: new Set(["deploy-flow"]),
      configuredWebhookRoutes: new Set(["/hooks/deploy"]),
    },
  );

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.webhookReplays.length, 1);
  assertEquals(h.webhookReplays[0].workflowIdOrName, "deploy-flow");
  assertEquals(h.webhookReplays[0].pendingRunId, "pr-valid-wh");
});

Deno.test("replayPendingRuns: replays valid cron entry when workflow is configured", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-valid-cron",
      source: "cron",
      workflowIdOrName: "nightly-sync",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    {
      configuredCronWorkflows: new Set(["nightly-sync"]),
    },
  );

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.cronReplays.length, 1);
  assertEquals(h.cronReplays[0].workflowIdOrName, "nightly-sync");
  assertEquals(h.cronReplays[0].pendingRunId, "pr-valid-cron");
});

Deno.test("sweepStaleRecords: sweeps all three model types together", async () => {
  const h = createHarness(
    new Map([
      ["swamp/step-lease", [
        {
          modelName: "leases",
          dataName: "data-main",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "l1", state: "active" },
        },
      ]],
      ["swamp/pending-dispatch", [
        {
          modelName: "pending",
          dataName: "data-main",
          modelType: "swamp/pending-dispatch",
          attrs: { queueId: "q1", state: "waiting" },
        },
      ]],
      ["swamp/worker", [
        {
          modelName: "worker-w1",
          dataName: "state-main",
          modelType: "swamp/worker",
          attrs: { name: "w1", status: "idle" },
        },
      ]],
    ]),
  );

  const result = await sweepStaleRecords(h.deps);

  assertEquals(result, {
    leases: 1,
    pendingDispatches: 1,
    workers: 1,
    deferredOwners: [],
    failed: 0,
  });
  assertEquals(h.saves.length, 3);
});

const encoder2 = new TextEncoder();

function createInMemoryControlPlaneStore(
  entries: Record<string, unknown> = {},
): ControlPlaneStore & { deleted: string[]; data: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(entries)) {
    store.set(key, encoder2.encode(JSON.stringify(value)));
  }
  const deleted: string[] = [];
  return {
    deleted,
    data: store,
    put: (key: string, data: Uint8Array) => {
      store.set(key, data);
      return Promise.resolve();
    },
    putIfAbsent: (key: string, data: Uint8Array) => {
      if (store.has(key)) return Promise.resolve(false);
      store.set(key, data);
      return Promise.resolve(true);
    },
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    delete: (key: string) => {
      store.delete(key);
      deleted.push(key);
      return Promise.resolve();
    },
    list: (prefix: string) => {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix));
      return Promise.resolve(keys.sort());
    },
  };
}

Deno.test("replayPendingRuns: merges remote-only entries into replay", async () => {
  const remoteEntry: PendingRunEntry = {
    id: "remote-1",
    source: "webhook",
    workflowIdOrName: "remote-flow",
    payload: JSON.stringify({ body: null, headers: {} }),
    route: "/hooks/remote",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/remote-1": remoteEntry,
  });
  const h = createReplayHarness([], {
    configuredWebhookWorkflows: new Set(["remote-flow"]),
    configuredWebhookRoutes: new Set(["/hooks/remote"]),
  });
  h.deps.controlPlaneStore = controlPlaneStore;

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.webhookReplays.length, 1);
  assertEquals(h.webhookReplays[0].workflowIdOrName, "remote-flow");
});

Deno.test("replayPendingRuns: deduplicates local and remote entries by id", async () => {
  const sharedEntry: PendingRunEntry = {
    id: "dup-1",
    source: "cron",
    workflowIdOrName: "shared-flow",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/dup-1": sharedEntry,
  });
  const h = createReplayHarness([sharedEntry], {
    configuredCronWorkflows: new Set(["shared-flow"]),
  });
  h.deps.controlPlaneStore = controlPlaneStore;

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 1);
  assertEquals(h.cronReplays.length, 1);
});

Deno.test("replayPendingRuns: discards invalid remote entries", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/bad-1": { id: "bad-1" },
  });
  const h = createReplayHarness([]);
  h.deps.controlPlaneStore = controlPlaneStore;

  const count = await replayPendingRuns(h.deps);

  assertEquals(count, 0);
  assertEquals(controlPlaneStore.deleted, ["pending-runs/bad-1"]);
});

function makeHeartbeat(
  instanceId: string,
  opts?: { stale?: boolean },
): HeartbeatRecord {
  const now = Date.now();
  const heartbeatAt = opts?.stale
    ? new Date(now - 120_000).toISOString()
    : new Date(now).toISOString();
  return {
    instanceId,
    hostname: "test-host",
    pid: 1234,
    startedAt: new Date(now - 300_000).toISOString(),
    heartbeatAt,
  };
}

function makeActiveRunData(
  overrides: Partial<ActiveRunData> = {},
): ActiveRunData {
  return {
    id: crypto.randomUUID(),
    runKind: "workflow",
    modelType: null,
    methodName: null,
    workflowName: "test-wf",
    pid: Deno.pid,
    hostname: Deno.hostname(),
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    status: "running",
    ...overrides,
  };
}

function createReconcileHarness(
  heartbeats: Record<string, HeartbeatRecord>,
  runs: ActiveRunData[],
): {
  deps: ReconcileRemoteInterruptedRunsDeps;
  completed: Array<{ runId: string; status: string; reason?: string }>;
  controlPlaneStore: ControlPlaneStore & { deleted: string[] };
} {
  const storeEntries: Record<string, unknown> = {};
  for (const [key, hb] of Object.entries(heartbeats)) {
    storeEntries[`heartbeats/${key}`] = hb;
  }
  const controlPlaneStore = createInMemoryControlPlaneStore(storeEntries);

  const runMap = new Map<string, ActiveRun>();
  for (const data of runs) {
    runMap.set(data.id, ActiveRun.fromData(data));
  }

  const completed: Array<
    { runId: string; status: string; reason?: string }
  > = [];

  const runTracker = {
    findAllRunning: () => [...runMap.values()],
    complete: (runId: string, status: string, reason?: string) => {
      completed.push({ runId, status, reason });
    },
  } as unknown as ReconcileRemoteInterruptedRunsDeps["runTracker"];

  return {
    deps: {
      controlPlaneStore,
      instanceId: "self-instance",
      runTracker,
    },
    completed,
    controlPlaneStore,
  };
}

Deno.test("reconcileRemoteInterruptedRuns: returns 0 when no heartbeats", async () => {
  const h = createReconcileHarness({}, []);
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: skips fresh heartbeats", async () => {
  const h = createReconcileHarness(
    { "inst-a": makeHeartbeat("inst-a", { stale: false }) },
    [makeActiveRunData({ instanceId: "inst-a" })],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 0);
  assertEquals(h.completed.length, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: reaps runs from stale instances", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 1);
  assertEquals(h.completed.length, 1);
  assertEquals(h.completed[0].runId, "run-1");
  assertEquals(h.completed[0].status, "interrupted");
  assertEquals(h.completed[0].reason, "remote_instance_dead");
});

Deno.test("reconcileRemoteInterruptedRuns: a peer the rule counts gone is reaped though its heartbeat is fresh (swamp-club#4096)", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "demoted",
    status: "running",
  });
  const h = createReconcileHarness(
    {
      "demoted": makeHeartbeat("demoted", { stale: false }),
      "follower": makeHeartbeat("follower", { stale: false }),
    },
    [run1],
  );
  const judged: string[] = [];
  const reaped = await reconcileRemoteInterruptedRuns({
    ...h.deps,
    isPeerGone: (record) => {
      judged.push(record.instanceId);
      return Promise.resolve(record.instanceId === "demoted");
    },
  });
  assertEquals(reaped, 1);
  assertEquals(h.completed.map((c) => c.runId), ["run-1"]);
  assertEquals(judged.sort(), ["demoted", "follower"]);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/follower"),
    false,
  );
  assertEquals(
    h.controlPlaneStore.deleted.includes("claims/reconcile-instance/demoted"),
    true,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: skips self instance", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "self-instance",
    status: "running",
  });
  const h = createReconcileHarness(
    { "self-instance": makeHeartbeat("self-instance", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 0);
  assertEquals(h.completed.length, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: skips runs with no instanceId", async () => {
  const run1 = makeActiveRunData({ id: "run-1", status: "running" });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: skips non-running runs", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "completed",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: reaps multiple stale instances", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-a",
    status: "running",
  });
  const run2 = makeActiveRunData({
    id: "run-2",
    instanceId: "dead-b",
    status: "running",
  });
  const run3 = makeActiveRunData({
    id: "run-3",
    instanceId: "alive-c",
    status: "running",
  });
  const h = createReconcileHarness(
    {
      "dead-a": makeHeartbeat("dead-a", { stale: true }),
      "dead-b": makeHeartbeat("dead-b", { stale: true }),
      "alive-c": makeHeartbeat("alive-c", { stale: false }),
    },
    [run1, run2, run3],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 2);
  assertEquals(h.completed.length, 2);
  const reapedIds = h.completed.map((c) => c.runId).sort();
  assertEquals(reapedIds, ["run-1", "run-2"]);
});

Deno.test("reconcileRemoteInterruptedRuns: creates claim before reaping when putIfAbsent available", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 1);
  assertEquals(h.completed.length, 1);
  const claimData = await h.controlPlaneStore.get(
    "claims/reconcile-instance/dead-inst",
  );
  assertEquals(claimData !== null, true);
  const claim = JSON.parse(new TextDecoder().decode(claimData!));
  assertEquals(claim.claimedBy, "self-instance");
  assertEquals(typeof claim.claimedAt, "string");
});

Deno.test("reconcileRemoteInterruptedRuns: skips instance when claim fails", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  await h.controlPlaneStore.put(
    "claims/reconcile-instance/dead-inst",
    encoder2.encode(
      JSON.stringify({
        claimedBy: "other-instance",
        claimedAt: new Date().toISOString(),
      }),
    ),
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 0);
  assertEquals(h.completed.length, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: defers heartbeat deletion until after reaping", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 1);
  assertEquals(h.completed.length, 1);
  assertEquals(h.completed[0].runId, "run-1");
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
    true,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: does not delete heartbeat when claim fails", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  await h.controlPlaneStore.put(
    "claims/reconcile-instance/dead-inst",
    encoder2.encode(
      JSON.stringify({
        claimedBy: "other-instance",
        claimedAt: new Date().toISOString(),
      }),
    ),
  );
  await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
    false,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: works without putIfAbsent (graceful degradation)", async () => {
  const storeEntries: Record<string, unknown> = {
    "heartbeats/dead-inst": makeHeartbeat("dead-inst", { stale: true }),
  };
  const store = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(storeEntries)) {
    store.set(key, encoder2.encode(JSON.stringify(value)));
  }
  const deleted: string[] = [];
  const controlPlaneStore: ControlPlaneStore = {
    put: (key: string, data: Uint8Array) => {
      store.set(key, data);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    delete: (key: string) => {
      store.delete(key);
      deleted.push(key);
      return Promise.resolve();
    },
    list: (prefix: string) => {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix));
      return Promise.resolve(keys.sort());
    },
  };

  const completed: Array<{ runId: string; status: string; reason?: string }> =
    [];
  const runMap = new Map<string, ActiveRun>();
  const data = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  runMap.set(data.id, ActiveRun.fromData(data));

  const runTracker = {
    findAllRunning: () => [...runMap.values()],
    complete: (runId: string, status: string, reason?: string) => {
      completed.push({ runId, status, reason });
    },
  } as unknown as ReconcileRemoteInterruptedRunsDeps["runTracker"];

  const reaped = await reconcileRemoteInterruptedRuns({
    controlPlaneStore,
    instanceId: "self-instance",
    runTracker,
  });
  assertEquals(reaped, 1);
  assertEquals(completed.length, 1);
  assertEquals(completed[0].reason, "remote_instance_dead");
  assertEquals(deleted.includes("heartbeats/dead-inst"), true);
});

Deno.test("reconcileRemoteInterruptedRuns: putIfAbsent error propagates", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const storeEntries: Record<string, unknown> = {
    "heartbeats/dead-inst": makeHeartbeat("dead-inst", { stale: true }),
  };
  const baseStore = createInMemoryControlPlaneStore(storeEntries);
  const controlPlaneStore: ControlPlaneStore = {
    ...baseStore,
    putIfAbsent: () => Promise.reject(new Error("S3 network timeout")),
  };

  const completed: Array<{ runId: string; status: string; reason?: string }> =
    [];
  const runMap = new Map<string, ActiveRun>();
  runMap.set(run1.id, ActiveRun.fromData(run1));
  const runTracker = {
    findAllRunning: () => [...runMap.values()],
    complete: (runId: string, status: string, reason?: string) => {
      completed.push({ runId, status, reason });
    },
  } as unknown as ReconcileRemoteInterruptedRunsDeps["runTracker"];

  let caught = false;
  try {
    await reconcileRemoteInterruptedRuns({
      controlPlaneStore,
      instanceId: "self-instance",
      runTracker,
    });
  } catch (err) {
    caught = true;
    assertEquals((err as Error).message, "S3 network timeout");
  }
  assertEquals(caught, true);
  assertEquals(completed.length, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: interrupts YAML workflow runs from stale instances", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );

  const yamlSaved: Array<{ workflowId: string; runId: string }> = [];
  const yamlInterrupted: string[] = [];
  const scanWindows: Array<Date | undefined> = [];
  const mockWorkflowRunRepo = {
    findStepStarts: () => Promise.resolve([]),
    findGlobalByStatus: (_status: string | string[], since?: Date) => {
      scanWindows.push(since);
      return Promise.resolve([{
        run: {
          id: "yaml-run-1",
          instanceId: "dead-inst",
          status: "running",
          interruptOrphaned: (reason: string) => {
            yamlInterrupted.push(`${reason}`);
          },
          markContinuable: () => {
            yamlInterrupted.push("stamped");
          },
        },
        workflowId: "wf-1",
      }]);
    },
    save: (workflowId: string, run: { id: string }) => {
      yamlSaved.push({ workflowId, runId: run.id });
      return Promise.resolve();
    },
  };
  h.deps.workflowRunRepo =
    mockWorkflowRunRepo as unknown as ReconcileRemoteInterruptedRunsDeps[
      "workflowRunRepo"
    ];
  const announced: string[] = [];
  h.deps.onRunInterrupted = (runId) => announced.push(runId);

  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 2);
  assertEquals(yamlInterrupted, ["remote_instance_dead", "stamped"]);
  assertEquals(announced, ["yaml-run-1"]);
  assertEquals(yamlSaved.length, 1);
  assertEquals(yamlSaved[0].workflowId, "wf-1");
  assertEquals(scanWindows, [undefined]);
});

Deno.test("reconcileRemoteInterruptedRuns: skips YAML runs from non-stale instances", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );

  const yamlSaved: string[] = [];
  const mockWorkflowRunRepo = {
    findStepStarts: () => Promise.resolve([]),
    findGlobalByStatus: (_status: string | string[], _since?: Date) =>
      Promise.resolve([{
        run: {
          id: "yaml-run-alive",
          instanceId: "alive-inst",
          status: "running",
          interruptOrphaned: () => {
            throw new Error("should not interrupt alive instance's run");
          },
        },
        workflowId: "wf-1",
      }]),
    save: (_workflowId: string, run: { id: string }) => {
      yamlSaved.push(run.id);
      return Promise.resolve();
    },
  };
  h.deps.workflowRunRepo =
    mockWorkflowRunRepo as unknown as ReconcileRemoteInterruptedRunsDeps[
      "workflowRunRepo"
    ];

  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 1);
  assertEquals(yamlSaved.length, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: works without workflowRunRepo (existing behavior)", async () => {
  const run1 = makeActiveRunData({
    id: "run-1",
    instanceId: "dead-inst",
    status: "running",
  });
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [run1],
  );
  const reaped = await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(reaped, 1);
  assertEquals(h.completed.length, 1);
});

function yamlRunRepo(
  runs: Array<{ id: string; instanceId: string }>,
): {
  repo: ReconcileRemoteInterruptedRunsDeps["workflowRunRepo"];
  interrupted: string[];
  scans: () => number;
} {
  const interrupted: string[] = [];
  let scans = 0;
  const repo = {
    findStepStarts: () => Promise.resolve([]),
    findGlobalByStatus: () => {
      scans++;
      return Promise.resolve(runs.map((r) => ({
        run: {
          ...r,
          status: "running",
          interruptOrphaned: () => {
            interrupted.push(r.id);
          },
          markContinuable: () => {},
        },
        workflowId: "wf-1",
      })));
    },
    save: () => Promise.resolve(),
  } as unknown as ReconcileRemoteInterruptedRunsDeps["workflowRunRepo"];
  return { repo, interrupted, scans: () => scans };
}

const DEAD_PID = 999_999;
const deadPidLiveness = {
  hostname: "this-host",
  hostIdentity: processHostIdentity(),
  isDead: (pid: number) => pid === DEAD_PID,
};

Deno.test("reconcileRemoteInterruptedRuns: interrupts local runs of an instance a peer already reaped", async () => {
  const h = createReconcileHarness(
    { "peer": makeHeartbeat("peer", { stale: false }) },
    [makeActiveRunData({
      id: "run-1",
      instanceId: "old-self",
      hostname: "this-host",
      pid: DEAD_PID,
    })],
  );
  h.deps.ownerLiveness = deadPidLiveness;
  const yaml = yamlRunRepo([
    { id: "yaml-old", instanceId: "old-self" },
    { id: "yaml-peer", instanceId: "peer" },
  ]);
  h.deps.workflowRunRepo = yaml.repo;

  const reaped = await reconcileRemoteInterruptedRuns(h.deps);

  assertEquals(reaped, 2);
  assertEquals(h.completed, [{
    runId: "run-1",
    status: "interrupted",
    reason: "remote_instance_dead",
  }]);
  assertEquals(yaml.interrupted, ["yaml-old"]);
  assertEquals(h.controlPlaneStore.deleted, []);
  assertEquals(
    await h.controlPlaneStore.list("claims/"),
    [],
  );
});

Deno.test("reconcileRemoteInterruptedRuns: interrupts a gone instance's runs when the store holds no heartbeats", async () => {
  const h = createReconcileHarness({}, [
    makeActiveRunData({
      id: "run-1",
      instanceId: "old-self",
      hostname: "this-host",
      pid: DEAD_PID,
    }),
  ]);
  h.deps.ownerLiveness = deadPidLiveness;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(h.completed.map((c) => c.runId), ["run-1"]);
});

Deno.test("reconcileRemoteInterruptedRuns: leaves a heartbeat-less instance whose pid is alive on this host", async () => {
  const h = createReconcileHarness({}, [
    makeActiveRunData({
      instanceId: "sibling",
      hostname: "this-host",
      pid: DEAD_PID - 1,
    }),
  ]);
  h.deps.ownerLiveness = deadPidLiveness;
  h.deps.selfPid = 1;
  const yaml = yamlRunRepo([{ id: "yaml-sibling", instanceId: "sibling" }]);
  h.deps.workflowRunRepo = yaml.repo;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 0);
  assertEquals(h.completed.length, 0);
  assertEquals(yaml.scans(), 0);
});

Deno.test("reconcileRemoteInterruptedRuns: a heartbeat-less row owned on another host is reaped only past the stale ttl", async () => {
  const row = (ageMs: number) =>
    makeActiveRunData({
      id: "run-1",
      instanceId: "elsewhere",
      hostname: "other-host",
      heartbeatAt: new Date(Date.now() - ageMs).toISOString(),
    });

  const young = createReconcileHarness({}, [row(0)]);
  young.deps.ownerLiveness = deadPidLiveness;
  young.deps.staleTtlMs = 60_000;
  assertEquals(await reconcileRemoteInterruptedRuns(young.deps), 0);

  const old = createReconcileHarness({}, [row(120_000)]);
  old.deps.ownerLiveness = deadPidLiveness;
  old.deps.staleTtlMs = 60_000;
  assertEquals(await reconcileRemoteInterruptedRuns(old.deps), 1);
});

Deno.test("reconcileRemoteInterruptedRuns: a small stale ttl does not shorten the wait for a row owned on another host", async () => {
  const row = (ageMs: number) =>
    makeActiveRunData({
      instanceId: "elsewhere",
      hostname: "other-host",
      heartbeatAt: new Date(Date.now() - ageMs).toISOString(),
    });

  const live = createReconcileHarness({}, [row(45_000)]);
  live.deps.ownerLiveness = deadPidLiveness;
  live.deps.staleTtlMs = 2_000;
  assertEquals(await reconcileRemoteInterruptedRuns(live.deps), 0);

  const missed = createReconcileHarness({}, [row(120_000)]);
  missed.deps.ownerLiveness = deadPidLiveness;
  missed.deps.staleTtlMs = 2_000;
  assertEquals(await reconcileRemoteInterruptedRuns(missed.deps), 1);
});

Deno.test("reconcileRemoteInterruptedRuns: a previous instance's row carrying this process's pid is reaped only once it is stale", async () => {
  const row = (ageMs: number) =>
    makeActiveRunData({
      id: "run-1",
      instanceId: "old-self",
      hostname: "this-host",
      pid: 7,
      heartbeatAt: new Date(Date.now() - ageMs).toISOString(),
    });

  const fresh = createReconcileHarness({}, [row(0)]);
  fresh.deps.ownerLiveness = deadPidLiveness;
  fresh.deps.selfPid = 7;
  assertEquals(await reconcileRemoteInterruptedRuns(fresh.deps), 0);
  assertEquals(fresh.completed.length, 0);

  const stale = createReconcileHarness({}, [row(200_000)]);
  stale.deps.ownerLiveness = deadPidLiveness;
  stale.deps.selfPid = 7;
  assertEquals(await reconcileRemoteInterruptedRuns(stale.deps), 1);
  assertEquals(stale.completed.map((c) => c.runId), ["run-1"]);
});

function methodRow(id: string): ActiveRunData {
  return makeActiveRunData({
    id,
    runKind: "model_method",
    modelType: "command/shell",
    methodName: "execute",
    workflowName: null,
    instanceId: "old-self",
    hostname: "this-host",
    pid: DEAD_PID,
  });
}

function methodOutputs(
  running: string[],
  opts: { failSave?: boolean } = {},
): {
  repo: NonNullable<ReconcileRemoteInterruptedRunsDeps["outputRepo"]>;
  cancelled: Array<{ id: string; reason?: string }>;
} {
  const cancelled: Array<{ id: string; reason?: string }> = [];
  const repo = {
    findByIds: (_type: unknown, _method: string, ids: Set<string>) =>
      Promise.resolve(
        new Map(
          running.filter((id) => ids.has(id)).map((id) => [id, {
            status: "running",
            pid: DEAD_PID,
            markCancelled: (reason?: string) => {
              cancelled.push({ id, reason });
            },
          }]),
        ),
      ),
    save: () =>
      opts.failSave
        ? Promise.reject(new Error("save failed"))
        : Promise.resolve(),
  } as unknown as NonNullable<ReconcileRemoteInterruptedRunsDeps["outputRepo"]>;
  return { repo, cancelled };
}

Deno.test("reconcileRemoteInterruptedRuns: cancels a gone instance's method-run output before settling its row", async () => {
  const h = createReconcileHarness({}, [methodRow("step-1")]);
  h.deps.ownerLiveness = deadPidLiveness;
  const outputs = methodOutputs(["step-1"]);
  h.deps.outputRepo = outputs.repo;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(outputs.cancelled.map((c) => c.id), ["step-1"]);
  assertStringIncludes(outputs.cancelled[0].reason ?? "", "instance");
  assertEquals(h.completed, [{
    runId: "step-1",
    status: "interrupted",
    reason: "remote_instance_dead",
  }]);
});

Deno.test("reconcileRemoteInterruptedRuns: cancels the method-run outputs of a claimed stale instance too", async () => {
  const h = createReconcileHarness(
    { "old-self": makeHeartbeat("old-self", { stale: true }) },
    [methodRow("step-1")],
  );
  h.deps.ownerLiveness = deadPidLiveness;
  const outputs = methodOutputs(["step-1"]);
  h.deps.outputRepo = outputs.repo;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(outputs.cancelled.map((c) => c.id), ["step-1"]);
});

Deno.test("reconcileRemoteInterruptedRuns: a method-run row whose output could not be cancelled is left unsettled", async () => {
  const h = createReconcileHarness({}, [methodRow("step-1")]);
  h.deps.ownerLiveness = deadPidLiveness;
  h.deps.outputRepo = methodOutputs(["step-1"], { failSave: true }).repo;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  // No reason: a reason would settle the row and hide the running output.
  assertEquals(h.completed, [{
    runId: "step-1",
    status: "interrupted",
    reason: undefined,
  }]);
});

Deno.test("reconcileRemoteInterruptedRuns: without an output repository a method-run row is left unsettled", async () => {
  const h = createReconcileHarness({}, [methodRow("step-1")]);
  h.deps.ownerLiveness = deadPidLiveness;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(h.completed, [{
    runId: "step-1",
    status: "interrupted",
    reason: undefined,
  }]);
});

Deno.test("reconcileRemoteInterruptedRuns: a method-run row with no running output is settled", async () => {
  const h = createReconcileHarness({}, [methodRow("step-1")]);
  h.deps.ownerLiveness = deadPidLiveness;
  const outputs = methodOutputs([]);
  h.deps.outputRepo = outputs.repo;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(outputs.cancelled, []);
  assertEquals(h.completed[0].reason, "remote_instance_dead");
});

Deno.test("cleanupExpiredClaims: deletes expired claims", async () => {
  const expiredClaim = {
    claimedBy: "inst-a",
    claimedAt: new Date(Date.now() - CLAIM_TTL_MS - 1000).toISOString(),
  };
  const store = createInMemoryControlPlaneStore({
    "claims/reconcile-instance/dead-1": expiredClaim,
  });
  const cleaned = await cleanupExpiredClaims({ controlPlaneStore: store });
  assertEquals(cleaned, 1);
  assertEquals(
    store.deleted.includes("claims/reconcile-instance/dead-1"),
    true,
  );
});

Deno.test("cleanupExpiredClaims: keeps fresh claims", async () => {
  const freshClaim = {
    claimedBy: "inst-a",
    claimedAt: new Date().toISOString(),
  };
  const store = createInMemoryControlPlaneStore({
    "claims/reconcile-instance/dead-1": freshClaim,
  });
  const cleaned = await cleanupExpiredClaims({ controlPlaneStore: store });
  assertEquals(cleaned, 0);
  assertEquals(store.deleted.length, 0);
});

Deno.test("cleanupExpiredClaims: deletes corrupt claim records", async () => {
  const store = createInMemoryControlPlaneStore();
  store.data.set(
    "claims/reconcile-instance/bad-1",
    encoder2.encode("not-valid-json{{{"),
  );
  const cleaned = await cleanupExpiredClaims({ controlPlaneStore: store });
  assertEquals(cleaned, 1);
});

Deno.test("cleanupExpiredClaims: no-op with empty claims list", async () => {
  const store = createInMemoryControlPlaneStore({});
  const cleaned = await cleanupExpiredClaims({ controlPlaneStore: store });
  assertEquals(cleaned, 0);
});

function createHydrateDeps(
  opts: {
    pullResult?: number | void;
    pullError?: Error;
  } = {},
): { deps: HydrateLocalCacheDeps; invalidated: boolean[] } {
  const invalidated: boolean[] = [];
  const syncService = {
    pullChanged: () => {
      if (opts.pullError) return Promise.reject(opts.pullError);
      return Promise.resolve(opts.pullResult);
    },
  } as unknown as DatastoreSyncService;

  return {
    deps: {
      syncService,
      catalogInvalidate: () => invalidated.push(true),
    },
    invalidated,
  };
}

Deno.test("hydrateLocalCache: calls pullChanged and returns file count", async () => {
  const h = createHydrateDeps({ pullResult: 42 });
  const result = await hydrateLocalCache(h.deps);
  assertEquals(result.pulled, 42);
});

Deno.test("hydrateLocalCache: invalidates catalog after successful pull", async () => {
  const h = createHydrateDeps({ pullResult: 5 });
  await hydrateLocalCache(h.deps);
  assertEquals(h.invalidated.length, 1);
});

Deno.test("hydrateLocalCache: invalidates on void return (unknown count = be safe)", async () => {
  const h = createHydrateDeps({ pullResult: undefined });
  const result = await hydrateLocalCache(h.deps);
  assertEquals(result.pulled, 0);
  assertEquals(h.invalidated.length, 1);
});

Deno.test("hydrateLocalCache: does not invalidate catalog when zero files pulled", async () => {
  const h = createHydrateDeps({ pullResult: 0 });
  await hydrateLocalCache(h.deps);
  assertEquals(h.invalidated.length, 0);
});

function createRequiredHydrateDeps(
  outcomes: Array<number | Error>,
): {
  deps: HydrateLocalCacheDeps;
  pulls: DatastoreSyncOptions[];
  signals: AbortSignal[];
  backoffs: number[];
  invalidated: boolean[];
} {
  const pulls: DatastoreSyncOptions[] = [];
  const signals: AbortSignal[] = [];
  const backoffs: number[] = [];
  const invalidated: boolean[] = [];
  const syncService = {
    pullChanged: (options?: DatastoreSyncOptions) => {
      pulls.push(options ?? {});
      const outcome = outcomes[pulls.length - 1];
      return outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve(outcome);
    },
  } as unknown as DatastoreSyncService;
  return {
    deps: {
      syncService,
      catalogInvalidate: () => invalidated.push(true),
      required: {
        attemptSignal: () => {
          const signal = new AbortController().signal;
          signals.push(signal);
          return signal;
        },
        backoff: (failedAttempt) => {
          backoffs.push(failedAttempt);
          return Promise.resolve();
        },
      },
    },
    pulls,
    signals,
    backoffs,
    invalidated,
  };
}

Deno.test("hydrateLocalCache: required hydration retries a failed pull with a fresh signal", async () => {
  const h = createRequiredHydrateDeps([new Error("S3 timeout"), 7]);
  const result = await hydrateLocalCache(h.deps);

  assertEquals(result.pulled, 7);
  assertEquals(h.pulls.length, 2);
  assertEquals(h.backoffs, [1]);
  assertStrictEquals(h.pulls[0].signal, h.signals[0]);
  assertStrictEquals(h.pulls[1].signal, h.signals[1]);
  assertNotStrictEquals(h.signals[0], h.signals[1]);
  assertEquals(h.invalidated.length, 1);
});

Deno.test("hydrateLocalCache: required hydration invalidates when a retry pulls nothing more", async () => {
  const h = createRequiredHydrateDeps([new Error("S3 timeout"), 0]);
  const result = await hydrateLocalCache(h.deps);

  assertEquals(result.pulled, 0);
  assertEquals(h.invalidated.length, 1);
});

Deno.test("hydrateLocalCache: required hydration throws after the last attempt fails", async () => {
  const h = createRequiredHydrateDeps([
    new Error("first"),
    new Error("second"),
    new Error("S3 unreachable."),
  ]);

  const error = await assertRejects(
    () => hydrateLocalCache(h.deps),
    UserError,
  );

  assertStringIncludes(
    error.message,
    "after 3 attempt(s): S3 unreachable. swamp serve",
  );
  assertStringIncludes(error.message, "--hydration-timeout");
  assertEquals(h.pulls.length, 3);
  assertEquals(h.backoffs, [1, 2]);
  assertEquals(h.invalidated.length, 0);
});

Deno.test("hydrateLocalCache: required hydration honours a custom attempt count", async () => {
  const h = createRequiredHydrateDeps([new Error("only")]);
  h.deps.required!.attempts = 1;

  await assertRejects(() => hydrateLocalCache(h.deps), UserError);
  assertEquals(h.pulls.length, 1);
  assertEquals(h.backoffs, []);
});

Deno.test("hydrateLocalCache: required hydration falls back to the default for a non-finite attempt count", async () => {
  const h = createRequiredHydrateDeps([
    new Error("first"),
    new Error("second"),
    new Error("third"),
  ]);
  h.deps.required!.attempts = NaN;

  await assertRejects(() => hydrateLocalCache(h.deps), UserError);
  assertEquals(h.pulls.length, 3);
});

Deno.test("hydrateLocalCache: catches pull failure and returns zero", async () => {
  const h = createHydrateDeps({ pullError: new Error("S3 timeout") });
  const result = await hydrateLocalCache(h.deps);
  assertEquals(result.pulled, 0);
});

Deno.test("hydrateLocalCache: reports whether the pull succeeded, which the continuation sweep waits on", async () => {
  assertEquals(
    (await hydrateLocalCache(createHydrateDeps({ pullResult: 0 }).deps)).ok,
    true,
  );
  assertEquals(
    (await hydrateLocalCache(
      createHydrateDeps({ pullError: new Error("S3 timeout") }).deps,
    )).ok,
    false,
  );
});

Deno.test("hydrateLocalCache: does not invalidate catalog on failure", async () => {
  const h = createHydrateDeps({ pullError: new Error("network error") });
  await hydrateLocalCache(h.deps);
  assertEquals(h.invalidated.length, 0);
});

function createMockTokenSecretsProvider(opts: {
  keys?: string[];
  undecryptableKeys?: Set<string>;
  listError?: Error;
}) {
  const secrets = new Map<string, string>();
  for (const k of opts.keys ?? []) {
    secrets.set(k, `plaintext-${k}`);
  }
  return {
    getName: () => "_token-secrets",
    get: (key: string): Promise<string> => {
      if (opts.undecryptableKeys?.has(key)) {
        return Promise.reject(new Error("AES-GCM decryption failed"));
      }
      const val = secrets.get(key);
      if (!val) return Promise.reject(new Error(`Secret '${key}' not found`));
      return Promise.resolve(val);
    },
    put: (_key: string, _val: string): Promise<void> => Promise.resolve(),
    delete: (_key: string): Promise<void> => Promise.resolve(),
    list: (): Promise<string[]> => {
      if (opts.listError) return Promise.reject(opts.listError);
      return Promise.resolve([...secrets.keys()]);
    },
  };
}

Deno.test("checkTokenHealth: returns empty result when no secrets exist", async () => {
  const provider = createMockTokenSecretsProvider({ keys: [] });
  const result = await checkTokenHealth({
    tokenSecretsProvider: provider,
    hasRemoteControlPlane: true,
  });
  assertEquals(result.totalSecrets, 0);
  assertEquals(result.undecryptable.length, 0);
  assertEquals(result.localOnlyWarning, false);
});

Deno.test("checkTokenHealth: detects undecryptable secrets", async () => {
  const provider = createMockTokenSecretsProvider({
    keys: ["server-token-good", "server-token-bad", "server-token-also-bad"],
    undecryptableKeys: new Set(["server-token-bad", "server-token-also-bad"]),
  });
  const result = await checkTokenHealth({
    tokenSecretsProvider: provider,
    hasRemoteControlPlane: true,
  });
  assertEquals(result.totalSecrets, 3);
  assertEquals(result.undecryptable.length, 2);
  assertEquals(result.undecryptable.includes("server-token-bad"), true);
  assertEquals(result.undecryptable.includes("server-token-also-bad"), true);
});

Deno.test("checkTokenHealth: warns on local-only control plane with tokens", async () => {
  const provider = createMockTokenSecretsProvider({
    keys: ["server-token-worker"],
  });
  const result = await checkTokenHealth({
    tokenSecretsProvider: provider,
    hasRemoteControlPlane: false,
  });
  assertEquals(result.localOnlyWarning, true);
  assertEquals(result.totalSecrets, 1);
});

Deno.test("checkTokenHealth: no warning on local-only control plane without tokens", async () => {
  const provider = createMockTokenSecretsProvider({ keys: [] });
  const result = await checkTokenHealth({
    tokenSecretsProvider: provider,
    hasRemoteControlPlane: false,
  });
  assertEquals(result.localOnlyWarning, false);
});

Deno.test("checkTokenHealth: ignores non-token secrets", async () => {
  const provider = createMockTokenSecretsProvider({
    keys: ["oauth-access-token-foo", "oauth-client-secret"],
  });
  const result = await checkTokenHealth({
    tokenSecretsProvider: provider,
    hasRemoteControlPlane: true,
  });
  assertEquals(result.totalSecrets, 0);
});

Deno.test("checkTokenHealth: handles list failure gracefully", async () => {
  const provider = createMockTokenSecretsProvider({
    listError: new Error("GCS timeout"),
  });
  const result = await checkTokenHealth({
    tokenSecretsProvider: provider,
    hasRemoteControlPlane: true,
  });
  assertEquals(result.totalSecrets, 0);
});

function createMockConsistencyDeps(opts: {
  secretKeys?: string[];
  dataTokenNames?: string[];
  definitionNames?: string[];
  undecryptableKeys?: Set<string>;
  tokenVaultNames?: Record<string, string>;
  fingerprints?: Record<string, string>;
  probeVaultSecret?: (
    vaultName: string,
    secretKey: string,
  ) => Promise<boolean>;
}): TokenConsistencyDeps {
  const provider = createMockTokenSecretsProvider({
    keys: (opts.secretKeys ?? []).map((n) => `server-token-${n}`),
    undecryptableKeys: opts.undecryptableKeys
      ? new Set([...opts.undecryptableKeys].map((n) => `server-token-${n}`))
      : undefined,
  });

  const definitionSet = new Set(opts.definitionNames ?? []);
  const vaultNames = opts.tokenVaultNames ?? {};

  const dataItems = (opts.dataTokenNames ?? []).map((name) => ({
    data: Data.create({
      name: "token-main",
      contentType: "application/json",
      lifetime: "infinite" as const,
      garbageCollection: 5,
      tags: { modelName: name, type: "swamp/server-token" },
      ownerDefinition: {
        ownerType: "model-method" as const,
        ownerRef: `def-${name}`,
      },
    }),
    modelType: ModelType.create("swamp/server-token"),
    modelId: `def-${name}`,
  }));

  const tokenAttrs = Object.fromEntries(
    (opts.dataTokenNames ?? []).map((name) => [
      name,
      {
        state: "active",
        vaultName: vaultNames[name] ?? "_token-secrets",
        secretKey: `server-token-${name}`,
        ...(opts.fingerprints?.[name] === undefined
          ? {}
          : { secretFingerprint: opts.fingerprints[name] }),
      },
    ]),
  );

  return {
    repoContext: {
      definitionRepo: {
        findByName: (_type: ModelType, name: string) =>
          Promise.resolve(
            definitionSet.has(name)
              ? { name, id: `id-${name}`, type: "swamp/server-token" }
              : null,
          ),
      },
      unifiedDataRepo: {
        findAllForType: () => Promise.resolve(dataItems),
        getContent: (_mt: ModelType, _id: string, name: string) => {
          const modelName =
            dataItems.find((d) => d.modelId === _id && d.data.name === name)
              ?.data.tags["modelName"] ?? "";
          const attrs = tokenAttrs[modelName] ?? { state: "active" };
          return Promise.resolve(encoder.encode(JSON.stringify(attrs)));
        },
      },
    } as unknown as RepositoryContext,
    tokenSecretsProvider: provider,
    probeVaultSecret: opts.probeVaultSecret,
  };
}

Deno.test("sweepTokenConsistency: detects orphaned secret", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["orphan-token"],
    dataTokenNames: [],
    definitionNames: [],
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "orphaned-secret");
  assertEquals(result.inconsistencies[0].tokenName, "orphan-token");
});

Deno.test("sweepTokenConsistency: detects orphaned data", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: [],
    dataTokenNames: ["data-only-token"],
    definitionNames: [],
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "orphaned-data");
  assertEquals(result.inconsistencies[0].tokenName, "data-only-token");
});

Deno.test("sweepTokenConsistency: detects missing secret", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: [],
    dataTokenNames: ["def-token"],
    definitionNames: ["def-token"],
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "missing-secret");
  assertEquals(result.inconsistencies[0].tokenName, "def-token");
});

Deno.test("sweepTokenConsistency: detects undecryptable secret", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["bad-token"],
    dataTokenNames: ["bad-token"],
    definitionNames: ["bad-token"],
    undecryptableKeys: new Set(["bad-token"]),
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "undecryptable-secret");
});

Deno.test("sweepTokenConsistency: detects a record and secret from different mints", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["moved"],
    dataTokenNames: ["moved"],
    definitionNames: ["moved"],
    fingerprints: {
      moved: await serverTokenSecretFingerprint("an-older-mint"),
    },
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(
    result.inconsistencies.map((i) => [i.mode, i.tokenName]),
    [["mispaired-secret", "moved"]],
  );
});

Deno.test("sweepTokenConsistency: a mispaired record the datastore holds paired is refreshed, not reported", async () => {
  const refreshed: string[] = [];
  const deps = {
    ...createMockConsistencyDeps({
      secretKeys: ["moved"],
      dataTokenNames: ["moved"],
      definitionNames: ["moved"],
      fingerprints: {
        moved: await serverTokenSecretFingerprint("an-older-mint"),
      },
    }),
    refreshRecord: (name: string) => {
      refreshed.push(name);
      return Promise.resolve(true);
    },
  };
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies, []);
  assertEquals(refreshed, ["moved"]);
});

Deno.test("sweepTokenConsistency: a token rotated into another vault is not compared with its old copy", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["moved-vault"],
    dataTokenNames: ["moved-vault"],
    definitionNames: ["moved-vault"],
    tokenVaultNames: { "moved-vault": "my-vault" },
    fingerprints: {
      "moved-vault": await serverTokenSecretFingerprint("the-new-secret"),
    },
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies, []);
});

Deno.test("sweepTokenConsistency: a record paired with its secret is consistent", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["paired"],
    dataTokenNames: ["paired"],
    definitionNames: ["paired"],
    fingerprints: {
      paired: await serverTokenSecretFingerprint(
        "plaintext-server-token-paired",
      ),
    },
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies, []);
});

Deno.test("sweepTokenConsistency: reports no issues for consistent tokens", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["good-token"],
    dataTokenNames: ["good-token"],
    definitionNames: ["good-token"],
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 0);
});

Deno.test("sweepTokenConsistency: orders by severity", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: ["orphan", "undecryptable"],
    dataTokenNames: ["missing-secret-token"],
    definitionNames: ["missing-secret-token", "undecryptable"],
    undecryptableKeys: new Set(["undecryptable"]),
  });
  const result = await sweepTokenConsistency(deps);
  const modes = result.inconsistencies.map((i) => i.mode);
  assertEquals(modes[0], "undecryptable-secret");
  assertEquals(modes[1], "missing-secret");
  assertEquals(modes[2], "orphaned-secret");
});

Deno.test("sweepTokenConsistency: vault-backed token passes when probe finds secret", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: [],
    dataTokenNames: ["vault-token"],
    definitionNames: ["vault-token"],
    tokenVaultNames: { "vault-token": "my-vault" },
    probeVaultSecret: (_vaultName, _secretKey) => Promise.resolve(true),
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 0);
});

Deno.test("sweepTokenConsistency: vault-backed token fails when probe returns false", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: [],
    dataTokenNames: ["vault-token"],
    definitionNames: ["vault-token"],
    tokenVaultNames: { "vault-token": "my-vault" },
    probeVaultSecret: (_vaultName, _secretKey) => Promise.resolve(false),
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "missing-secret");
});

Deno.test("sweepTokenConsistency: vault-backed token fails when probe throws", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: [],
    dataTokenNames: ["vault-token"],
    definitionNames: ["vault-token"],
    tokenVaultNames: { "vault-token": "my-vault" },
    probeVaultSecret: () => Promise.reject(new Error("vault unreachable")),
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "missing-secret");
});

Deno.test("sweepTokenConsistency: missing-secret reported when no probe provided", async () => {
  const deps = createMockConsistencyDeps({
    secretKeys: [],
    dataTokenNames: ["vault-token"],
    definitionNames: ["vault-token"],
    tokenVaultNames: { "vault-token": "my-vault" },
  });
  const result = await sweepTokenConsistency(deps);
  assertEquals(result.inconsistencies.length, 1);
  assertEquals(result.inconsistencies[0].mode, "missing-secret");
});

Deno.test("hydrateLocalCache: separate root sync service prevents namespace mismatch", async () => {
  let mainBoundNamespace: string | undefined | null = null;

  const mainSyncService = {
    pullChanged: (
      options?: { namespace?: string },
    ): Promise<number | void> => {
      const ns = options?.namespace;
      if (mainBoundNamespace === null) {
        mainBoundNamespace = ns;
      } else if (mainBoundNamespace !== ns) {
        throw new Error(
          `Namespace mismatch: bound to ${
            JSON.stringify(mainBoundNamespace)
          } but called with ${JSON.stringify(ns)}`,
        );
      }
      return Promise.resolve(0);
    },
    controlPlaneStore: () => ({
      get: () => {
        if (mainBoundNamespace === null) mainBoundNamespace = undefined;
        return Promise.resolve(null);
      },
      list: () => {
        if (mainBoundNamespace === null) mainBoundNamespace = undefined;
        return Promise.resolve([]);
      },
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      putIfAbsent: () => Promise.resolve(true),
    }),
  } as unknown as DatastoreSyncService;

  const rootSyncService = {
    pullChanged: (): Promise<number | void> => Promise.resolve(0),
    controlPlaneStore: () => ({
      get: () => Promise.resolve(null),
      list: () => Promise.resolve([]),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      putIfAbsent: () => Promise.resolve(true),
    }),
  } as unknown as DatastoreSyncService;

  const rootStore = rootSyncService.controlPlaneStore!();
  await rootStore.list("token-secrets/");
  await rootStore.list("pending-runs/");

  assertEquals(mainBoundNamespace, null, "main service should be unbound");

  const result = await hydrateLocalCache({
    syncService: mainSyncService,
    catalogInvalidate: () => {},
    namespace: "my-namespace",
  });

  assertEquals(result.pulled, 0);
  assertEquals(mainBoundNamespace, "my-namespace");
});

async function withHookAndReports(
  fn: (
    markDirty: (path?: string) => Promise<void>,
  ) => Promise<void>,
): Promise<{ marks: (string | undefined)[]; reports: UnscopedChange[] }> {
  const marks: (string | undefined)[] = [];
  const reports: UnscopedChange[] = [];
  const dispose = useUnscopedChangeReporterForTesting((report) => {
    reports.push(report);
  });
  try {
    await fn((path) => {
      marks.push(path);
      return Promise.resolve();
    });
  } finally {
    dispose();
  }
  return { marks, reports };
}

Deno.test("sweepStaleRecords: the saves stage into a root unit over the repository context's hook", async () => {
  const h = createHarness(
    new Map([
      ["swamp/step-lease", [
        {
          modelName: "leases",
          dataName: "data-main",
          modelType: "swamp/step-lease",
          attrs: { leaseId: "lease-1", state: "active" },
        },
      ]],
    ]),
  );
  const { marks, reports } = await withHookAndReports(async (markDirty) => {
    const repoContext = h.deps.repoContext as unknown as {
      markDirty: typeof markDirty;
      unifiedDataRepo: { save: (...args: unknown[]) => Promise<unknown> };
    };
    repoContext.markDirty = markDirty;
    const save = repoContext.unifiedDataRepo.save;
    // As the data repository signals before it writes.
    repoContext.unifiedDataRepo.save = async (...args: unknown[]) => {
      await signalChange(markDirty, { kind: "write", path: "lease-1" });
      return await save(...args);
    };
    const result = await sweepStaleRecords(h.deps);
    assertEquals(result.leases, 1);
  });
  assertEquals(reports, []);
  assertEquals(marks, ["lease-1"]);
});

Deno.test("reconcileRemoteInterruptedRuns: the YAML run saves stage into a root unit over the given hook", async () => {
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  const { marks, reports } = await withHookAndReports(async (markDirty) => {
    h.deps.markDirty = markDirty;
    h.deps.workflowRunRepo = {
      findStepStarts: () => Promise.resolve([]),
      findGlobalByStatus: () =>
        Promise.resolve([{
          run: {
            id: "yaml-run-1",
            instanceId: "dead-inst",
            status: "running",
            interruptOrphaned: () => {},
            markContinuable: () => {},
          },
          workflowId: "wf-1",
        }]),
      // As the run repository signals before it writes.
      save: () =>
        signalChange(markDirty, { kind: "write", path: "yaml-run-1" }),
    } as unknown as ReconcileRemoteInterruptedRunsDeps["workflowRunRepo"];
    assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  });
  assertEquals(reports, []);
  assertEquals(marks, ["yaml-run-1"]);
});

function refreshableRunRepo(
  cached: Array<{ id: string; instanceId: string }>,
  remote: Array<{ id: string; instanceId: string; workflowId: string }>,
) {
  const events: string[] = [];
  const refreshedIds = new Set<string>();
  const fakeRun = (r: { id: string; instanceId: string }) => {
    const run = {
      id: r.id,
      instanceId: r.instanceId,
      status: "running",
      interruptOrphaned: (reason: string) => {
        run.status = "interrupted";
        events.push(`interrupt ${r.id} ${reason}`);
      },
      markContinuable: () => {},
    };
    return run;
  };
  const repo = {
    findStepStarts: () => Promise.resolve([]),
    findGlobalByStatus: () =>
      Promise.resolve(
        cached.map((r) => ({ run: fakeRun(r), workflowId: "wf-cached" })),
      ),
    findById: (_workflowId: string, runId: string) => {
      const r = remote.find((x) => x.id === runId);
      return Promise.resolve(r && refreshedIds.has(runId) ? fakeRun(r) : null);
    },
    save: (workflowId: string, run: { id: string }) => {
      events.push(`save ${workflowId} ${run.id}`);
      return Promise.resolve();
    },
  };
  return {
    events,
    repo: repo as unknown as ReconcileRemoteInterruptedRunsDeps[
      "workflowRunRepo"
    ],
    refresh: (workflowId: string, runId: string) => {
      events.push(`refresh ${workflowId} ${runId}`);
      refreshedIds.add(runId);
      return Promise.resolve();
    },
  };
}

function activeRunRecord(
  instanceId: string,
  overrides: Record<string, unknown> = {},
): Uint8Array {
  return encoder2.encode(JSON.stringify({
    instanceId,
    resourceName: "slow",
    runKind: "workflow-run",
    startedAt: new Date().toISOString(),
    ...overrides,
  }));
}

Deno.test("reconcileRemoteInterruptedRuns: refreshes a claimed instance's workflow runs this cache lacks, interrupts them and pushes once (swamp-club#3958)", async () => {
  const runId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/dead-inst/${runId}`,
    activeRunRecord("dead-inst", { resourceId: workflowId }),
  );
  const runs = refreshableRunRepo([], [{
    id: runId,
    instanceId: "dead-inst",
    workflowId,
  }]);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = runs.refresh;
  h.deps.pushReaped = () => {
    runs.events.push("push");
    return Promise.resolve();
  };

  const reaped = await reconcileRemoteInterruptedRuns(h.deps);

  assertEquals(reaped, 1);
  assertEquals(runs.events, [
    `refresh ${workflowId} ${runId}`,
    `interrupt ${runId} remote_instance_dead`,
    `save ${workflowId} ${runId}`,
    "push",
  ]);
  assertEquals(
    h.controlPlaneStore.deleted.includes(
      `active-runs/dead-inst/${runId}`,
    ),
    true,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: a claimed instance that left a stopped heartbeat is reconciled at once", async () => {
  const runId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const now = new Date().toISOString();
  const h = createReconcileHarness(
    {
      "stopped-inst": {
        ...makeHeartbeat("stopped-inst", { stale: false }),
        stoppedAt: now,
      },
    },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/stopped-inst/${runId}`,
    activeRunRecord("stopped-inst", { resourceId: workflowId }),
  );
  const runs = refreshableRunRepo([], [{
    id: runId,
    instanceId: "stopped-inst",
    workflowId,
  }]);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = runs.refresh;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/stopped-inst"),
    true,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: a run both cached and refreshed is interrupted once", async () => {
  const runId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/dead-inst/${runId}`,
    activeRunRecord("dead-inst", { resourceId: workflowId }),
  );
  const runs = refreshableRunRepo(
    [{ id: runId, instanceId: "dead-inst" }],
    [{ id: runId, instanceId: "dead-inst", workflowId }],
  );
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = runs.refresh;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(
    runs.events.filter((e) => e.startsWith("interrupt")).length,
    1,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: skips active-run records of method runs and records with no usable ids", async () => {
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  const store = h.controlPlaneStore;
  await store.put(
    `active-runs/dead-inst/${crypto.randomUUID()}`,
    activeRunRecord("dead-inst", {
      runKind: "method-run",
      resourceId: crypto.randomUUID(),
    }),
  );
  await store.put(
    `active-runs/dead-inst/${crypto.randomUUID()}`,
    activeRunRecord("dead-inst"),
  );
  await store.put(
    `active-runs/dead-inst/${crypto.randomUUID()}`,
    activeRunRecord("dead-inst", { resourceId: "../../escape" }),
  );
  await store.put(
    "active-runs/dead-inst/not-a-uuid",
    activeRunRecord("dead-inst", { resourceId: crypto.randomUUID() }),
  );
  await store.put("active-runs/dead-inst/garbage", encoder2.encode("{"));
  const runs = refreshableRunRepo([], []);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = runs.refresh;

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 0);
  assertEquals(runs.events, []);
});

Deno.test("reconcileRemoteInterruptedRuns: a failed refresh leaves the instance for a later pass, which retries it", async () => {
  const failing = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const cached = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  const recordKey = `active-runs/dead-inst/${failing}`;
  await h.controlPlaneStore.put(
    recordKey,
    activeRunRecord("dead-inst", { resourceId: workflowId }),
  );
  const runs = refreshableRunRepo([{ id: cached, instanceId: "dead-inst" }], [{
    id: failing,
    instanceId: "dead-inst",
    workflowId,
  }]);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = () => Promise.reject(new Error("S3 unreachable"));

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(runs.events, [
    `interrupt ${cached} remote_instance_dead`,
    `save wf-cached ${cached}`,
  ]);
  assertEquals(h.controlPlaneStore.deleted.includes(recordKey), false);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
    false,
  );
  assertEquals(
    await h.controlPlaneStore.get("claims/reconcile-instance/dead-inst"),
    null,
  );

  h.deps.refreshRunRecord = runs.refresh;
  await reconcileRemoteInterruptedRuns(h.deps);
  assertEquals(
    runs.events.includes(`interrupt ${failing} remote_instance_dead`),
    true,
  );
  assertEquals(h.controlPlaneStore.deleted.includes(recordKey), true);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
    true,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: pushes nothing when no workflow run was interrupted", async () => {
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [makeActiveRunData({ id: "row-1", instanceId: "dead-inst" })],
  );
  const runs = refreshableRunRepo([], []);
  h.deps.workflowRunRepo = runs.repo;
  let pushes = 0;
  h.deps.pushReaped = () => {
    pushes++;
    return Promise.resolve();
  };

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(pushes, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: a failed push of the reaped runs is logged, not thrown", async () => {
  const cached = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  const runs = refreshableRunRepo(
    [{ id: cached, instanceId: "dead-inst" }],
    [],
  );
  h.deps.workflowRunRepo = runs.repo;
  h.deps.pushReaped = () => Promise.reject(new Error("S3 unreachable"));

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
    true,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: a claimed run the cache already holds is read, never refreshed over", async () => {
  // A restarted checkout claims its own previous instance: the cache holds
  // the interrupt that instance could not push.
  const runId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const h = createReconcileHarness(
    { "prev-inst": makeHeartbeat("prev-inst", { stale: true }) },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/prev-inst/${runId}`,
    activeRunRecord("prev-inst", { resourceId: workflowId }),
  );
  const refreshes: string[] = [];
  const cachedRun = {
    id: runId,
    instanceId: "prev-inst",
    status: "interrupted",
    interruptOrphaned: () => {
      throw new Error("an interrupted run is not interrupted again");
    },
  };
  h.deps.workflowRunRepo = {
    findStepStarts: () => Promise.resolve([]),
    findGlobalByStatus: () => Promise.resolve([]),
    findById: () => Promise.resolve(cachedRun),
    save: () => {
      throw new Error("nothing is saved");
    },
  } as unknown as ReconcileRemoteInterruptedRunsDeps["workflowRunRepo"];
  h.deps.refreshRunRecord = (_wid, rid) => {
    refreshes.push(rid);
    return Promise.resolve();
  };

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 0);
  assertEquals(refreshes, []);
});

Deno.test("reconcileRemoteInterruptedRuns: a scheduled run's record, naming its workflow only by name, is resolved and refreshed", async () => {
  const runId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/dead-inst/${runId}`,
    activeRunRecord("dead-inst", { resourceName: "nightly" }),
  );
  const runs = refreshableRunRepo([], [{
    id: runId,
    instanceId: "dead-inst",
    workflowId,
  }]);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = runs.refresh;
  h.deps.resolveWorkflowId = (name) =>
    Promise.resolve(name === "nightly" ? workflowId : undefined);

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(runs.events[0], `refresh ${workflowId} ${runId}`);
});

Deno.test("reconcileRemoteInterruptedRuns: a workflow name that does not resolve skips that record only", async () => {
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/dead-inst/${crypto.randomUUID()}`,
    activeRunRecord("dead-inst", { resourceName: "gone" }),
  );
  const runs = refreshableRunRepo([], []);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = runs.refresh;
  h.deps.resolveWorkflowId = () => Promise.reject(new Error("unreadable"));

  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 0);
  assertEquals(runs.events, []);
});

Deno.test("reconcileRemoteInterruptedRuns: an instance whose run keeps failing to refresh is cleaned up after the last allowed pass", async () => {
  const failing = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  const recordKey = `active-runs/dead-inst/${failing}`;
  await h.controlPlaneStore.put(
    recordKey,
    activeRunRecord("dead-inst", { resourceId: crypto.randomUUID() }),
  );
  h.deps.workflowRunRepo = refreshableRunRepo([], []).repo;
  h.deps.refreshRunRecord = () => Promise.reject(new Error("403 Forbidden"));

  for (let pass = 1; pass < MAX_RECONCILE_ATTEMPTS; pass++) {
    await reconcileRemoteInterruptedRuns(h.deps);
    assertEquals(h.controlPlaneStore.deleted.includes(recordKey), false);
    assertEquals(
      h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
      false,
    );
  }
  await reconcileRemoteInterruptedRuns(h.deps);

  assertEquals(h.controlPlaneStore.deleted.includes(recordKey), true);
  assertEquals(
    h.controlPlaneStore.deleted.includes("heartbeats/dead-inst"),
    true,
  );
  assertEquals(
    await h.controlPlaneStore.get("claims/reconcile-attempts/dead-inst"),
    null,
  );
});

Deno.test("reconcileRemoteInterruptedRuns: a pass that lands after failed ones clears their count", async () => {
  const runId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const h = createReconcileHarness(
    { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
    [],
  );
  await h.controlPlaneStore.put(
    `active-runs/dead-inst/${runId}`,
    activeRunRecord("dead-inst", { resourceId: workflowId }),
  );
  const runs = refreshableRunRepo([], [{
    id: runId,
    instanceId: "dead-inst",
    workflowId,
  }]);
  h.deps.workflowRunRepo = runs.repo;
  h.deps.refreshRunRecord = () => Promise.reject(new Error("timed out"));
  await reconcileRemoteInterruptedRuns(h.deps);
  const counted = await h.controlPlaneStore.get(
    "claims/reconcile-attempts/dead-inst",
  );
  assertEquals(
    JSON.parse(new TextDecoder().decode(counted!)).attempts,
    1,
  );

  h.deps.refreshRunRecord = runs.refresh;
  assertEquals(await reconcileRemoteInterruptedRuns(h.deps), 1);
  assertEquals(
    await h.controlPlaneStore.get("claims/reconcile-attempts/dead-inst"),
    null,
  );
});

Deno.test("cleanupExpiredClaims: removes a count of failed reconcile passes no pass has renewed, and keeps a recent one", async () => {
  const store = createInMemoryControlPlaneStore({
    "claims/reconcile-attempts/old": {
      attempts: 2,
      updatedAt: new Date(Date.now() - RECONCILE_ATTEMPTS_TTL_MS - 1000)
        .toISOString(),
    },
    "claims/reconcile-attempts/recent": {
      attempts: 2,
      updatedAt: new Date().toISOString(),
    },
    "claims/reconcile-attempts/garbage": "not a record",
  });

  assertEquals(await cleanupExpiredClaims({ controlPlaneStore: store }), 2);
  assertEquals(await store.list("claims/reconcile-attempts/"), [
    "claims/reconcile-attempts/recent",
  ]);
});

Deno.test("teamModeRunLiveness: a peer the leader record names above this node's fence is never gone, whatever it runs (swamp-club#4096)", async () => {
  const store = createInMemoryControlPlaneStore({
    "leader/current": {
      instanceId: "new-leader",
      fence: 9,
      since: new Date().toISOString(),
    },
    "active-runs/new-leader/r1": { instanceId: "new-leader" },
    "active-runs/demoted/r2": { instanceId: "demoted" },
  });
  const stale = teamModeRunLiveness("me", store, undefined, () => 7);
  assertEquals(
    await stale.isPeerGone(makeHeartbeat("new-leader", { stale: false })),
    false,
  );
  assertEquals(
    await stale.isPeerGone(makeHeartbeat("demoted", { stale: false })),
    true,
  );
  const leading = teamModeRunLiveness("me", store, undefined, () => 10);
  assertEquals(
    await leading.isPeerGone(makeHeartbeat("new-leader", { stale: false })),
    true,
  );
});

Deno.test("webhookReplayTargets: follows routes a reload added after boot", async () => {
  const service = new WebhookService({
    repoDir: "/tmp/fake",
    syncGate: undefined,
    repoContext: {} as never,
    datastoreConfig: {} as never,
    endpoints: [],
  });
  assertEquals(webhookReplayTargets(service), {
    workflows: new Set(),
    routes: new Set(),
  });

  service.updateEndpoints([
    await parseWebhookFlag("/hooks/added:deploy:secret"),
  ]);

  assertEquals(webhookReplayTargets(service), {
    workflows: new Set(["deploy"]),
    routes: new Set(["/hooks/added"]),
  });
  await service.stop();
});

const LIVE_PEER: PendingRunOwner = { instanceId: "peer-live", pid: 101 };
const GONE_PEER: PendingRunOwner = { instanceId: "peer-gone", pid: 102 };
async function captureWarnings<T>(
  work: () => Promise<T>,
): Promise<{ result: T; warnings: string[] }> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [{
      category: ["serve"],
      lowestLevel: "warning",
      sinks: ["capture"],
    }],
    reset: true,
  });
  try {
    const result = await work();
    return {
      result,
      warnings: records.map(({ properties }) => JSON.stringify(properties)),
    };
  } finally {
    await reset();
  }
}

const SELF: PendingRunOwner = { instanceId: "self", pid: 103 };
const peerAlive = (owner: PendingRunOwner) =>
  Promise.resolve(owner.instanceId === LIVE_PEER.instanceId);

function cronEntry(id: string, owner?: PendingRunOwner): PendingRunEntry {
  return {
    id,
    source: "cron",
    workflowIdOrName: "nightly-sync",
    createdAt: "2026-01-01T00:00:00Z",
    ...(owner ? { owner } : {}),
  };
}

Deno.test("replayPendingRuns: leaves a live peer's run to it and names it deferred", async () => {
  const h = createReplayHarness([
    cronEntry("live", LIVE_PEER),
    cronEntry("gone", GONE_PEER),
    cronEntry("ownerless"),
  ]);
  const deferred = new Set<string>();

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    deferred,
  });

  assertEquals(count, 2);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["gone", "ownerless"]);
  assertEquals([...deferred], ["live"]);
  assertEquals(h.deleted, []);
});

Deno.test("replayPendingRuns: a sweep pass replays only runs a gone peer owned, and skips the control plane unless asked", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/remote-gone": cronEntry("remote-gone", GONE_PEER),
  });
  const h = createReplayHarness([
    cronEntry("gone", GONE_PEER),
    cronEntry("live", LIVE_PEER),
    cronEntry("ownerless"),
  ]);
  h.deps.controlPlaneStore = controlPlaneStore;

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    sweep: true,
    readRemote: false,
  });

  assertEquals(count, 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["gone"]);

  const remote = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    sweep: true,
  });
  assertEquals(remote, 2);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId).at(-1), "remote-gone");
});

Deno.test("replayPendingRuns: a run a peer queued after boot is replayed by a later pass once the peer has gone", async () => {
  const pending: PendingRunEntry[] = [];
  const h = createReplayHarness(pending, {
    configuredCronWorkflows: new Set(["nightly-sync"]),
  });
  let peerLives = true;
  const ownerAlive = () => Promise.resolve(peerLives);

  assertEquals(await replayPendingRuns({ ...h.deps, ownerAlive }), 0);
  pending.push(cronEntry("late", GONE_PEER));
  assertEquals(
    await replayPendingRuns({ ...h.deps, ownerAlive, sweep: true }),
    0,
  );
  peerLives = false;
  assertEquals(
    await replayPendingRuns({ ...h.deps, ownerAlive, sweep: true }),
    1,
  );
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["late"]);
});

Deno.test("replayPendingRuns: a replayed run is claimed for this process, locally and remotely", async () => {
  const entry = cronEntry("claim-1", GONE_PEER);
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/claim-1": entry,
  });
  const h = createReplayHarness([entry]);
  h.deps.controlPlaneStore = controlPlaneStore;

  await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(h.claimed, [{ id: "claim-1", owner: SELF }]);
  const stored = JSON.parse(
    new TextDecoder().decode(
      controlPlaneStore.data.get("pending-runs/claim-1"),
    ),
  );
  assertEquals(stored.owner, SELF);
});

Deno.test("replayPendingRuns: a remote entry's owner is read, and one that does not parse is ignored", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/remote-live": cronEntry("remote-live", LIVE_PEER),
    "pending-runs/remote-bad": {
      ...cronEntry("remote-bad"),
      owner: { instanceId: "peer-live", pid: "not a pid" },
    },
  });
  const h = createReplayHarness([], {
    configuredCronWorkflows: new Set(["nightly-sync"]),
  });
  h.deps.controlPlaneStore = controlPlaneStore;
  const deferred = new Set<string>();

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    deferred,
  });

  assertEquals(count, 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["remote-bad"]);
  assertEquals([...deferred], ["remote-live"]);
});

Deno.test("replayPendingRuns: a run this process already owns is neither replayed nor deferred", async () => {
  const h = createReplayHarness([cronEntry("mine", SELF)]);
  const deferred = new Set<string>();

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: () => Promise.resolve(true),
    deferred,
    claimAs: SELF,
  });

  assertEquals(count, 0);
  assertEquals(h.cronReplays, []);
  assertEquals([...deferred], []);
});

Deno.test("replayPendingRuns: a claim that fails to write skips its run, not the rest", async () => {
  const h = createReplayHarness([
    cronEntry("bad-claim", GONE_PEER),
    cronEntry("good", GONE_PEER),
  ]);
  const runTracker = h.deps.runTracker as unknown as {
    claimPendingRun: (id: string, owner: PendingRunOwner) => boolean;
  };
  runTracker.claimPendingRun = (id) => {
    if (id === "bad-claim") throw new Error("database is locked");
    return true;
  };

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(count, 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["good"]);
  assertEquals(
    h.deleted,
    [],
    "a run whose claim failed stays for the next pass",
  );
});

Deno.test("replayPendingRuns: a run another process claimed first is not replayed", async () => {
  const h = createReplayHarness([
    cronEntry("taken", GONE_PEER),
    cronEntry("free", GONE_PEER),
  ]);
  const runTracker = h.deps.runTracker as unknown as {
    claimPendingRun: (id: string, owner: PendingRunOwner) => boolean;
  };
  runTracker.claimPendingRun = (id) => id !== "taken";

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(count, 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["free"]);
  assertEquals(h.deleted, []);
});

const PEER_B: PendingRunOwner = { instanceId: "peer-b", pid: 104 };

function sweeper(controlPlaneStore: ControlPlaneStore) {
  const h = createReplayHarness([], {
    configuredCronWorkflows: new Set(["nightly-sync"]),
  });
  h.deps.controlPlaneStore = controlPlaneStore;
  return h;
}

function claimRecord(owner: PendingRunOwner) {
  return { owner, claimedAt: "2026-01-01T00:00:00Z" };
}

Deno.test("replayPendingRuns: two instances sweeping one gone peer's control-plane run replay it once", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/race": cronEntry("race", GONE_PEER),
  });
  const a = sweeper(controlPlaneStore);
  const b = sweeper(controlPlaneStore);

  const sweepersAlive = (owner: PendingRunOwner) =>
    Promise.resolve(owner.instanceId !== GONE_PEER.instanceId);
  const counts = await Promise.all([
    replayPendingRuns({ ...a.deps, ownerAlive: sweepersAlive, claimAs: SELF }),
    replayPendingRuns({
      ...b.deps,
      ownerAlive: sweepersAlive,
      claimAs: PEER_B,
    }),
  ]);

  assertEquals(counts[0] + counts[1], 1);
  assertEquals(a.cronReplays.length + b.cronReplays.length, 1);
  assert(controlPlaneStore.data.has("claims/pending-runs/race/peer-gone"));
});

Deno.test("replayPendingRuns: a run in this host's tracker is not replayed when a peer elsewhere claimed it first", async () => {
  const entry = cronEntry("tracked", GONE_PEER);
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/tracked": entry,
    "claims/pending-runs/tracked/peer-gone": claimRecord(LIVE_PEER),
  });
  const h = createReplayHarness([entry]);
  h.deps.controlPlaneStore = controlPlaneStore;
  const deferred = new Set<string>();

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
    deferred,
  });

  assertEquals(count, 0);
  assertEquals(h.claimed, [], "the tracker is not claimed after a lost claim");
  assertEquals([...deferred], ["tracked"]);
});

Deno.test("replayPendingRuns: a run whose claimant is gone is claimed again from that claimant", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/stranded": cronEntry("stranded", GONE_PEER),
    "claims/pending-runs/stranded/peer-gone": claimRecord({
      instanceId: "claimant-gone",
      pid: 105,
    }),
  });
  const h = sweeper(controlPlaneStore);

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(count, 1);
  assert(
    controlPlaneStore.data.has("claims/pending-runs/stranded/claimant-gone"),
  );
});

Deno.test("replayPendingRuns: a claim of this process that landed unseen is replayed once, then never again", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/landed": cronEntry("landed", GONE_PEER),
    "claims/pending-runs/landed/peer-gone": claimRecord(SELF),
  });
  const h = sweeper(controlPlaneStore);
  const replayedRuns = new Set<string>();
  // the owner write keeps failing, so the entry still names the gone peer
  controlPlaneStore.put = () => Promise.reject(new Error("bucket unavailable"));
  const pass = () =>
    replayPendingRuns({
      ...h.deps,
      ownerAlive: peerAlive,
      claimAs: SELF,
      replayedRuns,
    });

  assertEquals(await pass(), 1);
  assertEquals(await pass(), 0);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["landed"]);
});

Deno.test("replayPendingRuns: claims that form a loop of gone claimants are claimed on from, by one serve whichever owner it began at", async () => {
  // y claimed from x, and x stalled, came back and claimed from y
  const claims = {
    "claims/pending-runs/loop/x": claimRecord({ instanceId: "y", pid: 2 }),
    "claims/pending-runs/loop/y": claimRecord({ instanceId: "x", pid: 1 }),
  };
  for (const [first, second] of [["x", "y"], ["y", "x"]]) {
    const data = createInMemoryControlPlaneStore(claims);
    const pass = (seen: string, claimAs: PendingRunOwner) => {
      const h = sweeper({
        ...data,
        get: (key) =>
          key === "pending-runs/loop"
            ? Promise.resolve(new TextEncoder().encode(
              JSON.stringify(cronEntry("loop", { instanceId: seen, pid: 1 })),
            ))
            : data.get(key),
        list: async (prefix) =>
          prefix === "pending-runs/"
            ? ["pending-runs/loop"]
            : await data.list(prefix),
      });
      return replayPendingRuns({
        ...h.deps,
        ownerAlive: ({ instanceId }) =>
          Promise.resolve(["self", "peer-b"].includes(instanceId)),
        claimAs,
      });
    };

    const counts = await Promise.all([pass(first, SELF), pass(second, PEER_B)]);

    assertEquals(counts[0] + counts[1], 1);
    assertEquals(
      [...data.data.keys()].filter((key) => key.includes("~")),
      ["claims/pending-runs/loop/x~2"],
    );
  }
});

Deno.test("replayPendingRuns: a claim of this process that a live peer has claimed from since is not started", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/taken": cronEntry("taken", GONE_PEER),
    "claims/pending-runs/taken/peer-gone": claimRecord(SELF),
    "claims/pending-runs/taken/self": claimRecord(LIVE_PEER),
  });
  const h = sweeper(controlPlaneStore);
  const deferred = new Set<string>();

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
    deferred,
  });

  assertEquals(count, 0);
  assertEquals([...deferred], ["taken"]);
});

Deno.test("replayPendingRuns: an unreadable claim leaves the run for the next pass", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/garbled": cronEntry("garbled", GONE_PEER),
  });
  controlPlaneStore.data.set(
    "claims/pending-runs/garbled/peer-gone",
    new TextEncoder().encode("not json"),
  );
  const h = sweeper(controlPlaneStore);

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(count, 0);
  assertEquals(h.deleted, []);
});

Deno.test("replayPendingRuns: claims of runs no longer pending are deleted, and the replayed set forgets them", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/still": cronEntry("still", SELF),
    "claims/pending-runs/still/peer-gone": claimRecord(SELF),
    "claims/pending-runs/done/peer-gone": claimRecord(SELF),
  });
  const h = sweeper(controlPlaneStore);
  const replayedRuns = new Set(["still", "done"]);

  await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
    replayedRuns,
  });

  assertEquals(controlPlaneStore.deleted, [
    "claims/pending-runs/done/peer-gone",
  ]);
  assertEquals([...replayedRuns], ["still"]);

  controlPlaneStore.data.set(
    "claims/pending-runs/later/peer-gone",
    new TextEncoder().encode(JSON.stringify(claimRecord(SELF))),
  );
  await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
    replayedRuns,
    readRemote: false,
  });
  assertEquals(controlPlaneStore.deleted.length, 1);
});

Deno.test("replayPendingRuns: a store without putIfAbsent claims by writing the owner", async () => {
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/plain": cronEntry("plain", GONE_PEER),
  });
  delete (controlPlaneStore as { putIfAbsent?: unknown }).putIfAbsent;
  const h = sweeper(controlPlaneStore);

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(count, 1);
  assertEquals(
    [...controlPlaneStore.data.keys()].filter((k) => k.startsWith("claims/")),
    [],
  );
});

Deno.test("replayPendingRuns: with no control plane the replayed set forgets runs no longer pending", async () => {
  const h = createReplayHarness([cronEntry("left", SELF)]);
  const replayedRuns = new Set(["left", "finished"]);

  await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
    replayedRuns,
  });

  assertEquals([...replayedRuns], ["left"]);
});

Deno.test("replayPendingRuns: a run is started however many gone instances its claims pass through", async () => {
  const entries: Record<string, unknown> = {
    "pending-runs/long": cronEntry("long", GONE_PEER),
    "claims/pending-runs/long/peer-gone": claimRecord({
      instanceId: "g0",
      pid: 200,
    }),
  };
  for (let i = 0; i < 40; i++) {
    entries[`claims/pending-runs/long/g${i}`] = claimRecord({
      instanceId: `g${i + 1}`,
      pid: 201 + i,
    });
  }
  const controlPlaneStore = createInMemoryControlPlaneStore(entries);
  const h = sweeper(controlPlaneStore);

  const count = await replayPendingRuns({
    ...h.deps,
    ownerAlive: peerAlive,
    claimAs: SELF,
  });

  assertEquals(count, 1);
  assert(controlPlaneStore.data.has("claims/pending-runs/long/g40"));
});

Deno.test("replayPendingRuns: with no scheduler, keepCronRuns leaves cron runs pending and still discards others", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-cron",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:00:00Z",
      owner: { instanceId: "gone-peer", pid: 1 },
    }, {
      id: "pr-hook",
      source: "webhook",
      workflowIdOrName: "deploy",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    { hasCron: false, hasWebhook: false },
  );
  h.deps.keepCronRuns = true;
  h.deps.claimAs = { instanceId: "me", pid: 2 };

  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(h.deleted, ["pr-hook"]);
  assertEquals(h.claimed, [{
    id: "pr-hook",
    owner: { instanceId: "me", pid: 2 },
  }]);
});

Deno.test("replayPendingRuns: a process that never ran a scheduler still discards cron runs", async () => {
  const h = createReplayHarness(
    [{
      id: "pr-cron",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:00:00Z",
    }],
    { hasCron: false },
  );

  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(h.deleted, ["pr-cron"]);
});

Deno.test("replayPendingRuns: ownCronOnly replays only the cron runs this process owns, without claiming them", async () => {
  const me = { instanceId: "me", pid: 2 };
  const h = createReplayHarness([
    {
      id: "pr-own-cron",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:00:00Z",
      owner: me,
    },
    {
      id: "pr-peer-cron",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:00:00Z",
      owner: { instanceId: "peer", pid: 3 },
    },
    {
      id: "pr-own-hook",
      source: "webhook",
      workflowIdOrName: "deploy",
      createdAt: "2026-01-01T00:00:00Z",
      owner: me,
    },
  ]);
  h.deps.claimAs = me;
  h.deps.ownCronOnly = true;
  // claimed earlier from a peer, then dropped by a drain
  h.deps.replayedRuns = new Set(["pr-own-cron"]);

  assertEquals(await replayPendingRuns(h.deps), 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["pr-own-cron"]);
  assertEquals(h.webhookReplays.length, 0);
  assertEquals(h.claimed, []);
  assertEquals(h.deleted, []);
});

Deno.test("replayPendingRuns: ownCronOnly with createdBefore leaves a run the live scheduler queued after the turn-on", async () => {
  const me = { instanceId: "me", pid: 2 };
  const h = createReplayHarness([
    {
      id: "pr-drained",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:00:00.000Z",
      owner: me,
    },
    {
      id: "pr-fresh",
      source: "cron",
      workflowIdOrName: "nightly",
      createdAt: "2026-01-01T00:05:00.000Z",
      owner: me,
    },
  ]);
  h.deps.claimAs = me;
  h.deps.ownCronOnly = true;
  h.deps.createdBefore = "2026-01-01T00:05:00.000Z";

  assertEquals(await replayPendingRuns(h.deps), 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["pr-drained"]);
});

Deno.test("replayPendingRuns: ownCronOnly leaves an own cron run that is only on the control plane", async () => {
  const me = { instanceId: "me", pid: 2 };
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/pr-stale": cronEntry("pr-stale", me),
  });
  const h = createReplayHarness([cronEntry("pr-local", me)]);
  h.deps.controlPlaneStore = controlPlaneStore;
  h.deps.claimAs = me;
  h.deps.ownCronOnly = true;

  assertEquals(await replayPendingRuns(h.deps), 1);
  assertEquals(h.cronReplays.map((r) => r.pendingRunId), ["pr-local"]);
  assertEquals(controlPlaneStore.deleted, []);
});

Deno.test("replayPendingRuns: an aborted signal reads, replays and deletes nothing, leaving the runs pending (swamp-club#4660)", async () => {
  const me = { instanceId: "me", pid: 2 };
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/pr-remote": cronEntry("pr-remote", {
      instanceId: "peer",
      pid: 3,
    }),
    "claims/pending-runs/pr-gone": { owner: me },
  });
  const gets: string[] = [];
  const get = controlPlaneStore.get;
  controlPlaneStore.get = (key, options) => {
    gets.push(key);
    return get(key, options);
  };
  const h = createReplayHarness([cronEntry("pr-local", me)]);
  h.deps.controlPlaneStore = controlPlaneStore;
  h.deps.claimAs = me;
  h.deps.ownCronOnly = true;
  const abort = new AbortController();
  abort.abort(new Error("server shutdown"));
  h.deps.signal = abort.signal;

  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(gets, []);
  assertEquals(h.cronReplays, []);
  assertEquals(h.deleted, []);
  assertEquals(controlPlaneStore.deleted, []);
});

Deno.test("replayPendingRuns: a signal aborted during the control-plane reads stops the replay before it queues a run (swamp-club#4660)", async () => {
  const me = { instanceId: "me", pid: 2 };
  const controlPlaneStore = createInMemoryControlPlaneStore({
    "pending-runs/pr-a": cronEntry("pr-a", { instanceId: "peer", pid: 3 }),
    "pending-runs/pr-b": cronEntry("pr-b", { instanceId: "peer", pid: 3 }),
  });
  const abort = new AbortController();
  const seen: (AbortSignal | undefined)[] = [];
  const get = controlPlaneStore.get;
  controlPlaneStore.get = (key, options) => {
    seen.push(options?.signal);
    abort.abort(new Error("server shutdown"));
    return get(key, options);
  };
  const h = createReplayHarness([cronEntry("pr-local", me)]);
  h.deps.controlPlaneStore = controlPlaneStore;
  h.deps.claimAs = me;
  h.deps.ownCronOnly = true;
  h.deps.signal = abort.signal;

  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(seen, [abort.signal]);
  assertEquals(h.cronReplays, []);
});

Deno.test("replayPendingRuns: a cron run the draining scheduler did not queue is neither counted nor logged as replayed (swamp-club#4660)", async () => {
  const me = { instanceId: "me", pid: 2 };
  const h = createReplayHarness([cronEntry("pr-local", me)]);
  const offered: string[] = [];
  h.deps.scheduledExecution = {
    enqueueForReplay: (entry: { pendingRunId: string }) => {
      offered.push(entry.pendingRunId);
      return false;
    },
  } as unknown as ReplayPendingRunsDeps["scheduledExecution"];
  h.deps.claimAs = me;
  h.deps.ownCronOnly = true;

  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(offered, ["pr-local"]);
  assertEquals(h.deleted, []);
});

const OWNER_A = { instanceId: "owner-a", pid: 4101, host: "host-1" };
const OWNER_B = { instanceId: "owner-b", pid: 4102, host: "host-1" };

function ownedRecords(owner: unknown) {
  const withOwner = (attrs: Record<string, unknown>) =>
    owner === undefined ? attrs : { ...attrs, owner };
  return new Map([
    ["swamp/step-lease", [{
      modelName: "leases",
      dataName: "lease-l1",
      modelType: "swamp/step-lease",
      attrs: withOwner({ leaseId: "l1", state: "active" }),
    }]],
    ["swamp/pending-dispatch", [{
      modelName: "pending",
      dataName: "pending-q1",
      modelType: "swamp/pending-dispatch",
      attrs: withOwner({ queueId: "q1", state: "waiting" }),
    }]],
    ["swamp/worker", [{
      modelName: "worker-w1",
      dataName: "state-main",
      modelType: "swamp/worker",
      attrs: withOwner({ name: "w1", status: "busy" }),
    }]],
  ]);
}

Deno.test("sweepStaleRecords: leaves a live owner's lease, queued dispatch and worker to it", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const result = await sweepStaleRecords({
    ...h.deps,
    ownerAlive: (owner) => Promise.resolve(owner.instanceId === "owner-a"),
  });

  assertEquals(h.saves, []);
  assertEquals(result, {
    leases: 0,
    pendingDispatches: 0,
    workers: 0,
    deferredOwners: [OWNER_A],
    failed: 0,
  });
});

Deno.test("sweepStaleRecords: settles the records of an owner judged gone", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const result = await sweepStaleRecords({
    ...h.deps,
    ownerAlive: () => Promise.resolve(false),
  });

  assertEquals(
    h.saves.map((s) => s.content.state ?? s.content.status),
    ["expired", "orphaned", "disconnected"],
  );
  assertEquals(result.deferredOwners, []);
});

Deno.test("sweepStaleRecords: settles ownerless and malformed-owner records whatever the judge says", async () => {
  for (const owner of [undefined, { instanceId: "", pid: -1 }, "owner-a"]) {
    const h = createHarness(ownedRecords(owner));
    const result = await sweepStaleRecords({
      ...h.deps,
      ownerAlive: () => Promise.resolve(true),
    });
    assertEquals(h.saves.length, 3);
    assertEquals(result.deferredOwners, []);
  }
});

Deno.test("sweepStaleRecords: an owner the judge cannot judge counts as alive", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const result = await sweepStaleRecords({
    ...h.deps,
    ownerAlive: () => Promise.reject(new Error("control plane unreachable")),
  });

  assertEquals(h.saves, []);
  assertEquals(result.deferredOwners, [OWNER_A]);
});

Deno.test("sweepStaleRecords: judges each owner once per sweep", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const judged: string[] = [];
  await sweepStaleRecords({
    ...h.deps,
    ownerAlive: (owner) => {
      judged.push(owner.instanceId);
      return Promise.resolve(true);
    },
  });

  assertEquals(judged, ["owner-a"]);
});

Deno.test("sweepStaleRecords: with onlyOwner settles that owner's records and no others", async () => {
  const records = ownedRecords(OWNER_A);
  for (const [type, items] of ownedRecords(OWNER_B)) {
    records.get(type)!.push(
      ...items.map((item) => ({ ...item, dataName: `${item.dataName}-b` })),
    );
  }
  for (const [type, items] of ownedRecords(undefined)) {
    records.get(type)!.push(
      ...items.map((item) => ({ ...item, dataName: `${item.dataName}-none` })),
    );
  }
  const h = createHarness(records);
  const result = await sweepStaleRecords({ ...h.deps, onlyOwner: "owner-a" });

  assertEquals(
    h.saves.map((s) => (s.content.owner as { instanceId: string }).instanceId),
    ["owner-a", "owner-a", "owner-a"],
  );
  assertEquals(result.leases + result.pendingDispatches + result.workers, 3);
});

Deno.test("sweepStaleRecords: without a judge settles owned records as before", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const result = await sweepStaleRecords(h.deps);

  assertEquals(h.saves.length, 3);
  assertEquals(result.deferredOwners, []);
});

Deno.test("sweepStaleRecords: with workerWrites settles workers inside that ordering and re-reads each record there", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const key = "swamp/worker/def-worker-w1/state-main";
  const result = await sweepStaleRecords({
    ...h.deps,
    onlyOwner: "owner-a",
    workerWrites: {
      // the worker re-enrolls here after the listing, before the settle runs
      serialize: (fn) => {
        h.contentMap.set(
          key,
          encoder.encode(
            JSON.stringify({ name: "w1", status: "idle", owner: OWNER_B }),
          ),
        );
        return fn();
      },
      holds: () => false,
    },
  });

  assertEquals(result.workers, 0);
  assertEquals(h.saves.map((s) => s.modelType), [
    "swamp/step-lease",
    "swamp/pending-dispatch",
  ]);
});

Deno.test("sweepStaleRecords: leaves a worker the gateway holds", async () => {
  const h = createHarness(ownedRecords(OWNER_A));
  const serialized: string[] = [];
  const result = await sweepStaleRecords({
    ...h.deps,
    onlyOwner: "owner-a",
    workerWrites: {
      serialize: (fn) => {
        serialized.push("workers");
        return fn();
      },
      holds: (name) => name === "w1",
    },
  });

  assertEquals(serialized, ["workers"]);
  assertEquals(result.workers, 0);
});

Deno.test("sweepStaleRecords: counts the records whose settling write failed", async () => {
  const h = createHarness(ownedRecords(OWNER_A), { failSave: true });
  const result = await sweepStaleRecords({ ...h.deps, onlyOwner: "owner-a" });

  assertEquals(result.failed, 3);
  assertEquals(result.leases + result.pendingDispatches + result.workers, 0);
});

Deno.test("reconcileRemoteInterruptedRuns: a suspended run with cut-off work is interrupted when the gone instance listed it, not when its record only names that instance", async () => {
  for (const listed of [true, false]) {
    const runId = crypto.randomUUID();
    const workflowId = crypto.randomUUID();
    const h = createReconcileHarness(
      { "dead-inst": makeHeartbeat("dead-inst", { stale: true }) },
      [],
    );
    if (listed) {
      await h.controlPlaneStore.put(
        `active-runs/dead-inst/${runId}`,
        activeRunRecord("dead-inst", { resourceId: workflowId }),
      );
    }
    const interrupted: string[] = [];
    const run = {
      id: runId,
      instanceId: "dead-inst",
      status: "suspended",
      holdsCutOffStep: true,
      interruptOrphaned: () => interrupted.push(runId),
      markContinuable: () => {},
    };
    h.deps.workflowRunRepo = {
      findStepStarts: () => Promise.resolve([]),
      findGlobalByStatus: (status: string | string[]) =>
        Promise.resolve(
          [status].flat().includes("suspended") ? [{ run, workflowId }] : [],
        ),
      findById: () => Promise.resolve(run),
      save: () => Promise.resolve(),
    } as unknown as typeof h.deps.workflowRunRepo;

    await reconcileRemoteInterruptedRuns(h.deps);

    assertEquals(interrupted, listed ? [runId] : []);
  }
});

function judged(
  entries: PendingRunEntry[],
  recorded: (id: string) => Promise<boolean>,
  extra: Partial<ReplayPendingRunsDeps> = {},
) {
  const h = createReplayHarness(entries);
  const forgotten: string[] = [];
  const pendingRuns = new PendingRunEntries({
    runTracker: {
      enqueuePendingRun: () => {},
      deletePendingRun: (id) => {
        forgotten.push(id);
        const at = entries.findIndex((entry) => entry.id === id);
        if (at >= 0) entries.splice(at, 1);
      },
    },
  });
  const deps: ReplayPendingRunsDeps = {
    ...h.deps,
    claimAs: SELF,
    pendingRuns,
    replayedRuns: new Set(),
    isRecorded: (entry) => recorded(entry.id),
    ...extra,
  };
  return { ...h, deps, forgotten, pendingRuns };
}

const queued = (id: string, owner?: PendingRunOwner): PendingRunEntry => ({
  id,
  source: "webhook",
  workflowIdOrName: "deploy",
  route: "/hooks/deploy",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...(owner ? { owner } : {}),
});

Deno.test("replayPendingRuns: an entry whose run is recorded is dropped once that record is saved, and one with none is started", async () => {
  const order: string[] = [];
  const h = judged(
    [queued("recorded"), queued("missing")],
    (id) => Promise.resolve(id === "recorded"),
    {
      confirmSaved: () => {
        order.push("confirmed");
        return Promise.resolve();
      },
    },
  );
  assertEquals(await replayPendingRuns(h.deps), 1);
  assertEquals(h.webhookReplays.map((r) => r.pendingRunId), ["missing"]);
  assertEquals(h.forgotten, ["recorded"]);
  assertEquals(order, ["confirmed"]);
});

Deno.test("replayPendingRuns: an entry whose recorded run is not saved yet is kept", async () => {
  const h = judged([queued("a")], () => Promise.resolve(true), {
    confirmSaved: () => Promise.reject(new Error("bucket down")),
  });
  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(h.forgotten, []);
});

Deno.test("replayPendingRuns: an entry whose record cannot be read is kept with a warning, then continued or started once", async () => {
  for (const recorded of [true, false]) {
    let readable = false;
    const h = judged(
      [queued("a", { instanceId: "gone", pid: 9, host: "h" })],
      () =>
        readable
          ? Promise.resolve(recorded)
          : Promise.reject(new Error("record unreadable")),
      { ownerAlive: () => Promise.resolve(false), sweep: true },
    );
    for (let pass = 0; pass < 2; pass++) {
      const { result, warnings } = await captureWarnings(() =>
        replayPendingRuns(h.deps)
      );
      assertEquals(result, 0);
      assertEquals(
        warnings.filter((line) =>
          line.includes('"id":"a"') && line.includes("record unreadable")
        ).length,
        1,
      );
    }
    assertEquals([h.forgotten, h.webhookReplays], [[], []]);
    readable = true;
    await replayPendingRuns(h.deps);
    // as the queue does with an entry a replay gives it
    if (!recorded) h.pendingRuns.held.add("a");
    await replayPendingRuns(h.deps);
    assertEquals(h.webhookReplays.length, recorded ? 0 : 1);
    assertEquals(h.forgotten, recorded ? ["a"] : []);
  }
});

Deno.test("replayPendingRuns: this process's own entry is started again only when nothing here holds it", async () => {
  const h = judged([queued("a", SELF)], () => Promise.resolve(false), {
    sweep: true,
  });
  h.pendingRuns.held.add("a");
  assertEquals(await replayPendingRuns(h.deps), 0);
  h.pendingRuns.held.delete("a");
  assertEquals(await replayPendingRuns({ ...h.deps, readRemote: false }), 0);
  assertEquals(await replayPendingRuns(h.deps), 1);
  assertEquals(h.webhookReplays.length, 1);
});

Deno.test("replayPendingRuns: an entry forgotten here whose delete failed is deleted again, never started", async () => {
  const deletes: string[] = [];
  let down = true;
  const entry = queued("a", SELF);
  const store = {
    list: (prefix: string) =>
      Promise.resolve(prefix === "pending-runs/" ? ["pending-runs/a"] : []),
    get: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(entry))),
    put: () => Promise.resolve(),
    delete: (key: string) => {
      deletes.push(key);
      return down ? Promise.reject(new Error("down")) : Promise.resolve();
    },
  };
  const pendingRuns = new PendingRunEntries({ controlPlaneStore: store });
  const h = judged([], () => Promise.resolve(false), {
    controlPlaneStore: store as unknown as ControlPlaneStore,
    pendingRuns,
    sweep: true,
    configuredWebhookWorkflows: new Set(["deploy"]),
    configuredWebhookRoutes: new Set(["/hooks/deploy"]),
  });
  await pendingRuns.forget("a");
  down = false;
  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(h.webhookReplays, []);
  assertEquals(deletes, ["pending-runs/a", "pending-runs/a"]);
  assertEquals(pendingRuns.isOwed("a"), false);
});

Deno.test("replayPendingRuns: two overlapping passes over one gone peer's remote entry start it once", async () => {
  const entry = queued("a", { instanceId: "gone", pid: 9, host: "h" });
  const pass = (
    shared: ReturnType<typeof judged>,
    store: ReturnType<typeof createInMemoryControlPlaneStore>,
    sweep: boolean,
  ) =>
    replayPendingRuns({
      ...shared.deps,
      controlPlaneStore: store as unknown as ControlPlaneStore,
      ownerAlive: () => Promise.resolve(false),
      configuredWebhookWorkflows: new Set(["deploy"]),
      configuredWebhookRoutes: new Set(["/hooks/deploy"]),
      sweep,
    });
  // the second begins at each point the first waits on the store
  for (let at = 0; at < 8; at++) {
    const store = createInMemoryControlPlaneStore({ "pending-runs/a": entry });
    const h = judged([], () => Promise.resolve(false));
    // queues whatever it is offered, so only the passes keep a second out
    h.deps.webhookService = {
      enqueueForReplay: (replay: ReplayedWebhook) => {
        h.pendingRuns.held.add(replay.pendingRunId);
        h.webhookReplays.push(replay);
        return true;
      },
    } as unknown as ReplayPendingRunsDeps["webhookService"];
    let calls = 0;
    let second: Promise<number> | undefined;
    const beside =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        if (calls++ === at) second ??= pass(h, store, true);
        const result = await fn(...args);
        await Promise.resolve();
        return result;
      };
    store.get = beside(store.get);
    store.put = beside(store.put);
    store.putIfAbsent = beside(store.putIfAbsent!);
    store.list = beside(store.list);
    const first = await pass(h, store, false);
    second ??= pass(h, store, true);
    assertEquals(first + await second, 1, `second pass at call ${at}`);
    assertEquals(h.webhookReplays.length, 1);
  }
});

Deno.test("replayPendingRuns: a record committed after an earlier entry's confirmation gets one of its own before its entry goes", async () => {
  let committed = 1;
  let covered = 0;
  const coveredWhenForgotten: Record<string, boolean> = {};
  const commit: Record<string, number> = { a: 1, b: 2 };
  const h = judged(
    [queued("a"), queued("b", SELF)],
    () => Promise.resolve(true),
    {
      confirmSaved: () => {
        covered = committed;
        // the second entry's run records itself while the first is confirmed
        committed = 2;
        return Promise.resolve();
      },
    },
  );
  const forget = h.pendingRuns.forget.bind(h.pendingRuns);
  h.pendingRuns.forget = (id, key) => {
    coveredWhenForgotten[id] = covered >= commit[id];
    return forget(id, key);
  };
  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(coveredWhenForgotten, { a: true, b: true });
});

Deno.test("replayPendingRuns: an entry whose run has a record no commit holds is kept and not started, then dropped once it is committed", async () => {
  let committed = false;
  const h = judged(
    [queued("a")],
    () => Promise.resolve(false),
    {
      isRecorded: entryRunRecorded(
        () => Promise.resolve({ workflowId: crypto.randomUUID() }),
        { isRunCommitted: () => Promise.resolve(committed) },
      ),
    },
  );
  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(h.forgotten, []);
  committed = true;
  assertEquals(await replayPendingRuns(h.deps), 0);
  assertEquals(h.forgotten, ["a"]);
  assertEquals(h.webhookReplays, []);
});
