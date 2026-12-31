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
import type { LocalServeMark } from "../../domain/serve/local_serve.ts";
import type { HostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";

export const LOCAL_DOWN_COMMAND = "swamp serve local down";
/** the host's stop grace, and time to write the status */
const STOP_WAIT_MS = 120_000;
const POLL_MS = 500;

export interface LocalRun {
  readonly id: string;
  /** a workflow's name, or a behavior's and its method */
  readonly what: string;
}

export interface LocalDownDeps {
  /** the ids of those that completed, read once their serve has stopped */
  readonly completed: (
    ids: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  readonly name: () => Promise<string | null>;
  readonly mark: (name: string) => Promise<LocalServeMark | null>;
  readonly wanted: (name: string) => Promise<HostedWorkspace | null>;
  readonly hostRecord: () => Promise<HostRecordView>;
  /** null when the serve does not answer */
  readonly runs: (name: string) => Promise<readonly LocalRun[] | null>;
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
    /** null when the serve could not be asked */
    readonly runs: readonly LocalRun[] | null;
    readonly waiting: boolean;
  }
  | {
    readonly kind: "down";
    readonly name: string;
    readonly interrupted: readonly LocalRun[];
    /** ran when the stop began and still completed */
    readonly finished: readonly LocalRun[];
    readonly serviceRemoved: boolean;
    readonly hostRuns: boolean;
  };

/** the mark goes last, so until the serve has stopped this repo's commands never write beside it */
export async function* runLocalDown(
  deps: LocalDownDeps,
  options: { readonly wait: boolean },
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
  let interrupted: readonly LocalRun[] = [];
  let finished: readonly LocalRun[] = [];
  if (active && address === null) {
    await deps.suspendOffline(name);
  } else if (active && address !== null) {
    let runs = await deps.runs(name);
    if (runs === null || runs.length > 0) {
      yield { kind: "running", name, runs, waiting: options.wait };
    }
    while (options.wait && runs !== null && runs.length > 0) {
      await deps.sleep(POLL_MS);
      runs = await deps.runs(name);
    }
    await deps.suspend(address, name);
    await waitStopped(name, deps);
    if (runs !== null && runs.length > 0) {
      const completed = await deps.completed(runs.map((run) => run.id));
      finished = runs.filter((run) => completed.has(run.id));
      interrupted = runs.filter((run) => !completed.has(run.id));
    }
  }
  let serviceRemoved = false;
  if (mark.installedService && !await deps.keepService(name)) {
    await deps.removeService();
    serviceRemoved = true;
  }
  await deps.removeMark(name);
  yield {
    kind: "down",
    name,
    interrupted,
    finished,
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
      (status.wanted !== "active" && status.state === "stopped")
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
