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

import type { AuthMode } from "../../domain/access/serve_auth_config.ts";
import { UserError } from "../../domain/errors.ts";
import {
  DEFAULT_MANAGED_SERVE_POLICY,
  ManagedServe,
  type ManagedServeAction,
  type ManagedServeEvent,
  type ManagedServePolicy,
  type ObservedServeState,
  parseManagedServePolicy,
  SAFE_RESTART_EXIT_CODE,
  type ServeId,
  serveIdKey,
  type WantedServeState,
} from "../../domain/serve/managed_serve.ts";
import type { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";
import {
  MAX_GRANT_LIFETIME_MS,
  type PendingGrant,
} from "../../domain/serve/pending_grant.ts";
import type { WorkspaceRefusal } from "../../domain/serve/workspace_refusal.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { ListenedServe } from "../listening_line.ts";
import type {
  ServeChild,
  ServeChildExit,
  ServeChildSpec,
  ServeProcessPort,
} from "./serve_process.ts";

const logger = getSwampLogger(["serve", "host", "supervisor"]);

export const DEFAULT_READY_TIMEOUT_MS = 120_000;
// must exceed a default serve shutdown, drain timeout included
export const DEFAULT_STOP_GRACE_MS = 120_000;
// each report writes a status file, which wakes a rescan of every workspace
export const REPO_REPORT_INTERVAL_MS = 5_000;

// past a grant's expiry, so the serve can say itself that the code ran out
export const GRANT_EXIT_GRACE_MS = 15_000;

export interface SupervisorClock {
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
}

const SYSTEM_CLOCK: SupervisorClock = {
  now: () => Date.now(),
  setTimer(fn, ms) {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
};

/** null admits the child; a refusal stops it and holds it until wanted running */
export type ServeAdmission = (
  spec: ServeChildSpec,
  listened: ListenedServe,
) => WorkspaceRefusal | null;

export interface ServeSupervisorOptions {
  readonly processPort: ServeProcessPort;
  readonly admit?: ServeAdmission;
  readonly clock?: SupervisorClock;
  readonly policy?: ManagedServePolicy;
  readonly readyTimeoutMs?: number;
  readonly stopGraceMs?: number;
  /** called inside the event that changed the status; it must not block */
  readonly onStatus?: (status: ServeStatus) => void;
}

/** how a serve's repo is set up, as its child last said */
export interface ServeRepoReport {
  readonly facts: HostedRepoFacts;
  /** the folder the child ran in */
  readonly repoDir: string;
  /** epoch ms the host took it */
  readonly at: number;
}

export interface ServeStatus {
  readonly id: ServeId;
  readonly wanted: WantedServeState;
  readonly observed: ObservedServeState;
  /** set only while the serve is ready */
  readonly port: number | null;
  /** what its last child to listen in this folder reported, kept once that child exits */
  readonly authMode: AuthMode | null;
  /** what its last child to report from this folder said, kept once that child exits */
  readonly repo: ServeRepoReport | null;
  /** why admission stopped the serve; cleared when it is wanted running */
  readonly refusal: WorkspaceRefusal | null;
  readonly crashCount: number;
  /** spawns after an exit the host did not ask for, over the host's lifetime */
  readonly restarts: number;
  readonly lastExit: ServeChildExit | null;
  /** epoch ms of lastExit */
  readonly lastExitAt: number | null;
  /** epoch ms the serve became ready; set only while it is */
  readonly readyAt: number | null;
  /** epoch ms of the next spawn; set only in backoff */
  readonly retryAt: number | null;
  /** the OAuth approval it waits on; set only while it is starting */
  readonly grant: PendingGrant | null;
}

export interface ServeSupervisor {
  add(spec: ServeChildSpec, wanted?: WantedServeState): void;
  setWanted(id: ServeId, wanted: WantedServeState): void;
  resume(id: ServeId): void;
  /** the next spawn runs with `spec`; a live child is left running */
  setSpec(spec: ServeChildSpec): void;
  lookup(id: ServeId): ServeStatus | undefined;
  /** settles once the serve has no live child */
  whenStopped(id: ServeId): Promise<void>;
  /** returns how many ready children were asked */
  reload(): number;
  /** stops every child through its drain path; changes no wanted state */
  shutdown(): Promise<void>;
}

interface LiveChild {
  readonly handle: ServeChild;
  readonly repoDir: string;
  port: number | null;
  terminating: boolean;
  /** a stop the caller asked for; any other exit is logged as a crash */
  requested: boolean;
  repoFacts: HostedRepoFacts | null;
  /** the latest report since the last one taken, while cancelRepoWait is set */
  repoWaiting: HostedRepoFacts | null;
  cancelRepoWait: (() => void) | null;
  grant: PendingGrant | null;
}

interface Entry {
  spec: ServeChildSpec;
  serve: ManagedServe;
  child: LiveChild | null;
  lastExit: ServeChildExit | null;
  lastExitAt: number | null;
  readyAt: number | null;
  reportedAuth: { readonly mode: AuthMode; readonly repoDir: string } | null;
  reportedRepo: ServeRepoReport | null;
  refusal: WorkspaceRefusal | null;
  cancelRetry: (() => void) | null;
  /** the ready deadline, then the kill escalation, of the live child */
  cancelStopTimer: (() => void) | null;
  restarts: number;
  /** the last child exited without being asked to, so the next spawn is a restart */
  unrequestedExit: boolean;
  stoppedWaiters: (() => void)[];
  notified: string | null;
}

export function createServeSupervisor(
  options: ServeSupervisorOptions,
): ServeSupervisor {
  const { processPort, admit, onStatus } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const policy = parseManagedServePolicy(
    options.policy ?? DEFAULT_MANAGED_SERVE_POLICY,
  );
  const readyTimeoutMs = positiveWhole(
    "readyTimeoutMs",
    options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
  );
  const stopGraceMs = positiveWhole(
    "stopGraceMs",
    options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
  );
  const entries = new Map<string, Entry>();
  const pending = new Set<Promise<void>>();
  let closing = false;
  let shutdownDone: Promise<void> | undefined;

  const track = (work: Promise<void>) => {
    const settled = work.catch((error) => {
      logger.error("Serve supervisor handler failed: {error}", { error });
    }).finally(() => pending.delete(settled));
    pending.add(settled);
  };

  const entryOf = (id: ServeId): Entry => {
    const entry = entries.get(serveIdKey(id));
    if (entry === undefined) {
      throw new UserError(`No serve ${serveIdKey(id)} is supervised.`);
    }
    return entry;
  };

  const refuseWhenClosing = () => {
    if (closing) throw new UserError("The serve supervisor is shutting down.");
  };

  // step and every action are synchronous, so events for one serve never
  // interleave even though they arrive from separate promises
  const apply = (entry: Entry, event: ManagedServeEvent) => {
    const { next, action } = entry.serve.step(event, clock.now());
    entry.serve = next;
    carryOut(entry, action);
    settle(entry);
  };

  // a name can be given another repo, which an earlier report is not about
  const reportedHere = <T extends { readonly repoDir: string }>(
    report: T | null,
    { child, spec }: Entry,
  ): T | null =>
    report?.repoDir === (child?.repoDir ?? spec.repoDir) ? report : null;

  const statusOf = (entry: Entry): ServeStatus => {
    const { serve, child } = entry;
    return {
      id: serve.id,
      wanted: serve.wanted,
      observed: serve.observed,
      port: serve.observed === "ready" ? child?.port ?? null : null,
      authMode: reportedHere(entry.reportedAuth, entry)?.mode ?? null,
      repo: reportedHere(entry.reportedRepo, entry),
      refusal: entry.refusal,
      crashCount: serve.crashCount,
      restarts: entry.restarts,
      lastExit: entry.lastExit,
      lastExitAt: entry.lastExitAt,
      readyAt: serve.observed === "ready" ? entry.readyAt : null,
      retryAt: serve.observed === "backoff" ? serve.retryAt ?? null : null,
      grant: serve.observed === "starting" ? child?.grant ?? null : null,
    };
  };

  const settle = (entry: Entry) => {
    if (entry.child === null && entry.stoppedWaiters.length > 0) {
      const waiters = entry.stoppedWaiters;
      entry.stoppedWaiters = [];
      for (const resolve of waiters) resolve();
    }
    if (onStatus === undefined) return;
    const status = statusOf(entry);
    // the times, the exit and a live child's auth mode never change alone:
    // a ready, an exit or a refusal changes a field below too
    const key = JSON.stringify([
      status.wanted,
      status.observed,
      status.refusal,
      status.restarts,
      status.retryAt,
      status.grant,
      entry.child === null ? status.authMode : null,
      status.repo?.at ?? null,
    ]);
    if (key === entry.notified) return;
    entry.notified = key;
    try {
      onStatus(status);
    } catch (error) {
      logger.error("Reporting the status of serve {serve} failed: {error}", {
        serve: serveIdKey(entry.spec.id),
        error,
      });
    }
  };

  const carryOut = (entry: Entry, action: ManagedServeAction) => {
    switch (action.kind) {
      case "spawn":
        if (!closing) spawn(entry);
        return;
      case "stop":
        terminate(entry, true);
        return;
      case "wait":
        entry.cancelRetry?.();
        entry.cancelRetry = null;
        if (action.until !== undefined && !closing) {
          entry.cancelRetry = clock.setTimer(() => {
            entry.cancelRetry = null;
            apply(entry, { kind: "tick" });
          }, Math.max(0, action.until - clock.now()));
        }
        return;
    }
  };

  const takeRepoFacts = (
    entry: Entry,
    child: LiveChild,
    facts: HostedRepoFacts,
  ) => {
    if (child.repoFacts?.equals(facts)) return;
    child.repoFacts = facts;
    entry.reportedRepo = { facts, repoDir: child.repoDir, at: clock.now() };
  };

  const onRepoFacts = (
    entry: Entry,
    child: LiveChild,
    facts: HostedRepoFacts,
  ) => {
    if (entry.child !== child) return;
    if (child.cancelRepoWait !== null) {
      child.repoWaiting = facts;
      return;
    }
    takeRepoFacts(entry, child, facts);
    child.cancelRepoWait = clock.setTimer(() => {
      child.cancelRepoWait = null;
      const waiting = child.repoWaiting;
      child.repoWaiting = null;
      if (waiting !== null) onRepoFacts(entry, child, waiting);
    }, REPO_REPORT_INTERVAL_MS);
    settle(entry);
  };

  const spawn = (entry: Entry) => {
    if (entry.unrequestedExit) entry.restarts++;
    entry.unrequestedExit = false;
    let handle: ServeChild;
    try {
      handle = processPort.spawn(entry.spec, {
        onRepoFacts: (facts) => onRepoFacts(entry, child, facts),
        onGrant: (grant) => onGrant(entry, child, grant),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      entry.lastExit = { code: null, stderrTail: [reason] };
      entry.lastExitAt = clock.now();
      entry.unrequestedExit = true;
      apply(entry, { kind: "exited", code: null });
      return;
    }
    const child: LiveChild = {
      handle,
      repoDir: entry.spec.repoDir,
      port: null,
      terminating: false,
      requested: false,
      repoFacts: null,
      repoWaiting: null,
      cancelRepoWait: null,
      grant: null,
    };
    entry.child = child;
    setReadyDeadline(entry, child);

    track(handle.listening.then((listened) => {
      if (entry.child !== child) return;
      child.port = listened.port;
      entry.reportedAuth = {
        mode: listened.authMode,
        repoDir: child.repoDir,
      };
      const refusal = admission(entry.spec, listened);
      if (refusal === null || child.terminating) return;
      entry.refusal = refusal;
      logger.warn("Serve {serve} was refused: {reason}", {
        serve: serveIdKey(entry.spec.id),
        reason: refusal.reason,
      });
      apply(entry, { kind: "wanted", wanted: "suspended" });
    }, () => {}));
    track(handle.ready.then(() => {
      if (entry.child !== child || child.terminating) return;
      entry.cancelStopTimer?.();
      entry.cancelStopTimer = null;
      child.grant = null;
      entry.readyAt = clock.now();
      apply(entry, { kind: "ready" });
    }, () => {}));
    track(handle.exited.then((exit) => onExited(entry, child, exit)));
  };

  const setReadyDeadline = (entry: Entry, child: LiveChild) => {
    const { grant } = child;
    const ms = grant === null
      ? readyTimeoutMs
      : Math.max(0, Date.parse(grant.expiresAt) - clock.now()) +
        GRANT_EXIT_GRACE_MS;
    entry.cancelStopTimer?.();
    entry.cancelStopTimer = clock.setTimer(() => {
      entry.cancelStopTimer = null;
      if (entry.child !== child) return;
      if (grant === null) {
        logger.warn("Serve {serve} was not ready within {ms} ms; stopping it", {
          serve: serveIdKey(entry.spec.id),
          ms,
        });
      } else {
        logger.warn(
          "Serve {serve} still waited on an OAuth approval after its code expired; stopping it",
          { serve: serveIdKey(entry.spec.id) },
        );
      }
      terminate(entry, false);
      settle(entry);
    }, ms);
  };

  /** a person approves in their own time, so the ready deadline waits for the code to be used or to expire */
  const onGrant = (
    entry: Entry,
    child: LiveChild,
    grant: PendingGrant | null,
  ) => {
    // the deadline shares its timer with the kill of a child being stopped
    if (entry.child !== child || child.terminating) return;
    if (entry.serve.observed !== "starting") return;
    if (grant === null && child.grant === null) return;
    child.grant = grant === null ? null : cutToLimit(grant, clock.now());
    setReadyDeadline(entry, child);
    settle(entry);
  };

  // a check that throws refuses: a child is never admitted by an error
  const admission = (
    spec: ServeChildSpec,
    listened: ListenedServe,
  ): WorkspaceRefusal | null => {
    if (admit === undefined) return null;
    try {
      return admit(spec, listened);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { cause: null, reason };
    }
  };

  const onExited = (entry: Entry, child: LiveChild, exit: ServeChildExit) => {
    track(child.handle.release());
    if (entry.child !== child) return;
    const wasReady = entry.serve.observed === "ready";
    entry.cancelStopTimer?.();
    entry.cancelStopTimer = null;
    child.cancelRepoWait?.();
    child.cancelRepoWait = null;
    if (child.repoWaiting !== null) {
      takeRepoFacts(entry, child, child.repoWaiting);
    }
    entry.child = null;
    entry.lastExit = exit;
    entry.lastExitAt = clock.now();
    entry.readyAt = null;
    entry.unrequestedExit = !child.requested;
    if (exit.code === SAFE_RESTART_EXIT_CODE && wasReady) {
      logger.info("Serve {serve} exited for a safe restart", {
        serve: serveIdKey(entry.spec.id),
      });
    } else if (!child.requested) {
      logger.warn("Serve {serve} exited with code {code}", {
        serve: serveIdKey(entry.spec.id),
        code: exit.code,
      });
    }
    apply(entry, { kind: "exited", code: exit.code });
  };

  const terminate = (entry: Entry, requested: boolean) => {
    const child = entry.child;
    if (child === null) return;
    child.requested ||= requested;
    if (child.terminating) return;
    child.terminating = true;
    child.grant = null;
    child.handle.terminate();
    entry.cancelStopTimer?.();
    entry.cancelStopTimer = clock.setTimer(() => {
      entry.cancelStopTimer = null;
      if (entry.child !== child) return;
      logger.warn("Serve {serve} did not stop in time; killing it", {
        serve: serveIdKey(entry.spec.id),
      });
      child.handle.kill();
    }, entry.spec.stopGraceMs ?? stopGraceMs);
  };

  return {
    add(spec, wanted = "running") {
      refuseWhenClosing();
      const key = serveIdKey(spec.id);
      if (entries.has(key)) {
        throw new UserError(`Serve ${key} is already supervised.`);
      }
      if (spec.stopGraceMs !== undefined) {
        positiveWhole("stopGraceMs", spec.stopGraceMs);
      }
      const entry: Entry = {
        spec,
        serve: ManagedServe.create(spec.id, policy),
        child: null,
        lastExit: null,
        lastExitAt: null,
        readyAt: null,
        reportedAuth: null,
        reportedRepo: null,
        refusal: null,
        cancelRetry: null,
        cancelStopTimer: null,
        restarts: 0,
        unrequestedExit: false,
        stoppedWaiters: [],
        notified: null,
      };
      entries.set(key, entry);
      apply(entry, { kind: "wanted", wanted });
    },

    setWanted(id, wanted) {
      refuseWhenClosing();
      const entry = entryOf(id);
      if (wanted === "running") entry.refusal = null;
      // a serve stopped on request starts again on request, which is no restart
      else if (entry.child === null) entry.unrequestedExit = false;
      apply(entry, { kind: "wanted", wanted });
    },

    resume(id) {
      refuseWhenClosing();
      const entry = entryOf(id);
      entry.refusal = null;
      // an operator bringing a stopped or failed serve back is no restart
      if (entry.child === null) entry.unrequestedExit = false;
      apply(entry, { kind: "resume" });
    },

    setSpec(spec) {
      refuseWhenClosing();
      const entry = entryOf(spec.id);
      if (spec.stopGraceMs !== undefined) {
        positiveWhole("stopGraceMs", spec.stopGraceMs);
      }
      entry.spec = spec;
      settle(entry);
    },

    lookup(id) {
      const entry = entries.get(serveIdKey(id));
      return entry === undefined ? undefined : statusOf(entry);
    },

    whenStopped(id) {
      const entry = entryOf(id);
      if (entry.child === null) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      entry.stoppedWaiters.push(resolve);
      return promise;
    },

    reload() {
      let asked = 0;
      for (const { serve, child } of entries.values()) {
        // a starting child may not handle SIGHUP yet, and would die of it
        if (serve.observed !== "ready" || child === null || child.terminating) {
          continue;
        }
        child.handle.reload();
        asked++;
      }
      return asked;
    },

    shutdown() {
      shutdownDone ??= (async () => {
        closing = true;
        const exits: Promise<ServeChildExit>[] = [];
        for (const entry of entries.values()) {
          entry.cancelRetry?.();
          entry.cancelRetry = null;
          if (entry.child !== null) exits.push(entry.child.handle.exited);
          terminate(entry, true);
        }
        await Promise.all(exits);
        while (pending.size > 0) await Promise.all([...pending]);
      })();
      return shutdownDone;
    },
  };
}

function cutToLimit(grant: PendingGrant, nowMs: number): PendingGrant {
  const latest = nowMs + MAX_GRANT_LIFETIME_MS;
  return Date.parse(grant.expiresAt) <= latest
    ? grant
    : { ...grant, expiresAt: new Date(latest).toISOString() };
}

function positiveWhole(field: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UserError(
      `Invalid serve supervisor setting: ${field} must be a positive whole number, got ${value}.`,
    );
  }
  return value;
}
