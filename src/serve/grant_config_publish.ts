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

import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "grant-config-publish"]);

export interface GrantConfigPublishTimer {
  set(fn: () => void, ms: number): () => void;
}

const realTimer: GrantConfigPublishTimer = {
  set(fn, ms) {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
};

export interface GrantConfigPublishOptions {
  readonly confirmReplicated?: () => Promise<unknown>;
  readonly timeoutMs: () => number;
  readonly timer?: GrantConfigPublishTimer;
}

/**
 * waits, bounded, for the grant config commits to be confirmed replicated;
 * unconfirmed commits ship with the next sync, so neither outcome throws
 */
export class GrantConfigPublish {
  readonly #confirmReplicated?: () => Promise<unknown>;
  readonly #timeoutMs: () => number;
  readonly #timer: GrantConfigPublishTimer;
  readonly #inBackground = new Set<Promise<void>>();

  constructor(options: GrantConfigPublishOptions) {
    this.#confirmReplicated = options.confirmReplicated;
    this.#timeoutMs = options.timeoutMs;
    this.#timer = options.timer ?? realTimer;
  }

  async publish(): Promise<void> {
    if (this.#confirmReplicated === undefined) return;
    const timeoutMs = this.#timeoutMs();
    const confirmed = this.#confirmReplicated();
    let cancel: (() => void) | undefined;
    try {
      const outcome = await Promise.race([
        confirmed.then(() => "confirmed" as const),
        new Promise<"timeout">((done) => {
          cancel = this.#timer.set(() => done("timeout"), timeoutMs);
        }),
      ]);
      if (outcome === "timeout") {
        logger
          .warn`The grant config was not confirmed replicated within ${timeoutMs}ms; it ships with the next sync`;
        confirmed.catch(() => {});
      }
    } catch (error) {
      logger
        .warn`Replicating the grant config failed; it ships with the next sync: ${error}`;
    } finally {
      cancel?.();
    }
  }

  /** held until it settles, so settled() can wait for it at shutdown */
  publishInBackground(): void {
    const task: Promise<void> = this.publish()
      .catch((error) => {
        logger
          .warn`Replicating the grant config failed; it ships with the next sync: ${error}`;
      })
      .finally(() => this.#inBackground.delete(task));
    this.#inBackground.add(task);
  }

  async settled(): Promise<void> {
    while (this.#inBackground.size > 0) {
      await Promise.all(this.#inBackground);
    }
  }
}

export interface GrantConfigAtLeadSteps {
  readonly commit: () => Promise<void>;
  readonly reconcile: () => Promise<void>;
  readonly publish: GrantConfigPublish;
}

/**
 * the leader enforces its grant config once committed; replication is not
 * waited for here, since a new leader's first sync can outlast the bound
 */
export async function applyGrantConfigAtLead(
  steps: GrantConfigAtLeadSteps,
): Promise<void> {
  await steps.commit();
  await steps.reconcile();
  steps.publish.publishInBackground();
}
