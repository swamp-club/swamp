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

import type {
  HostProcessProbe,
  HostRecordFields,
  HostRecordLiveness,
} from "../../domain/serve/host_record.ts";
import {
  hostRecordPath,
  readHostRecord,
} from "../../infrastructure/persistence/host_record_file.ts";
import { scanWorkspaces } from "../../infrastructure/persistence/hosted_workspace_folder_scan.ts";
import {
  type HostedWorkspaceStatus,
  readHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";

export type HostStatusRecord =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string }
  | {
    readonly kind: "found";
    readonly record: HostRecordFields;
    readonly liveness: HostRecordLiveness;
    /** the record file's mtime in ms, where it could be read */
    readonly writtenAt?: number;
  };

export type HostStatusWorkspace =
  | ({ readonly name: string; readonly kind: "found" } & HostedWorkspaceStatus)
  /** the host has not reported on it yet */
  | { readonly name: string; readonly kind: "absent" }
  | {
    readonly name: string;
    readonly kind: "unreadable";
    readonly reason: string;
  };

export interface HostStatus {
  readonly stateDir: string;
  readonly record: HostStatusRecord;
  /** sorted by name */
  readonly workspaces: readonly HostStatusWorkspace[];
  /** why the state folder could not be listed; null when it was, or is missing */
  readonly workspacesProblem: string | null;
}

/**
 * reads only: never .host-lock, which an older swamp's host tries once and would
 * fail to start on, and never creates the state folder
 */
export async function readHostStatus(
  stateDir: string,
  probe: (pid: number) => HostProcessProbe,
): Promise<HostStatus> {
  const record = await readHostStatusRecord(stateDir, probe);
  let wantedFiles: readonly string[];
  try {
    ({ wantedFiles } = await scanWorkspaces(stateDir));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { stateDir, record, workspaces: [], workspacesProblem: reason };
  }
  return {
    stateDir,
    record,
    workspaces: await readWorkspaceRows(stateDir, wantedFiles),
    workspacesProblem: null,
  };
}

export async function readHostStatusRecord(
  stateDir: string,
  probe: (pid: number) => HostProcessProbe,
): Promise<HostStatusRecord> {
  const read = await readHostRecord(stateDir);
  if (read.kind !== "found") return read;
  let writtenAt: number | undefined;
  try {
    writtenAt = (await Deno.stat(hostRecordPath(stateDir))).mtime?.getTime();
  } catch {
    writtenAt = undefined;
  }
  return {
    kind: "found",
    record: read.record.fields,
    liveness: read.record.judge(probe),
    ...(writtenAt !== undefined ? { writtenAt } : {}),
  };
}

async function readWorkspaceRows(
  stateDir: string,
  wantedFiles: readonly string[],
): Promise<HostStatusWorkspace[]> {
  const rows: HostStatusWorkspace[] = [];
  for (const name of wantedFiles) {
    const read = await readHostedWorkspaceStatus(stateDir, name);
    rows.push(
      read.kind === "found"
        ? { name, kind: "found", ...read.status }
        : read.kind === "absent"
        ? { name, kind: "absent" }
        : { name, kind: "unreadable", reason: read.reason },
    );
  }
  return rows;
}
