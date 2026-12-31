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
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import type {
  LocalDatastore,
  LocalServeFacts,
  LocalServeHealth,
} from "../../domain/serve/local_serve.ts";
import type {
  LocalDownEvent,
  LocalRun,
} from "../../serve/host/local_down_runner.ts";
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
    case "starting-host":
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
    {
      kind:
        | "starting-host"
        | "auth-written"
        | "registered"
        | "resuming"
        | "up";
    }
  >,
): string {
  switch (event.kind) {
    // a login service and a detached host are stopped and logged differently, so neither is named
    case "starting-host":
      return yellow(
        "No serve host is running; starting one. It keeps running after this command ends.",
      );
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
              } and the serve host renews it while it runs.`,
            ),
          ]
          : []),
      ].join("\n");
  }
}

function runLines(runs: readonly LocalRun[]): string[] {
  return runs.map((run) => `  ${one(run.what)} ${dim(`(${one(run.id)})`)}`);
}

export function renderLocalDownEvent(
  event: LocalDownEvent,
  mode: OutputMode,
): void {
  if (mode === "json") {
    const { kind, ...rest } = event;
    console.log(JSON.stringify({ status: kind, ...rest }));
    return;
  }
  writeOutput(downText(event).join("\n"));
}

function downText(event: LocalDownEvent): string[] {
  switch (event.kind) {
    case "not-up":
      return [
        "This repo is not served by swamp serve local up; nothing to stop.",
      ];
    case "running":
      if (event.runs === null) {
        return [
          yellow(
            "The serve did not say what it is running, so work it interrupts cannot be named.",
          ),
        ];
      }
      return [
        event.waiting ? "Waiting for running work to finish:" : yellow(
          "Stopping while work runs, which has a short while to finish:",
        ),
        ...runLines(event.runs),
      ];
    case "down":
      return [
        `${green("✓")} Stopped serving ${
          bold(one(event.name))
        }; this repo's commands run here again.`,
        ...(event.finished.length > 0
          ? ["Finished first:", ...runLines(event.finished)]
          : []),
        ...(event.interrupted.length > 0
          ? [
            yellow("Interrupted:"),
            ...runLines(event.interrupted),
            "An item whose stage was cut off stays in its state, and its stage is not run again until you say which state it is really in: swamp behavior lifecycle set <item> <state>",
            dim(
              "A terminal still waiting for one of these tries to reconnect for up to two minutes, then gives up.",
            ),
          ]
          : []),
        ...(event.serviceRemoved
          ? [
            dim(
              "The serve host's login service was removed, since no other repo uses it.",
            ),
          ]
          : []),
        ...(event.hostRuns
          ? [
            dim(
              "The serve host keeps running; stop it with swamp serve host stop.",
            ),
          ]
          : []),
      ];
  }
}

export function renderLocalServeStatus(
  report: {
    readonly facts: LocalServeFacts;
    readonly folder: string;
    readonly address: string | null;
    readonly datastore: LocalDatastore | null;
  },
  health: LocalServeHealth,
  mode: OutputMode,
): void {
  const { facts, folder, address, datastore } = report;
  const reasons = health.kind === "unhealthy"
    ? health.reasons
    : health.kind === "starting"
    ? [health.reason]
    : [];
  if (mode === "json") {
    console.log(JSON.stringify(
      {
        status: health.kind,
        reasons,
        name: facts.name,
        folder,
        address,
        datastore,
        reactsTo: facts.listening?.types ?? [],
        signIn: facts.signIn,
      },
      null,
      2,
    ));
    return;
  }
  if (health.kind === "stopped") {
    writeOutput(
      "Stopped: this repo is not served. Start it with swamp serve local up.",
    );
    return;
  }
  const paint = health.kind === "healthy"
    ? green
    : health.kind === "starting"
    ? yellow
    : red;
  writeOutput([
    `${
      bold(paint(
        health.kind === "unhealthy"
          ? "Not healthy"
          : health.kind === "healthy"
          ? "Healthy"
          : "Starting",
      ))
    }: ${bold(one(facts.name ?? ""))} at ${one(address ?? "no address yet")}`,
    ...reasons.map((reason) => `  - ${one(reason)}`),
    ...(datastore === null ? [] : [
      dim(
        `Datastore: ${one(datastore.type)}${
          datastore.path === null ? "" : ` at ${one(datastore.path)}`
        }`,
      ),
    ]),
    ...(facts.declaredTypes.length > 0
      ? [
        dim(
          `Lifecycles with triggers: ${
            facts.declaredTypes.map(one).join(", ")
          }`,
        ),
      ]
      : []),
    dim(
      facts.signIn === null
        ? "Sign-in: your own, which is not renewed for you; swamp auth server-login makes a new one when it ends."
        : `Sign-in: good until ${one(facts.signIn.expiresAt)}, last renewed ${
          one(facts.signIn.createdAt)
        }, renewed while the host runs`,
    ),
  ].join("\n"));
}
