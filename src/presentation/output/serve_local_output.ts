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
  LocalHostLasts,
  LocalInterruptedRun,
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

const HOST_LASTS_TEXT: Readonly<Record<LocalHostLasts, string>> = {
  "survives-restart":
    "The serve host runs as a login service of your user, so it comes back after a restart.",
  "while-signed-in":
    "The serve host runs as a login service of your user. It starts when you sign in and stops when you sign out. To keep it running, turn on lingering: loginctl enable-linger",
  "until-restart":
    "The serve host runs as a background process, so it does not come back after a restart. Run swamp serve local up again then.",
};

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
        ...(event.hostLasts !== null
          ? [dim(HOST_LASTS_TEXT[event.hostLasts])]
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
        ...(event.problems.length > 0
          ? [
            yellow(
              "It needs attention. Once fixed, check with swamp serve local status:",
            ),
            ...event.problems.map((problem) => yellow(`  - ${one(problem)}`)),
          ]
          : []),
      ].join("\n");
  }
}

function runLines(runs: readonly LocalRun[]): string[] {
  return runs.map((run) => {
    const at = run.steps.length === 0
      ? ""
      : `, at ${run.steps.map(one).join(", ")}`;
    return `  ${one(run.what)}${at} ${dim(`(${one(run.id)})`)}`;
  });
}

const INTERRUPTED_SHOWN = 10;

function interruptedLines(
  runs: readonly LocalInterruptedRun[],
  /** null when this repo's commands run here */
  address: string | null,
  served = false,
): string[] {
  if (runs.length === 0) return [];
  const more = runs.length - INTERRUPTED_SHOWN;
  return [
    yellow("Interrupted:"),
    ...runs.slice(0, INTERRUPTED_SHOWN).map((run) =>
      `  ${one(run.what)} ${dim(`(${one(run.id)})`)}: ${
        nextOf(run, address, served)
      }`
    ),
    ...(more > 0 ? [`  and ${more} more: --json lists them all`] : []),
  ];
}

function nextOf(
  run: LocalInterruptedRun,
  address: string | null,
  served: boolean,
): string {
  switch (run.next) {
    case "continues":
      return served
        ? "its serve goes on with it"
        : "the next swamp serve local up goes on with it";
    case "recover": {
      const steps = run.unguarded.map(one).join(", ");
      const why = steps === "" ? "" : `, since ${steps} has no guard`;
      return `not continued by itself${why}. Decide with swamp workflow recover ${
        one(run.name)
      } --run ${one(run.id)}${
        address === null ? "" : ` --server ${one(address)}`
      }`;
    }
    case "set-state":
      return `its move was cut off. See what it did, then say where it is with swamp behavior lifecycle set ${
        one(run.name)
      } <state>`;
    case "run-again":
      return "not continued by itself. Run it again if you still need it";
  }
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

function waitingLine(waitedMs: number): string {
  const seconds = Math.round(waitedMs / 1000);
  if (seconds === 0) return "Waiting for running work to finish:";
  const waited = seconds < 60
    ? `${seconds} s`
    : `${Math.floor(seconds / 60)} min`;
  return `Still waiting after ${waited} for running work to finish:`;
}

function downText(event: LocalDownEvent): string[] {
  switch (event.kind) {
    case "not-up":
      return [
        "This repo is not served by swamp serve local up; nothing to stop.",
      ];
    case "running":
      return [
        event.waiting ? waitingLine(event.waitedMs) : yellow(
          "Stopping while work runs, which has a short while to finish:",
        ),
        ...runLines(event.runs),
        ...(event.waiting
          ? [
            dim(
              "Ctrl-C leaves the repo served. To cut the work off, use swamp serve local down --force.",
            ),
          ]
          : []),
      ];
    case "down":
      return [
        `${green("✓")} Stopped serving ${
          bold(one(event.name))
        }; this repo's commands run here again.`,
        ...event.ended.map((run) =>
          `  ${one(run.what)} ${dim(`(${one(run.id)})`)} ${
            run.outcome === "completed" ? "finished first" : run.outcome
          }`
        ),
        ...interruptedLines(event.interrupted, null),
        ...(event.interrupted.length > 0
          ? [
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
    readonly interrupted: readonly LocalInterruptedRun[];
  },
  health: LocalServeHealth,
  mode: OutputMode,
): void {
  const { facts, folder, address, datastore, interrupted } = report;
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
        interrupted,
      },
      null,
      2,
    ));
    return;
  }
  if (health.kind === "stopped") {
    writeOutput([
      "Stopped: this repo is not served. Start it with swamp serve local up.",
      ...interruptedLines(interrupted, null),
    ].join("\n"));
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
    ...interruptedLines(interrupted, address, facts.hostLive),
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
