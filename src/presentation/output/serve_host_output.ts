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

import { bold, cyan, dim, green, red, yellow } from "@std/fmt/colors";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import type {
  HostRecordFields,
  HostStopReason,
} from "../../domain/serve/host_record.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type {
  HostStatus,
  HostStatusRecord,
  HostStatusWorkspace,
} from "../../serve/host/host_status.ts";
import type { OutputMode } from "./output.ts";

// the state folder's files can be written by any workspace's code
const shown = escapeControlCharacters;

export const DAEMON_DISABLE_COMMAND = "swamp serve host daemon disable";

/** none: no record; unreadable: a record that does not parse */
export type HostCondition =
  | "live"
  | "stopped"
  | "stale"
  | "none"
  | "unreadable";

export function hostCondition(record: HostStatusRecord): HostCondition {
  if (record.kind === "absent") return "none";
  if (record.kind === "unreadable") return "unreadable";
  return record.liveness;
}

const NO_RECORD_HINT =
  "A host started without the experimental serve-via-host gate keeps no record, so one may still run on this state folder; stop it with Ctrl-C or SIGTERM.";

export interface HostStatusData {
  readonly stateDir: string;
  readonly host: HostCondition;
  readonly record: HostRecordFields | null;
  readonly recordProblem: string | null;
  /** false when no live host has reported them: they are as last written */
  readonly workspaceStatesCurrent: boolean;
  /** a host started without the gate writes no record */
  readonly hostWithoutRecordPossible: boolean;
  readonly workspaces: readonly HostStatusWorkspaceData[];
  /** why the state folder could not be listed; null when it was, or is missing */
  readonly workspacesProblem: string | null;
}

export interface HostStatusWorkspaceData {
  readonly name: string;
  readonly state: string | null;
  readonly wanted: string | null;
  readonly restarts: number | null;
  readonly reason: string | null;
  readonly updatedAt: string | null;
  /** why the status file could not be read; null when it was, or is absent */
  readonly problem: string | null;
}

function workspaceData(row: HostStatusWorkspace): HostStatusWorkspaceData {
  const empty = {
    state: null,
    wanted: null,
    restarts: null,
    reason: null,
    updatedAt: null,
    problem: null,
  };
  if (row.kind === "absent") return { name: row.name, ...empty };
  if (row.kind === "unreadable") {
    return { name: row.name, ...empty, problem: row.reason };
  }
  return {
    name: row.name,
    state: row.state,
    wanted: row.wanted,
    restarts: row.restarts,
    reason: row.reason,
    updatedAt: row.updatedAt,
    problem: null,
  };
}

export function toHostStatusData(status: HostStatus): HostStatusData {
  const host = hostCondition(status.record);
  return {
    stateDir: status.stateDir,
    host,
    record: status.record.kind === "found" ? status.record.record : null,
    recordProblem: status.record.kind === "unreadable"
      ? status.record.reason
      : null,
    workspaceStatesCurrent: host === "live",
    hostWithoutRecordPossible: host !== "live",
    workspaces: status.workspaces.map(workspaceData),
    workspacesProblem: status.workspacesProblem,
  };
}

function conditionText(data: HostStatusData): string {
  const record = data.record;
  switch (data.host) {
    case "live":
      return `${green("live")} ${dim(`(${shown(record?.state ?? "")})`)}`;
    case "stopped":
      return `stopped ${dim(`(${shown(record?.stopReason ?? "stop")})`)}`;
    case "stale":
      return `${yellow("stale")} ${
        dim(`(its process is gone; last state ${shown(record?.state ?? "")})`)
      }`;
    case "unreadable":
      return red("record unreadable");
    case "none":
      return "no record";
  }
}

function colorState(state: string): string {
  switch (state) {
    case "ready":
      return green(state);
    case "failed":
      return red(state);
    case "backoff":
    case "starting":
      return yellow(state);
    default:
      return state;
  }
}

