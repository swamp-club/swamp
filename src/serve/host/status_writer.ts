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

import { hostedWantedOf } from "../../domain/serve/hosted_workspace.ts";
import type { PendingGrant } from "../../domain/serve/pending_grant.ts";
import type { WorkspaceRefusal } from "../../domain/serve/workspace_refusal.ts";
import {
  type HostedWorkspaceFacts,
  type HostedWorkspaceStatus,
  removeHostedWorkspaceApproval,
  writeHostedWorkspaceApproval,
  writeHostedWorkspaceFacts,
  writeHostedWorkspaceRepo,
  writeHostedWorkspaceRetry,
  writeHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { Semaphore } from "../../infrastructure/stream/semaphore.ts";
import type { ServeRepoReport, ServeStatus } from "./supervisor.ts";

const logger = getSwampLogger(["serve", "host", "status"]);

export type StatusFileWrite = (
  name: string,
  status: HostedWorkspaceStatus,
  /** set only in backoff, and written only by a writer with consoleFiles */
  retryAt: string | null,
  /** null when there is nothing to say; written only by a writer with consoleFiles */
  facts: HostedWorkspaceFacts | null,
  /** null before its serve has reported from this folder; written only by a writer with consoleFiles */
  repo: ServeRepoReport | null,
  /** the OAuth approval its serve waits on; written only by a writer with consoleFiles */
  grant: PendingGrant | null,
) => Promise<void>;

export const DEFAULT_STATUS_RETRY_MS = 5_000;
// each write holds a descriptor; unbounded, a large registry exhausts the open-file limit
export const DEFAULT_STATUS_WRITE_CONCURRENCY = 32;

export interface StatusWriterOptions {
  readonly workspacesDir: string;
  readonly now?: () => Date;
  readonly write?: StatusFileWrite;
  /** a host with a console writes what only the console reads beside the status file: a backoff's retry time, the facts and a pending approval */
  readonly consoleFiles?: boolean;
  readonly retryMs?: number;
  readonly maxConcurrentWrites?: number;
}

export interface StatusWriter {
  /** from the supervisor's onStatus; the root has no status file */
  report(status: ServeStatus): void;
  /** a wanted file that cannot be read, or why the host holds the workspace; null clears it */
  setProblem(name: string, problem: WorkspaceRefusal | null): void;
  /** takes the workspace out of the write queue, waits for the write in flight, then writes nothing more until track */
  forget(name: string): Promise<void>;
  track(name: string): void;
  /** after the supervisor's shutdown: every file says stopped, whatever the serve last reported */
  markShutDown(): void;
  /** waits for every write, including those queued while it waits */
  drain(): Promise<void>;
}

interface Slot {
  latest: ServeStatus | null;
  /** epoch ms of the last updatedAt handed out */
  lastWrittenAt: number;
  problem: WorkspaceRefusal | null;
  forgotten: boolean;
  dirty: boolean;
  writing: Promise<void> | null;
  /** the reason the last write failed, logged once */
  failure: string | null;
  /** ends a retry wait early, for forget and shutdown */
  wake: (() => void) | null;
  /** forget aborts it, so a workspace waiting for a write permit leaves the queue */
  dequeue: AbortController;
}

export function createStatusWriter(options: StatusWriterOptions): StatusWriter {
  const now = options.now ?? (() => new Date());
  const reposWritten = new Map<string, ServeRepoReport>();
  const write: StatusFileWrite = options.write ??
    (async (name, status, retryAt, facts, repo, grant) => {
      // all first, so a reader that sees this status also sees them
      if (options.consoleFiles === true && facts !== null) {
        try {
          await writeHostedWorkspaceFacts(
            options.workspacesDir,
            name,
            status.updatedAt,
            facts,
          );
        } catch (error) {
          logger.warn(
            "Writing the facts of workspace {name} failed: {error}",
            { name, error },
          );
        }
      }
      if (options.consoleFiles === true && retryAt !== null) {
        try {
          await writeHostedWorkspaceRetry(options.workspacesDir, name, {
            retryAt,
            updatedAt: status.updatedAt,
          });
        } catch (error) {
          // a hint: one never written reads as null, and must not hold back the status
          logger.warn(
            "Writing the retry time of workspace {name} failed: {error}",
            { name, error },
          );
        }
      }
      if (
        options.consoleFiles === true && repo !== null &&
        reposWritten.get(name) !== repo
      ) {
        try {
          await writeHostedWorkspaceRepo(
            options.workspacesDir,
            name,
            repo.repoDir,
            {
              facts: repo.facts,
              reportedAt: new Date(repo.at).toISOString(),
            },
          );
          reposWritten.set(name, repo);
        } catch (error) {
          logger.warn(
            "Writing how the repo of workspace {name} is set up failed: {error}",
            { name, error },
          );
        }
      }
      let unwritten: unknown;
      if (options.consoleFiles === true && grant !== null) {
        try {
          await writeHostedWorkspaceApproval(
            options.workspacesDir,
            name,
            status.updatedAt,
            grant,
          );
        } catch (error) {
          unwritten = error;
        }
      }
      await writeHostedWorkspaceStatus(options.workspacesDir, name, status);
      // no later status may follow while it waits, so the write is tried again
      if (unwritten !== undefined) throw unwritten;
      if (options.consoleFiles === true && grant === null) {
        try {
          await removeHostedWorkspaceApproval(options.workspacesDir, name);
        } catch (error) {
          // it pairs with no later status, so nothing shows it
          logger.warn(
            "Removing the ended approval of workspace {name} failed: {error}",
            { name, error },
          );
        }
      }
    });
  const slots = new Map<string, Slot>();
  const retryMs = options.retryMs ?? DEFAULT_STATUS_RETRY_MS;
  const permits = new Semaphore(
    options.maxConcurrentWrites ?? DEFAULT_STATUS_WRITE_CONCURRENCY,
  );
  let shuttingDown = false;

  const slotOf = (name: string): Slot => {
    let slot = slots.get(name);
    if (slot === undefined) {
      slot = {
        latest: null,
        lastWrittenAt: Number.NEGATIVE_INFINITY,
        problem: null,
        forgotten: false,
        dirty: false,
        writing: null,
        failure: null,
        wake: null,
        dequeue: new AbortController(),
      };
      slots.set(name, slot);
    }
    return slot;
  };

  const waitOrWake = (slot: Slot): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(() => wake(), retryMs);
    const wake = () => {
      clearTimeout(timer);
      slot.wake = null;
      resolve();
    };
    slot.wake = wake;
    return promise;
  };

  const contentOf = (
    slot: Slot,
    status: ServeStatus,
  ): HostedWorkspaceStatus => {
    // strictly later each write, so a retry file left by an earlier write can never pair with this one
    slot.lastWrittenAt = Math.max(now().getTime(), slot.lastWrittenAt + 1);
    return {
      state: shuttingDown ? "stopped" : status.observed,
      wanted: hostedWantedOf(status.wanted),
      restarts: status.restarts,
      reason: shuttingDown
        ? slot.problem?.reason ?? null
        : reasonOf(slot.problem, status),
      updatedAt: new Date(slot.lastWrittenAt).toISOString(),
    };
  };

  const retryAtOf = (status: ServeStatus): string | null =>
    shuttingDown || status.observed !== "backoff" || status.retryAt === null
      ? null
      : new Date(status.retryAt).toISOString();

  const factsOf = (
    slot: Slot,
    status: ServeStatus,
  ): HostedWorkspaceFacts | null => {
    const refused = slot.problem ?? (shuttingDown ? null : status.refusal);
    const facts: HostedWorkspaceFacts = {
      authMode: status.authMode,
      upSince: shuttingDown ? null : isoOrNull(status.readyAt),
      lastExit: status.lastExit === null || status.lastExitAt === null
        ? null
        : {
          code: status.lastExit.code,
          at: new Date(status.lastExitAt).toISOString(),
        },
      refusal: refused?.cause ?? null,
    };
    // an older file left in place pairs with no later status, so nothing to say needs no write
    return Object.values(facts).every((fact) => fact === null) ? null : facts;
  };

  // one write in flight per workspace; a burst coalesces into its last status
  const schedule = (name: string, slot: Slot) => {
    if (slot.forgotten || slot.latest === null) return;
    slot.dirty = true;
    if (slot.writing !== null) return;
    slot.writing = (async () => {
      while (slot.dirty && !slot.forgotten && slot.latest !== null) {
        // a free permit is taken at once, so an uncontended write starts in this turn
        if (!permits.tryAcquire()) {
          try {
            await permits.acquire(slot.dequeue.signal);
          } catch {
            // forget took the workspace out of the queue
            break;
          }
        }
        let failed = false;
        let error: unknown = null;
        try {
          if (slot.forgotten || slot.latest === null) break;
          // cleared only now, so statuses reported while queued coalesce into this write
          slot.dirty = false;
          await write(
            name,
            contentOf(slot, slot.latest),
            retryAtOf(slot.latest),
            factsOf(slot, slot.latest),
            slot.latest.repo,
            shuttingDown ? null : slot.latest.grant,
          );
          slot.failure = null;
        } catch (caught) {
          failed = true;
          error = caught;
        } finally {
          permits.release();
        }
        if (!failed) continue;
        const reason = error instanceof Error ? error.message : String(error);
        if (reason !== slot.failure) {
          slot.failure = reason;
          logger.warn(
            "Writing the status of workspace {name} failed, and is tried again every {seconds} s: {error}",
            { name, seconds: retryMs / 1000, error },
          );
        }
        // no event follows a stable state such as failed, so the file is retried on a timer,
        // not on the folder watch its own write would wake; shutdown never waits on it
        if (shuttingDown || slot.forgotten) break;
        slot.dirty = true;
        await waitOrWake(slot);
      }
    })().finally(() => {
      slot.writing = null;
      // a status reported after the loop's last check but before this ran
      if (slot.dirty) schedule(name, slot);
    });
  };

  return {
    report(status) {
      if (status.id.kind !== "workspace") return;
      const slot = slotOf(status.id.name);
      slot.latest = status;
      schedule(status.id.name, slot);
    },

    setProblem(name, problem) {
      const slot = slotOf(name);
      if (
        slot.problem?.reason === problem?.reason &&
        slot.problem?.cause === problem?.cause
      ) return;
      slot.problem = problem;
      schedule(name, slot);
    },

    async forget(name) {
      const slot = slotOf(name);
      slot.forgotten = true;
      slot.dirty = false;
      slot.dequeue.abort();
      slot.wake?.();
      await slot.writing;
    },

    track(name) {
      const slot = slotOf(name);
      slot.forgotten = false;
      slot.latest = null;
      // its file was removed since
      reposWritten.delete(name);
      if (slot.dequeue.signal.aborted) slot.dequeue = new AbortController();
    },

    markShutDown() {
      shuttingDown = true;
      for (const [name, slot] of slots) {
        slot.wake?.();
        schedule(name, slot);
      }
    },

    async drain() {
      for (;;) {
        const writing = [...slots.values()].flatMap((slot) =>
          slot.writing === null ? [] : [slot.writing]
        );
        if (writing.length === 0) return;
        await Promise.all(writing);
      }
    },
  };
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function reasonOf(
  problem: WorkspaceRefusal | null,
  status: ServeStatus,
): string | null {
  if (problem !== null) return problem.reason;
  if (status.refusal !== null) return status.refusal.reason;
  if (status.observed !== "backoff" && status.observed !== "failed") {
    return null;
  }
  const exit = status.lastExit;
  if (exit === null) return null;
  if (exit.stderrTail.length > 0) return exit.stderrTail.join("\n");
  return exit.code === null
    ? "The serve was killed."
    : `The serve exited with code ${exit.code}.`;
}
