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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  type HostRecordView,
  type HostVerdict,
  hostVerdict,
} from "../../domain/serve/attached_start.ts";
import { DETACHED_START_WAIT_MS } from "../../domain/serve/detached_host.ts";
import type { HostStopReason } from "../../domain/serve/host_record.ts";
import { isNewerCalVer } from "../../domain/update/calver.ts";
import { HOST_LOCK_RETRY_MS } from "../../infrastructure/persistence/host_state_lock.ts";
import type { DetachedStartOutcome } from "./detached_host_launcher.ts";
import type { HostStopOutcome } from "./host_stop.ts";

export const HOST_START_WAIT_MS = 30_000;
export const ATTACH_POLL_MS = 250;

export interface HostFinderDeps {
  /** the command its messages tell the user to run again */
  readonly command: string;
  readonly stateDir: string;
  readonly version: string;
  readonly readHostRecord: () => Promise<HostRecordView>;
  /** one tryLock of .host-lock, released at once; true while another process holds it */
  readonly probeHostLock: () => Promise<boolean>;
  /** throws, with the way off it, when host.yaml sets root:, whose host takes no attached repo */
  readonly refuseHostRoot: () => Promise<void>;
  /** nothing would reap a detached host started by an init process */
  readonly pidOne: boolean;
  /** the shell signs in with SWAMP_API_KEY, which a detached host is never given */
  readonly bareApiKey: boolean;
  /** throws when the SWAMP_API_KEY_FILE a detached host would be given cannot be read */
  readonly checkHostKeyFile: () => void;
  /** whether the file a host process was started from has since been replaced */
  readonly executableReplaced: (pid: number) => boolean;
  /** starts swamp serve host detached and waits until a host listens */
  readonly startDetachedHost: () => Promise<DetachedStartOutcome>;
  /** names of workspaces other than host-root whose wanted file reads active or cannot be read */
  readonly activeWorkspacesBesideRoot: () => Promise<readonly string[]>;
  /** asks the host of expectPid to stop and waits for its drain; another live host is reported as changed */
  readonly stopHost: (
    reason: HostStopReason,
    expectPid: number,
  ) => Promise<HostStopOutcome>;
  /** where a detached host's stdout and stderr go */
  readonly hostLogPath: string;
  readonly readHostLogTail: () => Promise<readonly string[]>;
  /** rejects once `signal` aborts */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => Date;
  /** Ctrl-C */
  readonly signal: AbortSignal;
}

export type HostFinderEvent =
  /** a detached host keeps running after this command ends, Ctrl-C included */
  | { readonly kind: "starting-host"; readonly logPath: string }
  | { readonly kind: "host-started" }
  | {
    readonly kind: "waiting-host";
    readonly why: "starting" | "no-record-yet" | "restarting";
  }
  /** an older, idle, detached host is stopped and one of this version started */
  | {
    readonly kind: "restarting-host";
    readonly hostVersion: string;
    readonly version: string;
  }
  /** interrupted between the upgrade's stop and its start: no host runs */
  | { readonly kind: "restart-interrupted" }
  | {
    readonly kind: "host-version";
    readonly hostVersion: string;
    readonly version: string;
  };

