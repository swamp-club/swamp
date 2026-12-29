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

import { bold, dim, green, red, yellow } from "@std/fmt/colors";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { AuditQueryResponse } from "../../serve/protocol.ts";
import type { OutputMode } from "./output.ts";

const COL_WIDTHS = [16, 9, 12, 30, 20, 30, 24, 20];
const HEADERS = [
  "TIME",
  "OUTCOME",
  "CATEGORY",
  "ACTION",
  "PRINCIPAL",
  "RESOURCE",
  "CLIENT",
];

function formatTimestamp(iso: string): string {
  try {
    const date = new Date(iso);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    const seconds = String(date.getSeconds()).padStart(2, "0");
    return `${month}-${day} ${hours}:${minutes}:${seconds}`;
  } catch {
    return iso.substring(5, 19);
  }
}

function outcomeColor(outcome: string): string {
  switch (outcome) {
    case "success":
      return green(outcome);
    case "failure":
      return red(outcome);
    case "denied":
      return yellow(outcome);
    default:
      return outcome;
  }
}

function formatEventRow(e: Record<string, string>): string {
  const time = escapeControlCharacters(formatTimestamp(e.timestamp ?? ""));
  const rawOutcome = escapeControlCharacters(e.outcome ?? "");
  const outcome = outcomeColor(rawOutcome);
  const category = escapeControlCharacters(e.category ?? "");
  const action = escapeControlCharacters(e.action ?? "");
  const principal = escapeControlCharacters(e.principalId ?? "");
  const resource = escapeControlCharacters(
    `${e.resourceKind ?? ""}:${e.resourceName ?? ""}`,
  );
  const client = escapeControlCharacters(e.client ?? "");
  const agent = escapeControlCharacters(e.agent ?? "");

  return `${dim(time.padEnd(COL_WIDTHS[0]))}  ${
    outcome.padEnd(COL_WIDTHS[1] + (outcome.length - rawOutcome.length))
  }  ${category.padEnd(COL_WIDTHS[2])}  ${action.padEnd(COL_WIDTHS[3])}  ${
    principal.padEnd(COL_WIDTHS[4])
  }  ${resource.padEnd(COL_WIDTHS[5])}  ${
    client.padEnd(COL_WIDTHS[6])
  }  ${agent}`.trimEnd();
}

export function renderAuditLogHeader(
  mode: OutputMode,
  withAgent = false,
): void {
  if (mode === "json") return;
  const headers = withAgent ? [...HEADERS, "AGENT"] : HEADERS;
  writeOutput(bold(dim(
    headers.map((h, i) => h.padEnd(COL_WIDTHS[i])).join("  ").trimEnd(),
  )));
}

/** the column has a heading only once a row has an agent to put under it */
function namesAgent(events: readonly unknown[]): boolean {
  return events.some((event) =>
    Boolean((event as Record<string, string>).agent)
  );
}

export function renderAuditEvent(
  event: Record<string, string>,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(JSON.stringify(event));
    return;
  }
  writeOutput(formatEventRow(event));
}

/** rows as they arrive: the headings are repeated once an agent first appears */
export function auditLogFollowRows(mode: OutputMode) {
  let agentHeading = false;
  const live = (event: unknown): void => {
    if (!agentHeading && namesAgent([event])) {
      agentHeading = true;
      renderAuditLogHeader(mode, true);
    }
    renderAuditEvent(event as Record<string, string>, mode);
  };
  return {
    history: (events: readonly unknown[]): void => {
      agentHeading = namesAgent(events);
      renderAuditLogHeader(mode, agentHeading);
      events.forEach(live);
    },
    live,
  };
}

export function renderAuditLog(
  data: AuditQueryResponse,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (data.events.length === 0) {
    writeOutput(
      data.truncated
        ? yellow(
          "No matching events in the part of the window serve read; narrow --since, --until or the filters to search the rest.",
        )
        : "No audit events found matching the filters.",
    );
    return;
  }

  renderAuditLogHeader(mode, namesAgent(data.events));

  for (const event of data.events) {
    renderAuditEvent(event as Record<string, string>, mode);
  }

  if (data.total !== undefined) {
    writeOutput("");
    const of = `${data.truncated ? "at least " : ""}${
      escapeControlCharacters(String(data.total))
    }`;
    if (data.cursor) {
      writeOutput(
        dim(
          `Showing ${data.events.length} of ${of} events — next page: --cursor ${
            escapeControlCharacters(data.cursor)
          }`,
        ),
      );
    } else {
      writeOutput(dim(`Showing ${data.events.length} of ${of} events`));
    }
  }
  if (data.truncated) renderAuditLogTruncated(mode);
}

// json mode stays one value on stdout, or one event per line with --follow, so notes are log mode only
export function renderAuditLogTruncated(mode: OutputMode): void {
  if (mode === "json") return;
  writeOutput(
    yellow(
      "Serve read only part of this window, so the results and the total may be incomplete; narrow --since, --until or the filters to see the rest.",
    ),
  );
}

export function renderAuditLogOlderServe(mode: OutputMode): void {
  if (mode === "json") return;
  writeOutput(
    yellow(
      "This serve cannot read the newest events first, so the events above are the oldest of the window; upgrade serve, or narrow --since, to see the latest.",
    ),
  );
}
