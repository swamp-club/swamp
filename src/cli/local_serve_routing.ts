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

import { UserError } from "../domain/errors.ts";
import type { HostRecordView } from "../domain/serve/attached_start.ts";
import type { HostedWorkspaceRead } from "../domain/serve/hosted_workspace.ts";
import {
  type LocalServeLookup,
  localServeLookup,
} from "../domain/serve/local_serve.ts";
import { probeHostProcess } from "../infrastructure/persistence/host_record_file.ts";
import { HostedWorkspaceFileRepository } from "../infrastructure/persistence/hosted_workspace_file_repository.ts";
import {
  type HostedWorkspaceStatus,
  readHostedWorkspaceStatus,
} from "../infrastructure/persistence/hosted_workspace_status_file.ts";
import {
  hasLocalServeMarks,
  LocalServeMarkFileRepository,
  type LocalServeMarkRead,
} from "../infrastructure/persistence/local_serve_mark_file.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../infrastructure/persistence/paths.ts";
import { WorkspaceRegistryFileRepository } from "../infrastructure/persistence/workspace_registry_file_repository.ts";
import { findCurrentWorkspace } from "../libswamp/workspace/current_workspace.ts";
import { realPathOrSelf } from "../libswamp/workspace/workspace_store.ts";
import { hostLayout } from "../serve/host/host_layout.ts";
import { readHostStatusRecord } from "../serve/host/host_status.ts";
import type { LocalServeCommandRule } from "./local_serve_commands.ts";

export const LOCAL_SERVE_WAIT_MS = 15_000;
const POLL_MS = 250;

export interface LocalServeRoutingDeps {
  /** false in nearly every setup, and then nothing else is read */
  readonly anyMarks: () => Promise<boolean>;
  readonly realPath: (repoDir: string) => Promise<string>;
  readonly registeredName: (folder: string) => Promise<string | null>;
  readonly mark: (name: string) => Promise<LocalServeMarkRead>;
  readonly wanted: (name: string) => Promise<HostedWorkspaceRead>;
  readonly status: (name: string) => Promise<HostedWorkspaceStatus | null>;
  readonly hostRecord: () => Promise<HostRecordView>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export function createLocalServeRoutingDeps(
  stateDir: string = hostLayout({
    configDir: getSwampConfigDir(),
    dataDir: getSwampDataDir(),
  }).stateDir,
): LocalServeRoutingDeps {
  const marks = new LocalServeMarkFileRepository(stateDir);
  const wanted = new HostedWorkspaceFileRepository(stateDir);
  return {
    anyMarks: () => hasLocalServeMarks(stateDir),
    realPath: realPathOrSelf,
    registeredName: async (folder) =>
      (await findCurrentWorkspace(
        new WorkspaceRegistryFileRepository(),
        folder,
      ))?.name ?? null,
    mark: (name) => marks.find(name),
    wanted: (name) => wanted.findByName(name),
    status: async (name) => {
      const read = await readHostedWorkspaceStatus(stateDir, name);
      return read.kind === "found" ? read.status : null;
    },
    hostRecord: () => readHostStatusRecord(stateDir, probeHostProcess),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => Date.now(),
  };
}

/**
 * the address this repo's command goes to, or undefined to run it here; throws
 * rather than let a command write beside a serve that is down or restarting
 */
export async function localServeAddress(
  repoDir: string,
  rule: LocalServeCommandRule,
  deps: LocalServeRoutingDeps,
): Promise<string | undefined> {
  if (rule === "here" || !await deps.anyMarks()) return undefined;
  const until = deps.now() + LOCAL_SERVE_WAIT_MS;
  while (true) {
    const look = await lookUp(repoDir, deps);
    if (look.found.kind === "none") return undefined;
    if (rule === "refuse") {
      throw new UserError(
        `This command writes the repo's data directly, which the local serve holds. Run swamp serve local down first, then swamp serve local up when you are done.`,
        "local_serve_running",
      );
    }
    const status = look.found.kind === "route"
      ? await deps.status(look.name)
      : null;
    if (look.found.kind === "route" && status?.state === "ready") {
      return look.found.address;
    }
    const comingBack = look.found.kind === "route"
      ? status?.state !== "failed"
      : hostComesBack(look.host);
    if (!comingBack || deps.now() >= until) {
      throw new UserError(
        `This repo is served by swamp serve local up, but ${
          look.found.kind === "host-down"
            ? "its serve host is not running"
            : `its serve is ${status?.state ?? "not reported yet"}${
              status?.reason ? ` (${status.reason})` : ""
            }`
        }, so the command was not run. Start it with swamp serve local up, or run commands without it after swamp serve local down.`,
        "local_serve_unavailable",
      );
    }
    await deps.sleep(POLL_MS);
  }
}

interface Look {
  readonly found: LocalServeLookup;
  readonly name: string;
  readonly host: HostRecordView;
}

async function lookUp(
  repoDir: string,
  deps: LocalServeRoutingDeps,
): Promise<Look> {
  const folder = await deps.realPath(repoDir);
  const name = await deps.registeredName(folder);
  const host = await deps.hostRecord();
  if (name === null) return { found: { kind: "none" }, name: "", host };
  const mark = await deps.mark(name);
  const wanted = await deps.wanted(name);
  return {
    found: localServeLookup({
      folder,
      registeredName: name,
      mark: mark.kind === "found" ? mark.mark : null,
      workspace: wanted.kind === "found" ? wanted.workspace : null,
      host,
    }),
    name,
    host,
  };
}

/** nothing starts a detached host again, so waiting for one is waiting for nothing */
function hostComesBack(host: HostRecordView): boolean {
  if (host.kind !== "found") return false;
  return host.liveness === "live" || host.record.startedBy === "daemon" ||
    host.record.stopReason === "restart";
}
