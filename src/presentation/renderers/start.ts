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

import { maxOf } from "../../domain/array_extrema.ts";
import { bold, cyan, dim, green, yellow } from "@std/fmt/colors";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  StartInspection,
  StartPrepareEvent,
  StartTaskClosureEvent,
  StartTaskSummary,
} from "../../libswamp/start/start.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { formatTimestamp } from "../output/console_writer.ts";
import { UserError } from "../../domain/errors.ts";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

export interface PageReach {
  /** served beyond loopback, so the page warns on every run */
  readonly exposed: boolean;
  /** the page by this machine's other names, besides the URL already shown */
  readonly networkUrls: readonly string[];
  /** served on loopback only while this terminal is an SSH session */
  readonly sshHint: boolean;
  /** served over HTTPS, where a browser elsewhere signs in first */
  readonly tls?: boolean;
}

export interface StartRenderer {
  prepareHandlers(): EventHandlers<StartPrepareEvent>;
  workspaceOpened(path: string, created: boolean): void;
  /** proxyUrls: the page through each --trusted-hosts name */
  pageReady(
    url: string,
    opened: boolean,
    dashboard?: boolean,
    proxyUrls?: readonly string[],
    reach?: PageReach,
  ): void;
  launchedEnd(displayName: string): void;
  /** idleMs: it stopped because no page was open for that long */
  paused(dashboard?: boolean, idleMs?: number): void;
  /**
   * `workspaceName` is the `--workspace` filter; when given, an empty result
   * says no workspace by that name
   */
  inspection(data: StartInspection, workspaceName?: string): void;
  closureHandlers(
    action: "close" | "reopen",
  ): EventHandlers<StartTaskClosureEvent>;
}

class LogStartRenderer implements StartRenderer {
  constructor(private readonly now: () => Date) {}

