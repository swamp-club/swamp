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

import { ControlPlaneAppApprovalRepository } from "../../infrastructure/persistence/control_plane_app_store.ts";
import { EphemeralAppLaunchKey } from "../../serve/app_launch_key.ts";
import { readHeldPlatforms } from "../../serve/app_platform_assets.ts";
import { FilesystemAppCatalog } from "../../infrastructure/persistence/filesystem_app_catalog.ts";
import { resolveMountedSourceRoots } from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { localAppControlPlane } from "../repo_context.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import { RunIndexWarmup } from "../../serve/run_index_warmup.ts";
import { RUN_INDEX_CACHE_MAX_RUNS } from "../../infrastructure/persistence/run_index_cache.ts";
import { listWorkflows } from "../../domain/workflows/workflow_listing.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  requireInitializedRepoReadOnly,
  resolveDatastoreForRepo,
} from "../repo_context.ts";
import { buildServeAuthConfig } from "../../domain/access/serve_auth_config.ts";
import { swampPath } from "../../infrastructure/persistence/paths.ts";
import { RunTrackerStore } from "../../infrastructure/persistence/run_tracker_store.ts";
import { FilesystemDatastoreVerifier } from "../../infrastructure/persistence/filesystem_datastore_verifier.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import { ActiveRunRegistry } from "../../serve/active_run_registry.ts";
import { RunCancelRegistry } from "../../serve/run_cancel_registry.ts";
import { RunMetricsTracker } from "../../serve/run_metrics_tracker.ts";
import { ComponentHealthChecker } from "../../serve/component_health_checker.ts";
import { HealthCollector } from "../../serve/health_collector.ts";
import type { ConnectionContext } from "../../serve/handlers/shared.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { createDefinitionId } from "../../domain/definitions/definition.ts";
import {
  directRunTracker,
  startLocalDashboardServer,
  trackedWorkflowRuns,
} from "../../serve/local/local_dashboard_server.ts";
import { STALE_TTL_MS } from "../../domain/models/active_run.ts";
import { HUB_TOKEN_ENV } from "../../serve/local/hub_token.ts";
import {
  HOST_OPTION_DESCRIPTION,
  hubStopSignals,
  PORT_OPTION_DESCRIPTION,
  runStart,
  servingFromOptions,
  TRUSTED_HOSTS_OPTION_DESCRIPTION,
} from "./start.ts";
import { UserError } from "../../domain/errors.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