/** the address of a live host, started detached when none runs */
export async function* findHost(
  deps: HostFinderDeps,
  /** when a record stopped for a restart was first seen, by a caller that already waited on it */
  restartSeenSince: number | null = null,
): AsyncGenerator<HostFinderEvent, string> {
  const started = deps.now().getTime();
  let announced: string | null = null;
  let launched = false;
  let restartSeenAt = restartSeenSince;
  while (true) {
    const record = await deps.readHostRecord();
    const now = deps.now().getTime();
    const starting = record.kind === "found" &&
      record.liveness === "live" && record.record.state === "starting";
    const elapsed = now - started;
    const waitedEnough = elapsed >=
      (starting ? HOST_START_WAIT_MS : HOST_LOCK_RETRY_MS);
    const live = record.kind === "found" && record.liveness === "live";
    const hostReplaced = live && deps.executableReplaced(record.record.pid);
    const stoppedForRestart = record.kind === "found" && !live &&
      record.record.stopReason === "restart";
    restartSeenAt = stoppedForRestart ? restartSeenAt ?? now : null;
    // the wanted files are read only for a host that could be restarted, and never after a start of its own
    const upgradeIdle = !launched && !deps.bareApiKey && live &&
        record.record.state === "listening" &&
        record.record.startedBy === "detached" &&
        isNewerCalVer(deps.version, record.record.version)
      ? (await deps.activeWorkspacesBesideRoot()).length === 0
      : undefined;
    const input = {
      record,
      waitedEnough,
      version: deps.version,
      pidOne: deps.pidOne,
      bareApiKey: deps.bareApiKey,
      hostReplaced,
      upgradeIdle,
      // a restart writes its stopped record moments before the next host starts, so an older one was abandoned
      restartSeenForMs: restartSeenAt === null ? 0 : Math.max(
        now - restartSeenAt,
        record.kind === "found" && record.writtenAt !== undefined
          ? now - record.writtenAt
          : 0,
      ),
    };
    let verdict = hostVerdict(input);
    if (verdict.kind === "probe-lock") {
      verdict = hostVerdict({
        ...input,
        hostLockHeld: await deps.probeHostLock(),
      });
    }
    switch (verdict.kind) {
      case "attach":
        if (verdict.otherVersion !== null) {
          yield {
            kind: "host-version",
            hostVersion: verdict.otherVersion,
            version: deps.version,
          };
        }
        return verdict.address;
      case "wait":
        if (announced !== verdict.why) {
          announced = verdict.why;
          yield { kind: "waiting-host", why: verdict.why };
        }
        await deps.sleep(ATTACH_POLL_MS, deps.signal);
        continue;
      case "start":
        // the host it started listened and is already gone
        if (launched) {
          throw hostStartFailed(
            "gone",
            await deps.readHostLogTail(),
            deps.hostLogPath,
          );
        }
        // before a host that would only be refused is left running in the background
        await deps.refuseHostRoot();
        launched = true;
        yield* startHost(deps);
        continue;
      case "restart": {
        await deps.refuseHostRoot();
        // refused here, before the running host is stopped
        deps.checkHostKeyFile();
        yield {
          kind: "restarting-host",
          hostVersion: verdict.hostVersion,
          version: deps.version,
        };
        try {
          const pid = record.kind === "found" ? record.record.pid : 0;
          // another host is up since the verdict: judge that one instead
          if (await stopForRestart(deps, pid) === "changed") continue;
          launched = true;
          // straight to the start: hostVerdict would read this restart as another's and wait
          yield* startHost(deps);
        } catch (error) {
          if (deps.signal.aborted && error === deps.signal.reason) {
            yield { kind: "restart-interrupted" };
          }
          throw error;
        }
        continue;
      }
      case "refuse":
        throw await foundHostRefusal(deps, verdict.why, verdict.detail);
      case "probe-lock":
        throw new Error("the host lock was probed and still asked for");
    }
  }
}

/** a live host without attached-start sets root:, unless host.yaml says otherwise by now */
async function foundHostRefusal(
  deps: HostFinderDeps,
  why: Extract<HostVerdict, { kind: "refuse" }>["why"],
  detail: string | null,
): Promise<UserError> {
  if (why === "old" && detail !== null) await deps.refuseHostRoot();
  return hostRefusal(why, detail, deps.stateDir, deps.command);
}

async function stopForRestart(
  deps: HostFinderDeps,
  pid: number,
): Promise<"stopped" | "changed"> {
  const outcome = await deps.stopHost("restart", pid);
  switch (outcome.kind) {
    case "stopped":
      if (outcome.stopReason === "stop") {
        throw new UserError(
          `The serve host (pid ${outcome.pid}) was stopped while ${deps.command} restarted it, so no host was started. Run ${deps.command} again to start one.`,
        );
      }
      return "stopped";
    case "exited":
    case "not-running":
      return "stopped";
    case "changed":
      return "changed";
    case "still-draining":
      throw new UserError(
        `The serve host (pid ${outcome.pid}) was asked to restart for this swamp's version and is still draining. Wait with swamp serve host status, then run ${deps.command} again.`,
      );
    case "daemon-run":
      throw new UserError(
        `The serve host (pid ${outcome.pid}) is run by the swamp serve host daemon, so ${deps.command} does not restart it. ${HOST_STOP_HELP}.`,
      );
    case "unreadable":
      throw hostRefusal(
        "unreadable",
        outcome.reason,
        deps.stateDir,
        deps.command,
      );
    case "request-failed":
      throw markErrorPaths(
        new UserError(
          `The serve host (pid ${outcome.pid}) could not be asked to restart for this swamp's version: ${outcome.reason}. ${HOST_STOP_HELP}.`,
        ),
        [deps.stateDir],
      );
  }
}