  prepareHandlers(): EventHandlers<StartPrepareEvent> {
    return {
      signed_in_checked: (e) => {
        const state = e.state;
        if (state.kind === "signed_in") {
          writeOutput(
            `${green("✓")} Signed in to Swamp Club${
              state.username
                ? ` as ${bold(escapeControlCharacters(state.username))}`
                : ""
            }`,
          );
        } else if (state.kind === "not_signed_in") {
          writeOutput(
            `${dim("•")} Not signed in yet — you'll sign in in the browser`,
          );
        } else {
          writeOutput(`${yellow("!")} Swamp couldn't verify your account`);
          writeOutput(
            dim(indentLines(escapeControlCharactersInText(state.reason))),
          );
        }
      },
      workspace_ready: (e) => {
        writeOutput(
          `${green("✓")} Workspace ${e.created ? "created" : "opened"}: ${
            cyan(e.path)
          }`,
        );
      },
      completed: () => {},
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }

  pageReady(
    url: string,
    opened: boolean,
    dashboard = false,
    proxyUrls: readonly string[] = [],
    reach: PageReach = { exposed: false, networkUrls: [], sshHint: false },
  ): void {
    writeOutput("");
    this.urlLine(url, opened, dashboard);
    if (reach.networkUrls.length > 0) {
      writeOutput("From another machine, open:");
      for (const networkUrl of reach.networkUrls) {
        writeOutput(`  ${cyan(networkUrl)}`);
      }
    }
    if (proxyUrls.length > 0) {
      // with start's own certificate a trusted name is this server's, not a proxy's
      writeOutput(
        reach.tls === true
          ? "By name, open:"
          : "Through your proxy (it must serve HTTPS), open:",
      );
      for (const proxyUrl of proxyUrls) writeOutput(`  ${cyan(proxyUrl)}`);
    }
    if (reach.exposed) {
      writeOutput(
        `${yellow("!")} ${exposedWarning(dashboard, reach.tls === true)}`,
      );
    }
    if (reach.sshHint) writeOutput(dim(sshHint(dashboard)));
    writeOutput(dim(stopHint(dashboard)));
  }

  launchedEnd(displayName: string): void {
    writeOutput("");
    writeOutput(
      `${
        green("✓")
      } ${displayName} is running in its own window. You can close this one.`,
    );
  }

  paused(dashboard = false, idleMs?: number): void {
    writeOutput("");
    writeOutput(
      `${dim(formatTimestamp(this.now()))} ${stoppedLine(dashboard, idleMs)}`,
    );
  }

  workspaceOpened(path: string, created: boolean): void {
    writeOutput(
      `${green("✓")} Workspace ${created ? "created" : "opened"}: ${
        cyan(path)
      }`,
    );
  }

  closureHandlers(
    action: "close" | "reopen",
  ): EventHandlers<StartTaskClosureEvent> {
    return {
      completed: (e) => {
        writeOutput(
          `${green("✓")} ${action === "close" ? "Closed" : "Reopened"} ${
            bold(
              JSON.stringify(
                escapeControlCharacters(e.data.title || e.data.taskId),
              ),
            )
          } in ${bold(e.data.workspace)}.`,
        );
      },
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }

  inspection(data: StartInspection, workspaceName?: string): void {
    if (data.signedIn === "signed_in") {
      writeOutput(
        `${green("✓")} Signed in to Swamp Club${
          data.username
            ? ` as ${bold(escapeControlCharacters(data.username))}`
            : ""
        }`,
      );
    } else if (data.signedIn === "blocked") {
      writeOutput(`${yellow("!")} Swamp couldn't verify your account`);
      if (data.blockedReason) {
        writeOutput(
          dim(indentLines(escapeControlCharactersInText(data.blockedReason))),
        );
      }
    } else if (data.signedIn === "unknown") {
      writeOutput(
        `${yellow("!")} Swamp couldn't check whether you're signed in`,
      );
    } else {
      writeOutput(
        `${
          dim("•")
        } Not signed in. Run \`swamp start\` (or \`swamp auth login\`) to sign in.`,
      );
    }
    writeOutput("");
    if (data.workspaces.length === 0 && workspaceName !== undefined) {
      writeOutput(`No workspace named ${bold(workspaceName)}.`);
    } else if (data.workspaces.length === 0) {
      writeOutput(dim("No workspaces yet. Run `swamp start` to create one."));
    } else {
      writeOutput(bold("Workspaces"));
      for (const w of data.workspaces) {
        const count = w.tasks.length === 0
          ? "no tasks yet"
          : w.tasks.length === 1
          ? "1 task"
          : `${w.tasks.length} tasks`;
        writeOutput(
          `  ${bold(w.name)}  ${dim(count)}${
            w.running ? green("  open in swamp start") : ""
          }`,
        );
        writeOutput(`    ${dim(w.path)}`);
        for (const task of w.tasks) {
          writeOutput(`    • ${task.title}`);
          writeOutput(`      ${dim(task.id)}`);
          writeOutput(`      ${dim(taskDetail(task))}`);
        }
      }
    }
    writeOutput("");
    writeOutput(bold("Agents"));
    const nameWidth = maxOf(data.agents.map((a) => a.displayName.length)) ?? 0;
    for (const a of data.agents) {
      const mark = a.found ? green("✓") : dim("✗");
      const where = a.found
        ? `${a.binaryPath}${
          a.launchable ? "" : dim("  (can't be started with a task yet)")
        }`
        : dim(`not on PATH (looked for ${a.binary})`);
      writeOutput(`  ${mark} ${a.displayName.padEnd(nameWidth)} ${where}`);
    }
  }

  private urlLine(url: string, opened: boolean, dashboard: boolean): void {
    writeOutput(
      `${dim(formatTimestamp(this.now()))} ${
        pageReadyLine(opened, dashboard, bold)
      }`,
    );
    writeOutput(`  ${cyan(url)}`);
  }
}

export function exposedWarning(dashboard: boolean, tls = false): string {
  if (tls && !dashboard) {
    return "Anyone who can reach this address and has the link can open this page, which launches agents on this machine. From another machine it asks them to sign in as this machine's swamp-club account first.";
  }
  return `Anyone who can reach this address and has the link can use this page, which ${
    dashboard ? "runs this repo's workflows" : "launches agents"
  } on this machine. The link is sent unencrypted (HTTP).`;
}

export function sshHint(dashboard: boolean): string {
  return `This page opens only on this machine. To open it from yours, run \`swamp ${
    dashboard ? "dashboard" : "start"
  } --no-browser --host 0.0.0.0\`.`;
}

/** the last line once the page can be opened */
export function stopHint(dashboard: boolean): string {
  return dashboard
    ? "Press Ctrl-C to stop it. Closing this terminal leaves it running."
    : "This terminal keeps the page running. Press Ctrl-C to stop it.";
}

export function formatCreated(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${
    pad(d.getHours())
  }:${pad(d.getMinutes())}`;
}

export function taskDetail(task: StartTaskSummary): string {
  const state = task.step === "launched"
    ? `launched with ${task.harnessDisplayName ?? task.harness}`
    : task.step === "task"
    ? "not started"
    : `at the ${task.step} step`;
  const closed = task.closedAt === null
    ? ""
    : ` · closed ${formatCreated(task.closedAt)}`;
  return `created ${formatCreated(task.createdAt)} · ${state}${closed}`;
}

function indentLines(text: string): string {
  return text.split("\n").map((line) => `    ${line}`).join("\n");
}

class JsonStartRenderer implements StartRenderer {
  prepareHandlers(): EventHandlers<StartPrepareEvent> {
    return {
      signed_in_checked: () => {},
      workspace_ready: () => {},
      completed: () => {},
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }
  workspaceOpened(): void {}
  pageReady(): void {}
  launchedEnd(): void {}
  paused(): void {}
  inspection(data: StartInspection): void {
    writeOutput(JSON.stringify(data, null, 2));
  }
  closureHandlers(): EventHandlers<StartTaskClosureEvent> {
    return {
      completed: (e) => {
        writeOutput(JSON.stringify(e.data, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message, e.error.code);
      },
    };
  }
}

export function createStartRenderer(
  mode: OutputMode,
  now: () => Date = () => new Date(),
): StartRenderer {
  switch (mode) {
    case "json":
      return new JsonStartRenderer();
    case "log":
      return new LogStartRenderer(now);
  }
}

/** A wait in words, rounded to whole minutes from a minute up. */
export function idleWait(ms: number): string {
  if (ms < 1000) return "under a second";
  if (ms < 60_000) {
    const seconds = Math.floor(ms / 1000);
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export function stoppedLine(dashboard: boolean, idleMs?: number): string {
  const cause = idleMs === undefined
    ? ""
    : ` after ${idleWait(idleMs)} with no page open`;
  return dashboard
    ? `Stopped${cause}. Run \`swamp dashboard\` to open it again.`
    : `Stopped${cause}. Run \`swamp start\` to get back to your workspaces.`;
}

export function pageReadyLine(
  opened: boolean,
  dashboard: boolean,
  emphasis: (text: string) => string = (text) => text,
): string {
  if (!opened) return "Open this page in your browser to continue:";
  return dashboard
    ? `Opened ${
      emphasis("this repo's dashboard")
    } in your browser. If it didn't appear, open:`
    : `Opened ${
      emphasis("swamp start")
    } in your browser. If it didn't appear, open:`;
}