async function runChild(options: AnyOptions): Promise<void> {
  const hubToken = Deno.env.get(HUB_TOKEN_ENV);
  if (!hubToken) {
    throw new UserError(
      "swamp dashboard --child is started by swamp itself. Run `swamp dashboard` instead.",
    );
  }
  // Only this process needs it: the commands its runs start never see it.
  Deno.env.delete(HUB_TOKEN_ENV);
  const cliCtx = createContext(options as GlobalOptions, ["dashboard"]);
  const repoDir = resolveRepoDir(options.repoDir);
  const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
  const repo = await requireInitializedRepoReadOnly({
    repoDir,
    outputMode: cliCtx.outputMode,
  });

  const activeRunRegistry = new ActiveRunRegistry();
  const runTracker = RunTrackerStore.fromSwampDir(swampPath(repo.repoDir));
  const instanceId = crypto.randomUUID();
  const ctx: ConnectionContext = {
    repoDir: repo.repoDir,
    repoContext: repo.repoContext,
    datastoreConfig,
    datastoreResolver: repo.datastoreResolver,
    authConfig: buildServeAuthConfig({}),
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    runTracker,
    instanceId,
    vaultsDir: repo.vaultsDir,
    defaultVault: repo.marker?.defaultVault,
  };
  ctx.appDeps = {
    catalog: new FilesystemAppCatalog({
      repoDir: repo.repoDir,
      sourceDirs: () => resolveMountedSourceRoots(repo.repoDir),
      followDevServers: true,
    }),
    approvals: new ControlPlaneAppApprovalRepository(
      await localAppControlPlane(repo.repoDir),
    ),
    launchKey: new EphemeralAppLaunchKey(),
    now: () => new Date(),
    platforms: () => readHeldPlatforms(),
  };
  const healthCollector = new HealthCollector({
    instanceId,
    deploymentMode: "local",
    startedAt: Date.now(),
    isReady: () => true,
    activeRunRegistry,
    metricsTracker: new RunMetricsTracker(),
    componentChecker: new ComponentHealthChecker({
      checkDatastore: isCustomDatastoreConfig(datastoreConfig)
        ? undefined
        : () => new FilesystemDatastoreVerifier(datastoreConfig.path).verify(),
    }),
    workerProvider: null,
    scheduleProvider: null,
    scheduleEnabled: false,
    webhookProvider: null,
    remoteOnly: false,
  });
  ctx.healthCollector = healthCollector;

  const liveDirectRuns = directRunTracker(async (type, definitionId) =>
    (await repo.repoContext.definitionRepo.findById(
      ModelType.create(type),
      createDefinitionId(definitionId),
    ))?.name
  );
  const server = startLocalDashboardServer({
    ctx,
    healthCollector,
    hubToken,
    repoDir: repo.repoDir,
    busy: () => activeRunRegistry.list().length > 0,
    trackedRuns: async () => {
      const running = runTracker.findAllRunning();
      const now = Date.now();
      return [
        ...trackedWorkflowRuns(running, now, STALE_TTL_MS),
        ...await liveDirectRuns(running, now, STALE_TTL_MS),
      ];
    },
  });
  let interrupted!: () => void;
  const interrupt = new Promise<void>((resolve) => interrupted = resolve);
  // A hangup reaches the child too when its terminal closes; like the hub it
  // keeps serving, listening before it prints the port the hub waits for.
  const handle = registerShutdownHandler({
    handler: () => interrupted(),
    includePosixSignals: Deno.build.os === "windows",
  });
  const posixSignals: Array<[Deno.Signal, () => void]> = hubStopSignals(
    Deno.build.os,
    true,
  ).map(([signal, code]) => [signal, code === null ? () => {} : interrupted]);
  for (const [signal, listener] of posixSignals) {
    Deno.addSignalListener(signal, listener);
  }
  await Deno.stdout.write(
    new TextEncoder().encode(JSON.stringify({ port: server.port }) + "\n"),
  );
  const runIndexWarmup = new RunIndexWarmup({
    listWorkflowIds: async () =>
      (await listWorkflows(repo.repoContext.workflowRepo)).map((w) => w.id),
    countRunRecords: (id, signal) =>
      repo.repoContext.workflowRunRepo.countRunRecords(
        createWorkflowId(id),
        signal,
      ),
    directRuns: repo.repoContext.outputRepo.directRuns,
    maxRuns: RUN_INDEX_CACHE_MAX_RUNS,
    warm: (id, signal) =>
      repo.repoContext.workflowRunRepo.runIndexSnapshot(
        createWorkflowId(id),
        signal,
      ),
  });
  runIndexWarmup.start();

  // The hub closes stdin when it stops (or dies): stop with it.
  // Handled here: on a signal the process exits without waiting for it.
  const stdinClosed = (async () => {
    for await (const _ of Deno.stdin.readable) { /* nothing to read */ }
  })().catch(() => {});
  try {
    await Promise.race([stdinClosed, interrupt]);
  } finally {
    handle.dispose();
    for (const [signal, listener] of posixSignals) {
      try {
        Deno.removeSignalListener(signal, listener);
      } catch {
        // Already removed.
      }
    }
    runIndexWarmup.stop();
    await server.shutdown();
    await runIndexWarmup.finished();
  }
}

export const dashboardCommand = new Command()
  .name("dashboard")
  .description(
    "Open this repo's dashboard in your browser, with no swamp serve running.\n" +
      "It shows only this repo and does not add it to your swamp start\n" +
      "workspaces or offer workspace switching. Use swamp start to open a\n" +
      "dashboard with a workspace switcher.",
  )
  .option("--repo-dir <dir:string>", "Repository directory", {
    default: Deno.env.get("SWAMP_REPO_DIR"),
  })
  .example(
    "Open the dashboard from another machine, e.g. over SSH",
    "swamp dashboard --no-browser --host 0.0.0.0",
  )
  .option("--no-browser", "Print the URL instead of opening a browser")
  .option("--host <address:string>", HOST_OPTION_DESCRIPTION)
  .option("--port <port:number>", PORT_OPTION_DESCRIPTION)
  .option("--trusted-hosts <hosts:string>", TRUSTED_HOSTS_OPTION_DESCRIPTION)
  .option("--child", "Serve one repo for the local hub", { hidden: true })
  .action(async function (options: AnyOptions) {
    if (options.child) {
      await runChild(options);
      return;
    }
    const cliCtx = createContext(options as GlobalOptions, ["dashboard"]);
    if (cliCtx.outputMode === "json") {
      throw new UserError(
        "swamp dashboard opens a page in your browser and has no JSON output. Remove --json to open it.",
      );
    }
    await runStart(
      options,
      ["dashboard"],
      resolveRepoDir(options.repoDir),
      servingFromOptions(options),
    );
  });