/** one detached start, its key file checked first so a bad one is reported here, not at the bottom of host.log */
async function* startHost(
  deps: HostFinderDeps,
): AsyncGenerator<HostFinderEvent> {
  deps.checkHostKeyFile();
  yield { kind: "starting-host", logPath: deps.hostLogPath };
  const outcome = await deps.startDetachedHost();
  if (outcome.kind === "refuse") {
    throw await foundHostRefusal(deps, outcome.why, outcome.detail);
  }
  if (outcome.kind === "unstarted") {
    throw markErrorPaths(
      new UserError(
        `The serve host could not be started in the background: ${outcome.reason}. Run swamp serve host to start one, then run ${deps.command} again.`,
      ),
      [deps.hostLogPath],
    );
  }
  if (outcome.kind === "fail") {
    throw hostStartFailed(outcome.why, outcome.logTail, deps.hostLogPath);
  }
  yield { kind: "host-started" };
}

const HOST_STOP_HELP =
  "Stop it from its own terminal with Ctrl-C or with swamp serve host stop, or, if a daemon runs it, with swamp serve host daemon disable, adding --user if it was enabled with --user. Then start it again with this swamp";

function hostStartFailed(
  why: "exited" | "timeout" | "gone",
  logTail: readonly string[],
  logPath: string,
): UserError {
  const what = why === "exited"
    ? "exited before it listened."
    : why === "gone"
    ? "listened, then stopped before this workspace could attach."
    : `did not listen within ${
      DETACHED_START_WAIT_MS / 1000
    } s. It may still be starting: check it with swamp serve host status, and stop it with swamp serve host stop.`;
  const tail = logTail.length === 0
    ? ` Its log ${logPath} is empty or missing; a missing log means its log relay could not create it.`
    : ` The end of its log, ${logPath}:\n${
      logTail.map((line) => `  ${line}`).join("\n")
    }`;
  return markErrorPaths(
    new UserError(`The serve host started in the background ${what}${tail}`),
    [logPath],
  );
}

export function hostRefusal(
  why: Extract<HostVerdict, { kind: "refuse" }>["why"],
  detail: string | null,
  stateDir: string,
  command: string,
): UserError {
  switch (why) {
    case "pid-one":
      return new UserError(
        `No serve host is running, and swamp is running as PID 1, where nothing would reap a host started in the background. Run swamp serve host as the container's entrypoint, then run ${command} in it.`,
      );
    case "api-key":
      return new UserError(
        "No serve host is running, and a serve host started in the background can't take SWAMP_API_KEY, which holds the key itself. Put the key in a file and set SWAMP_API_KEY_FILE to it, or unset SWAMP_API_KEY and run swamp auth login.",
      );
    case "replaced":
      return new UserError(
        `The serve host (pid ${detail}) runs a swamp binary that has since been replaced, as an update does, so it can start no workspace. Run swamp serve host stop, then run ${command} again to start a host with this swamp.`,
      );
    case "old":
      return detail === null
        ? markErrorPaths(
          new UserError(
            `A serve host holds ${stateDir} but writes no host record, so it runs an older swamp or could not write one. Stop it with Ctrl-C in its own terminal and start it again with this swamp. If a daemon runs it, run swamp serve host daemon enable again instead, adding --user if it was enabled with --user.`,
          ),
          [stateDir],
        )
        : markErrorPaths(
          new UserError(
            `The serve host running on ${stateDir} (version ${detail}) cannot attach a repo: it runs an older swamp, or it was started while host.yaml set root:. ${HOST_STOP_HELP}.`,
          ),
          [stateDir],
        );
    case "stopping":
      return new UserError(
        `The serve host is stopping. Start it again with swamp serve host once it has stopped, then run ${command} again.`,
      );
    case "still-starting":
      return new UserError(
        `The serve host has been starting for over ${
          HOST_START_WAIT_MS / 1000
        } s. Check its output, then run ${command} again.`,
      );
    case "unreadable":
      return markErrorPaths(
        new UserError(
          `The host record in ${stateDir} cannot be read, so swamp cannot tell whether a host runs: ${detail}.`,
        ),
        [stateDir],
      );
  }
}
