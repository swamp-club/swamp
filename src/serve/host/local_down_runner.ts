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

import { UserError } from "../../domain/errors.ts";
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import type { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import type {
  LocalInterruptedRun,
  LocalServeMark,
} from "../../domain/serve/local_serve.ts";
import type { HostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";

export const LOCAL_DOWN_COMMAND = "swamp serve local down";
/** the host's stop grace, and time to write the status */
const STOP_WAIT_MS = 120_000;
const POLL_MS = 500;
/** how often the waiting looks for work that came or went */
const LOOK_MS = 5_000;
/** and how long it is silent at most */
const REPORT_MS = 60_000;

export interface LocalRun {
  readonly id: string;
  /** a workflow's name, or a behavior's and its method */
  readonly what: string;
  /** a workflow's steps in progress, as job/step */
  readonly steps: readonly string[];
}

/** how a run ended that was not cut off */
export type LocalRunOutcome = "completed" | "failed" | "cancelled";

export interface LocalDownDeps {
  readonly name: () => Promise<string | null>;
  readonly mark: (name: string) => Promise<LocalServeMark | null>;
  readonly wanted: (name: string) => Promise<HostedWorkspace | null>;
  readonly hostRecord: () => Promise<HostRecordView>;
  readonly running: () => Promise<boolean>;
  readonly runs: () => Promise<readonly LocalRun[]>;
  /** those that ended, by id */
  readonly outcomes: (
    ids: readonly string[],
  ) => Promise<ReadonlyMap<string, LocalRunOutcome>>;
  /** every run that was cut off, also before this down */
  readonly interrupted: () => Promise<readonly LocalInterruptedRun[]>;
  /** through the running root */
  readonly suspend: (address: string, name: string) => Promise<void>;
  /** no host runs, so the wanted file is changed under the host's lock */
  readonly suspendOffline: (name: string) => Promise<void>;
  readonly status: (name: string) => Promise<HostedWorkspaceStatus | null>;
  readonly removeMark: (name: string) => Promise<void>;
  /** hands an installed service to another repo that still needs it; false when none does */
  readonly keepService: (name: string) => Promise<boolean>;
  readonly removeService: () => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export type LocalDownEvent =
  | { readonly kind: "not-up"; readonly name: string | null }
  | {
    readonly kind: "running";
    readonly name: string;
    readonly runs: readonly LocalRun[];
    readonly waiting: boolean;
    readonly waitedMs: number;
  }
  | {
    readonly kind: "down";
    readonly name: string;
    readonly interrupted: readonly LocalInterruptedRun[];
    /** ran when the stop began and ended by themselves */
    readonly ended: readonly (Omit<LocalRun, "steps"> & {
      readonly outcome: LocalRunOutcome;
    })[];
    readonly serviceRemoved: boolean;
    readonly hostRuns: boolean;
  };

/** says what it waits for at first, when that changes, and at least every REPORT_MS */
async function* waitForWork(
  name: string,
  deps: LocalDownDeps,
): AsyncGenerator<LocalDownEvent> {
  const start = deps.now();
  let shown = "";
  let lookAt = start;
  let reportAt = start;
  while (await deps.running()) {
    const now = deps.now();
    if (now >= lookAt) {
      const runs = await deps.runs();
      const ids = runs.map((run) => run.id).toSorted().join(" ");
      if (runs.length > 0 && (ids !== shown || now >= reportAt)) {
        yield {
          kind: "running",
          name,
          runs,
          waiting: true,
          waitedMs: now - start,
        };
        shown = ids;
        reportAt = now + REPORT_MS;
      }
      // work that ended between the two looks is no answer yet
      lookAt = runs.length > 0 ? now + LOOK_MS : now;
    }
    await deps.sleep(POLL_MS);
  }
}

/** the mark goes last, so until the serve has stopped this repo's commands never write beside it */
export async function* runLocalDown(
  deps: LocalDownDeps,
  options: {
    readonly force: boolean;
    /** leaves the login service, which another up or the user installed */
    readonly leaveService?: boolean;
  },
): AsyncGenerator<LocalDownEvent> {
  const name = await deps.name();
  const mark = name === null ? null : await deps.mark(name);
  if (name === null || mark === null) {
    yield { kind: "not-up", name };
    return;
  }
  const record = await deps.hostRecord();
  const address = record.kind === "found" && record.liveness === "live"
    ? record.record.address
    : null;
  const active = (await deps.wanted(name))?.wanted === "active";
  let interrupted: readonly LocalInterruptedRun[] = [];
  const ended: (Omit<LocalRun, "steps"> & { outcome: LocalRunOutcome })[] = [];
  if (active && address === null) {
    await deps.suspendOffline(name);
    // what the host's end cut off, which nobody has been told of
    interrupted = (await deps.interrupted()).filter((run) =>
      run.next !== "run-again"
    );
  } else if (active && address !== null) {
    if (options.force) {
      const runs = await deps.runs();
      if (runs.length > 0) {
        yield { kind: "running", name, runs, waiting: false, waitedMs: 0 };
      }
    } else yield* waitForWork(name, deps);
    const earlier = new Set((await deps.interrupted()).map((run) => run.id));
    const runs = await deps.runs();
    await deps.suspend(address, name);
    await waitStopped(name, deps);
    const outcomes = await deps.outcomes(runs.map((run) => run.id));
    for (const { id, what } of runs) {
      const outcome = outcomes.get(id);
      if (outcome !== undefined) ended.push({ id, what, outcome });
    }
    // read afterwards, so a run that began just before the stop is named too
    interrupted = (await deps.interrupted()).filter((run) =>
      !earlier.has(run.id)
    );
  }
  let serviceRemoved = false;
  if (
    mark.installedService && !await deps.keepService(name) &&
    options.leaveService !== true
  ) {
    await deps.removeService();
    serviceRemoved = true;
  }
  await deps.removeMark(name);
  yield {
    kind: "down",
    name,
    interrupted,
    ended,
    serviceRemoved,
    hostRuns: address !== null && !serviceRemoved,
  };
}

async function waitStopped(name: string, deps: LocalDownDeps): Promise<void> {
  const until = deps.now() + STOP_WAIT_MS;
  while (true) {
    const status = await deps.status(name);
    if (
      status === null ||
      // one the host gave up on has no process, and a suspend leaves it failed
      (status.wanted !== "active" &&
        (status.state === "stopped" || status.state === "failed"))
    ) return;
    const record = await deps.hostRecord();
    // a host that is gone took its serves with it
    if (record.kind !== "found" || record.liveness !== "live") return;
    if (deps.now() >= until) {
      throw new UserError(
        `The serve of ${name} is still finishing its work after ${
          STOP_WAIT_MS / 1000
        } s. It stops when that ends; run ${LOCAL_DOWN_COMMAND} again to finish.`,
      );
    }
    await deps.sleep(POLL_MS);
  }
}