function workspaceLines(row: HostStatusWorkspaceData): string[] {
  const name = bold(shown(row.name));
  if (row.problem !== null) {
    return [
      `  ${name} ${red("status unreadable")} ${dim("-")} ${
        escapeControlCharactersInText(row.problem)
      }`,
    ];
  }
  if (row.state === null) return [`  ${name} ${dim("not reported yet")}`];
  const wanted = row.wanted !== null && row.wanted !== "active"
    ? ` ${dim(`wanted ${shown(row.wanted)}`)}`
    : "";
  const lines = [
    `  ${name} ${colorState(shown(row.state))}${wanted} ${
      dim(`restarts ${row.restarts ?? 0}`)
    }`,
  ];
  if (row.reason !== null) {
    for (const line of escapeControlCharactersInText(row.reason).split("\n")) {
      lines.push(`    ${dim(line)}`);
    }
  }
  return lines;
}

export function renderHostStatus(data: HostStatusData, mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const lines = [`${bold(cyan("Host:"))} ${conditionText(data)}`];
  const record = data.record;
  if (record !== null) {
    lines.push(
      `${bold(cyan("Address:"))} ${shown(record.address)}`,
      `${bold(cyan("Version:"))} ${shown(record.version)}`,
      `${bold(cyan("PID:"))} ${record.pid}`,
      `${bold(cyan("Started by:"))} ${shown(record.startedBy)}`,
    );
  }
  if (data.recordProblem !== null) {
    lines.push(
      `${bold(cyan("Problem:"))} ${
        escapeControlCharactersInText(data.recordProblem)
      }`,
    );
  }
  lines.push(`${bold(cyan("State folder:"))} ${data.stateDir}`);
  lines.push("");
  if (data.workspacesProblem !== null) {
    lines.push(
      `${bold(cyan("Workspaces:"))} ${yellow("unreadable")} ${
        dim(escapeControlCharactersInText(data.workspacesProblem))
      }`,
    );
  } else if (data.workspaces.length === 0) {
    lines.push(`${bold(cyan("Workspaces:"))} ${dim("none")}`);
  } else {
    lines.push(
      data.workspaceStatesCurrent
        ? bold(cyan("Workspaces:"))
        : `${bold(cyan("Workspaces:"))} ${
          dim("(as the host last wrote them)")
        }`,
    );
    for (const row of data.workspaces) {
      for (const line of workspaceLines(row)) lines.push(line);
    }
  }
  if (data.hostWithoutRecordPossible) {
    lines.push("", dim(NO_RECORD_HINT));
  }
  writeOutput(lines.join("\n"));
}

export type HostStopData =
  | {
    readonly outcome: "not-running";
    readonly host: Exclude<HostCondition, "live" | "unreadable">;
    readonly stateDir: string;
    readonly hostWithoutRecordPossible: true;
  }
  | {
    readonly outcome: "stopped";
    readonly pid: number;
    readonly stopReason: HostStopReason;
    readonly stateDir: string;
  }
  /** the process went away before it wrote stopped */
  | {
    readonly outcome: "exited";
    readonly pid: number;
    readonly stateDir: string;
  };

const SERVICE_HINT =
  `If the host comes back, a service runs it: a unit installed without the experimental serve-via-host gate is not known as a daemon. Remove it with ${DAEMON_DISABLE_COMMAND}, or enable it again with the gate set.`;

export function renderHostStop(data: HostStopData, mode: OutputMode): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  switch (data.outcome) {
    case "not-running": {
      const why = data.host === "none"
        ? "no host record"
        : data.host === "stale"
        ? "its record's process is gone"
        : "its record says stopped";
      writeOutput([
        `No host is running ${dim(`(${why})`)}; nothing to stop.`,
        dim(NO_RECORD_HINT),
      ].join("\n"));
      return;
    }
    case "stopped":
      writeOutput([
        `${bold(cyan("Stopped:"))} host ${bold(String(data.pid))} ${
          dim(`(${shown(data.stopReason)})`)
        }`,
        dim(SERVICE_HINT),
      ].join("\n"));
      return;
    case "exited":
      writeOutput([
        `${yellow("Exited:")} host ${
          bold(String(data.pid))
        } went away before it recorded a stop; its workspaces may not have drained`,
        dim(SERVICE_HINT),
      ].join("\n"));
      return;
  }
}
