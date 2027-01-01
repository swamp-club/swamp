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
  type DatastoreServe,
  datastoreSignInHint,
  type LocalDatastore,
  type LocalInterruptedRun,
  type LocalServeFacts,
  localServeHealth,
  workspaceAddress,
} from "../domain/serve/local_serve.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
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
} from "../infrastructure/persistence/paths.ts";
import { WorkspaceRegistryFileRepository } from "../infrastructure/persistence/workspace_registry_file_repository.ts";
import { findCurrentWorkspace } from "../libswamp/workspace/current_workspace.ts";
import { realPathOrSelf } from "../libswamp/workspace/workspace_store.ts";
import { hostLayout } from "../serve/host/host_layout.ts";
import { readHostStatusRecord } from "../serve/host/host_status.ts";
import type { LocalDownDeps } from "../serve/host/local_down_runner.ts";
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
  datastoreServe,
  localDatastoreOf,
  QUIET_REQUESTS,
  readHealth,
  typesWithTriggers,
} from "./local_serve_deps.ts";
import {
  hasRunningWork,
  interruptedRuns,
  outcomesOf,
  runningWork,
} from "./local_serve_runs.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
} from "./remote_run.ts";
import {
  namedWorkspaceRequest,
  sendWorkspaceRequest,
} from "./serve_workspace_request.ts";

const logger = getSwampLogger(["serve", "local"]);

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

export function createLocalDownDeps(repoDir: string): LocalDownDeps {
  const state = localServeState(repoDir);
  const { stateDir, marks, wantedFiles } = state;
  return {
    ...state,
    running: async () => hasRunningWork(await state.folder()),
    runs: async () => await runningWork(await state.folder()),
    outcomes: async (ids) => outcomesOf(await state.folder(), ids),
    interrupted: async () => {
      try {
        return await interruptedRuns(await state.folder());
      } catch (error) {
        // stopping must not need the datastore's sign-in
        logger
          .warn`Runs that were cut off are not listed, since the datastore could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`;
        return [];
      }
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
  /** none for a repo up would refuse: its runs are on a datastore others share */
  readonly interrupted: readonly LocalInterruptedRun[];
}

/** what status would name about a serve that has just come up */
export async function localServeProblems(
  repoDir: string,
): Promise<readonly string[]> {
  const { facts } = await readLocalServe(repoDir);
  const health = localServeHealth(facts, new Date());
  return health.kind === "unhealthy" ? health.reasons : [];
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
  const read = name === null ? null : await readDatastore(folder, {
    stateDir: state.stateDir,
    served: served !== null,
    hostAddress: record.kind === "found" ? record.record.address : null,
  });
  const datastore = read?.datastore ?? null;
  return {
    folder,
    address,
    datastore: served === null ? null : datastore,
    interrupted: read?.interrupted ?? [],
    facts: {
      name: served,
      wantedActive,
      hostLive,
      state: status?.state ?? null,
      stateReason: status?.reason ?? null,
      ...asked,
      declaredTypes: wantedActive ? await typesWithTriggers() : [],
      signIn: root?.signIn ?? null,
      datastoreServe: read?.serve ?? null,
      datastoreUnreadable: read?.unreadable ?? null,
      signInHint: datastoreSignInHint(
        // one that cannot be read at all may need a sign-in
        read !== null && read.unreadable !== null
          ? datastore ?? { path: null }
          : datastore,
        folder,
      ),
    },
  };
}

interface DatastoreRead {
  readonly datastore: LocalDatastore | null;
  readonly serve: DatastoreServe | null;
  readonly interrupted: readonly LocalInterruptedRun[];
  readonly unreadable: string | null;
}

/** a shared datastore may refuse this shell while the serve runs well, so a failure is told, not thrown */
async function readDatastore(
  folder: string,
  from: {
    readonly stateDir: string;
    readonly served: boolean;
    readonly hostAddress: string | null;
  },
): Promise<DatastoreRead> {
  let datastore: LocalDatastore | null = null;
  let serve: DatastoreServe | null = null;
  try {
    datastore = await localDatastoreOf(folder);
    // one this repo is not served on is others' to settle
    if (datastore.shared && !from.served) {
      return { datastore, serve, interrupted: [], unreadable: null };
    }
    if (datastore.shared) {
      serve = await datastoreServe(
        folder,
        from.stateDir,
        () => Promise.resolve(from.hostAddress ?? ""),
      );
    }
    // a method that moves nothing leaves nothing to settle
    const interrupted = (await interruptedRuns(folder)).filter((run) =>
      run.next !== "run-again"
    );
    return { datastore, serve, interrupted, unreadable: null };
  } catch (error) {
    if (datastore !== null && !datastore.shared) throw error;
    const unreadable = error instanceof Error ? error.message : String(error);
    return { datastore, serve, interrupted: [], unreadable };
  }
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
