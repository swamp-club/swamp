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

import { bold, cyan, dim, green, yellow } from "@std/fmt/colors";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type { LocalUpEvent } from "../../serve/host/local_up_runner.ts";
import type { OutputMode } from "./output.ts";
import { renderAttachedStartEvent } from "./serve_attach_output.ts";

const one = escapeControlCharacters;

/** json mode writes one object a line, with its kind as status */
export function renderLocalUpEvent(
  event: LocalUpEvent,
  mode: OutputMode,
): void {
  switch (event.kind) {
    case "auth-written":
    case "registered":
    case "resuming":
    case "up":
      if (mode === "json") {
        const { kind, ...rest } = event;
        console.log(JSON.stringify({ status: kind, ...rest }));
        return;
      }
      writeOutput(logText(event));
      return;
    default:
      renderAttachedStartEvent(event, mode);
  }
}

function logText(
  event: Extract<
    LocalUpEvent,
    { kind: "auth-written" | "registered" | "resuming" | "up" }
  >,
): string {
  switch (event.kind) {
    case "auth-written":
      return yellow(
        `Wrote ${one(event.folder)}/.swamp/serve.yaml: token sign-in, with ${
          one(event.username)
        } as admin. A plain swamp serve here asks for sign-in from now on, and swamp serve local down leaves the file.`,
      );
    case "registered":
      return `${bold(cyan("Workspace:"))} ${bold(one(event.name))} ${
        dim(`(newly registered: ${one(event.folder)})`)
      }`;
    case "resuming":
      return dim(`Starting the serve of ${one(event.name)}...`);
    case "up":
      return [
        `${green("✓")} ${
          event.alreadyRunning ? "Already serving" : "Serving"
        } ${bold(one(event.name))} at ${bold(one(event.address))}`,
        ...(event.installedService
          ? [
            dim(
              "The serve host runs as a login service of your user, so it comes back after a restart.",
            ),
          ]
          : []),
        ...(event.signInExpiresAt !== null
          ? [
            dim(
              `Your sign-in is good until ${
                one(event.signInExpiresAt)
              } and is renewed before then.`,
            ),
          ]
          : []),
      ].join("\n");
  }
}
