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

import { resolve } from "@std/path";
import { UserError } from "../domain/errors.ts";
import type { HostedWorkspace } from "../domain/serve/hosted_workspace.ts";
import {
  type LocalDatastore,
  type LocalServeFacts,
  workspaceAddress,
} from "../domain/serve/local_serve.ts";
import { createHostServiceScheduler } from "../infrastructure/daemon/service_scheduler_factory.ts";
import { probeHostProcess } from "../infrastructure/persistence/host_record_file.ts";
import { acquireHostStateLock } from "../infrastructure/persistence/host_state_lock.ts";
import {
  HostedWorkspaceFileRepository,
  hostedWorkspaceLock,
} from "../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { scanWorkspaces } from "../infrastructure/persistence/hosted_workspace_folder_scan.ts";
import { readHostedWorkspaceStatus } from "../infrastructure/persistence/hosted_workspace_status_file.ts";
import { LocalServeMarkFileRepository } from "../infrastructure/persistence/local_serve_mark_file.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
  swampPath,
} from "../infrastructure/persistence/paths.ts";
import { RunTrackerStore } from "../infrastructure/persistence/run_tracker_store.ts";
import { WorkspaceRegistryFileRepository } from "../infrastructure/persistence/workspace_registry_file_repository.ts";
import { findCurrentWorkspace } from "../libswamp/workspace/current_workspace.ts";
import { realPathOrSelf } from "../libswamp/workspace/workspace_store.ts";
import { hostLayout } from "../serve/host/host_layout.ts";
import { readHostStatusRecord } from "../serve/host/host_status.ts";
import { processExists } from "../serve/serve_pid_file.ts";
import type { ActiveRun } from "../domain/models/active_run.ts";
import { isDirectRun } from "../domain/models/model_output.ts";
import { createDefinitionId } from "../domain/definitions/definition.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { requireInitializedRepoReadOnly } from "./repo_context.ts";
import type {
  LocalDownDeps,
  LocalRun,
} from "../serve/host/local_down_runner.ts";
import { ROOT_WORKSPACE_NAME } from "../serve/host/root_workspace.ts";
import type {
  DoctorExtensionsResponse,
  WorkspaceChangeResponse,
} from "../serve/protocol.ts";
import {
  DoctorExtensionsReplySchema,
  WorkspaceChangeReplySchema,
} from "../serve/reply_schemas.ts";
import {
  lifecyclesOf,
  localDatastoreOf,
  QUIET_REQUESTS,
  readHealth,
} from "./local_serve_deps.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
} from "./remote_run.ts";
import {
  namedWorkspaceRequest,
  sendWorkspaceRequest,
} from "./serve_workspace_request.ts";

const NAME_LOCK_WAIT_MS = 30_000;

/** what `down` and `status` read of this repo's workspace and its host */
export function localServeState(repoDir: string) {
  const { stateDir } = hostLayout({
    configDir: getSwampConfigDir(),
    dataDir: getSwampDataDir(),
  });
  const marks = new LocalServeMarkFileRepository(stateDir);
  const wantedFiles = new HostedWorkspaceFileRepository(stateDir);
  return {
    stateDir,
    marks,
    wantedFiles,
    folder: () => realPathOrSelf(resolve(repoDir)),
    name: async () =>
      (await findCurrentWorkspace(
        new WorkspaceRegistryFileRepository(),
        repoDir,
      ))?.name ?? null,
    mark: async (name: string) => {
      const read = await marks.find(name);
      if (read.kind === "unreadable") throw new UserError(read.reason);
      return read.kind === "found" ? read.mark : null;
    },
    wanted: async (name: string): Promise<HostedWorkspace | null> => {
      const read = await wantedFiles.findByName(name);
      if (read.kind === "unreadable") throw new UserError(read.reason);
      return read.kind === "found" ? read.workspace : null;
    },
    status: async (name: string) => {
      const read = await readHostedWorkspaceStatus(stateDir, name);
      return read.kind === "found" ? read.status : null;
    },
    hostRecord: () => readHostStatusRecord(stateDir, probeHostProcess),
  };
}

async function namedRuns(
  folder: string,
  runs: readonly ActiveRun[],
): Promise<LocalRun[]> {
  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: folder,
    outputMode: "json",
  });
  return await Promise.all(runs.map(async (run) => {
    const { id, modelType, definitionId, methodName, workflowName } = run;
    if (modelType === null || definitionId === null) {
      return { id, what: workflowName ?? methodName ?? "a run" };
    }
    const definition = await repoContext.definitionRepo.findById(
      ModelType.create(modelType),
      createDefinitionId(definitionId),
    );
    return { id, what: `${definition?.name ?? modelType} ${methodName}` };
  }));
}

