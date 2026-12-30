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
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { AttachedStartEvent } from "../../serve/host/attached_start_runner.ts";
import type { OutputMode } from "./output.ts";

const one = escapeControlCharacters;
const text = escapeControlCharactersInText;

/** json mode writes one object a line, as serve's own --json output does, with its kind as status */
export function renderAttachedStartEvent(
  event: AttachedStartEvent,
  mode: OutputMode,
): void {
  if (mode === "json") {
    console.log(JSON.stringify(jsonOf(event)));
    return;
  }
  const line = logLine(event);
  if (line !== null) writeOutput(line);
}

function jsonOf(event: AttachedStartEvent): Record<string, unknown> {
  if (event.kind === "log") return { status: "log", ...event.line };
  const { kind, ...rest } = event;
  return { status: kind, ...rest };
}

function logLine(event: AttachedStartEvent): string | null {
  switch (event.kind) {
    case "deprecated-variable":
      return yellow(event.message);
    case "starting-host":
      return yellow(
        `No serve host is running; starting one in the background. It keeps running after this command ends, until you run swamp serve host stop. Its log is ${
          one(event.logPath)
        }.`,
      );
    case "host-started":
      return dim("The serve host is listening.");
    case "waiting-host":
      return dim(
        event.why === "starting"
          ? "Waiting for the serve host to finish starting..."
          : event.why === "restarting"
          ? "The serve host is restarting; waiting for it to come back..."
          : "Waiting for the serve host to write its record...",
      );
    case "restarting-host":
      return yellow(
        `The serve host runs swamp ${
          one(event.hostVersion)
        }, older than this swamp ${
          one(event.version)
        }, and serves no workspace; restarting it with this version.`,
      );
    case "restart-interrupted":
      return yellow(
        "Interrupted while the serve host restarted for this version, so there may be no host running. Run swamp serve --via-host again to start one.",
      );
    case "host-lost":
      return yellow(
        event.why === "restart"
          ? "The serve host is restarting; waiting for it to come back..."
          : event.why === "daemon"
          ? "The serve host, run by the swamp serve host daemon, stopped; waiting for the daemon to start it again..."
          : `The serve host started in the background died; starting it again. Its log is ${
            one(event.logPath)
          }.`,
      );
    case "host-back":
      return dim("A serve host is running again.");
    case "host-version":
      return yellow(
        `The serve host runs swamp ${one(event.hostVersion)} and this is ${
          one(event.version)
        }; attaching anyway. To run this version's host, stop it with swamp serve host stop and start it again.`,
      );
    case "registered":
      return `${bold(cyan("Workspace:"))} ${bold(one(event.name))} ${
        dim(
          `(${event.alreadyRegistered ? "registered" : "newly registered"}: ${
            one(event.path)
          })`,
        )
      }`;
    case "reported":
      return `${bold(cyan("Address:"))} ${bold(one(event.address))} ${
        dim(`(${event.state ?? "not reported yet"})`)
      }\n${
        event.owned
          ? "Another swamp serve owns this workspace; this one changes nothing and exits."
          : "This workspace runs without an owner, as a resume left it; this swamp serve changes nothing and exits."
      }`;
    case "owning":
      return event.takeover
        ? `The terminal that owned ${
          one(event.name)
        } is gone; this swamp serve owns it now.`
        : dim(`Starting ${one(event.name)} on the serve host...`);
    case "log":
      return `${dim(one(event.line.level))} ${text(event.line.message)}`;
    case "log-skipped":
      return dim(
        `(${event.count} line${
          event.count === 1 ? "" : "s"
        } of the workspace's log could not be read)`,
      );
    case "waiting":
      return dim(
        event.state === null
          ? "Waiting for the serve host to report on the workspace..."
          : `The workspace is ${event.state}${
            event.reason === null ? "" : `: ${text(event.reason)}`
          }`,
      );
    case "approval":
      return yellow(
        `${
          one(event.name)
        } needs an OAuth approval before it can start. Visit ${
          one(event.url)
        } and check that the code is ${
          bold(one(event.userCode))
        }. It expires at ${one(event.expiresAt)}.`,
      );
    case "backoff":
      return yellow(
        `The workspace's serve exited, and the host starts it again shortly${
          event.reason === null ? "" : `: ${text(event.reason)}`
        }`,
      );
    case "ready":
      return `${bold(cyan("Address:"))} ${bold(one(event.address))} ${
        green("(ready)")
      }\n${dim("Press Ctrl-C to stop the workspace.")}`;
    case "replaced":
      return `The record of ${one(event.name)} was changed by someone else (${
        event.wanted ?? "removed"
      }), so this swamp serve leaves it as it is and exits.`;
    case "stopping":
      return dim(`Stopping ${one(event.name)}...`);
    case "stopped":
      switch (event.why) {
        case "stopped":
          return `${green("Stopped")} ${one(event.name)}.`;
        case "replaced":
          return `The record of ${
            one(event.name)
          } was changed by someone else, so it is left as it is.`;
        case "host-gone":
          return red(
            `The serve host went away, so ${one(event.name)} no longer runs.`,
          );
        case "unreadable":
          return yellow(
            `The status of ${
              one(event.name)
            } cannot be read, so it is left to the host, which stops it once no owner holds it.`,
          );
      }
  }
}