export function createLocalDownDeps(repoDir: string): LocalDownDeps {
  const state = localServeState(repoDir);
  const { stateDir, marks, wantedFiles } = state;
  const readTracker = async <T>(read: (tracker: RunTrackerStore) => T) => {
    const tracker = RunTrackerStore.fromSwampDir(
      swampPath(await state.folder()),
    );
    try {
      return read(tracker);
    } finally {
      tracker.close();
    }
  };
  return {
    ...state,
    completed: (ids) =>
      readTracker((tracker) =>
        new Set(
          ids.filter((id) => tracker.findById(id)?.status === "completed"),
        )
      ),
    // from the tracker, since the serve's own report has another id for a run a trigger started
    runs: async () => {
      const rows = await readTracker((tracker) =>
        tracker.findAllRunning().filter((run) =>
          processExists(run.pid) &&
          (run.runKind !== "model_method" || isDirectRun(run.triggeredBy))
        )
      );
      return rows.length === 0
        ? []
        : await namedRuns(await state.folder(), rows);
    },
    suspend: async (address, name) => {
      await sendWorkspaceRequest<WorkspaceChangeResponse>(
        { server: address },
        namedWorkspaceRequest("workspace.suspend", name),
        QUIET_REQUESTS,
        WorkspaceChangeReplySchema,
      );
    },
    suspendOffline: async (name) => {
      // a host that starts meanwhile finds the lock held, so it never runs on what is changed here
      const host = await acquireHostStateLock(stateDir);
      try {
        const lock = hostedWorkspaceLock(stateDir, name, NAME_LOCK_WAIT_MS);
        await lock.acquire();
        try {
          const read = await wantedFiles.findByName(name);
          if (read.kind === "found") {
            await wantedFiles.save(read.workspace.suspend(new Date()));
          }
        } finally {
          await lock.release();
        }
      } finally {
        host.release();
      }
    },
    removeMark: (name) => marks.remove(name),
    keepService: async (name) => {
      for (const other of (await scanWorkspaces(stateDir)).wantedFiles) {
        if (other === name || other === ROOT_WORKSPACE_NAME) continue;
        const read = await wantedFiles.findByName(other);
        if (read.kind === "absent") continue;
        if (read.kind === "found" && read.workspace.wanted !== "active") {
          continue;
        }
        const mark = await marks.find(other);
        if (mark.kind === "found") {
          await marks.save({ ...mark.mark, installedService: true });
        }
        return true;
      }
      return false;
    },
    removeService: async () => {
      await (await createHostServiceScheduler({ mode: "agent" })).disable();
    },
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => Date.now(),
  };
}

export interface LocalServeReport {
  readonly facts: LocalServeFacts;
  readonly folder: string;
  readonly address: string | null;
  readonly datastore: LocalDatastore | null;
}

export async function readLocalServe(
  repoDir: string,
): Promise<LocalServeReport> {
  const state = localServeState(repoDir);
  const folder = await state.folder();
  const name = await state.name();
  const mark = name === null ? null : await state.mark(name);
  const served = mark !== null && mark.folder === folder ? name : null;
  const wantedActive = served !== null &&
    (await state.wanted(served))?.wanted === "active";
  const record = await state.hostRecord();
  const hostLive = record.kind === "found" && record.liveness === "live";
  const address = served !== null && record.kind === "found"
    ? workspaceAddress(record.record.address, served)
    : null;
  const status = served !== null && hostLive
    ? await state.status(served)
    : null;
  const asked = wantedActive && status?.state === "ready" && address !== null
    ? await askServe(address)
    : { listening: null, unreachable: null, triggerProblems: [] };
  const root = await state.mark(ROOT_WORKSPACE_NAME);
  return {
    folder,
    address,
    datastore: served === null ? null : await localDatastoreOf(folder),
    facts: {
      name: served,
      wantedActive,
      hostLive,
      state: status?.state ?? null,
      stateReason: status?.reason ?? null,
      ...asked,
      declaredTypes: wantedActive ? (await lifecyclesOf(folder)).reacting : [],
      signIn: root?.signIn ?? null,
    },
  };
}

async function askServe(
  address: string,
): Promise<
  Pick<LocalServeFacts, "listening" | "unreachable" | "triggerProblems">
> {
  try {
    const health = await readHealth(address);
    const token = await resolveServerTokenFromOptions(address, {
      server: address,
    });
    const { data } = await requestServerResponse<DoctorExtensionsResponse>(
      { server: address, ...(token ? { token } : {}), remoteIndicator: false },
      { type: "doctor.extensions", payload: {} },
      DoctorExtensionsReplySchema,
    );
    return {
      // absent from a serve of an older swamp, which says nothing either way
      listening: health.lifecycleTriggers ?? null,
      unreachable: health.lifecycleTriggers === undefined
        ? "it runs a swamp too old to say which lifecycles it reacts to"
        : null,
      triggerProblems: signalProblems(data),
    };
  } catch (error) {
    return {
      listening: null,
      unreachable: error instanceof Error ? error.message : String(error),
      triggerProblems: [],
    };
  }
}

function signalProblems(data: Record<string, unknown>): string[] {
  const findings = data.lifecycleFindings;
  if (!Array.isArray(findings)) return [];
  return findings.flatMap((finding: Record<string, unknown>) =>
    typeof finding.kind === "string" && finding.kind.startsWith("signal_") &&
      typeof finding.message === "string"
      ? [finding.message]
      : []
  );
}
