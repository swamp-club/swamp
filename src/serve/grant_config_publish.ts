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
import { withSpan } from "../infrastructure/tracing/mod.ts";
import { unconfirmedReplicationDetail } from "./unconfirmed_replication.ts";
import type { PolicyRebuildHold } from "../domain/access/policy_snapshot_loader.ts";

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

  publish(): Promise<void> {
    const confirmReplicated = this.#confirmReplicated;
    if (confirmReplicated === undefined) return Promise.resolve();
    return withSpan("swamp.serve.grant_config.publish", {}, async (span) => {
      const timeoutMs = this.#timeoutMs();
      const confirmed = confirmReplicated();
      let cancel: (() => void) | undefined;
      try {
        const outcome = await Promise.race([
          confirmed.then(() => "confirmed" as const),
          new Promise<"timeout">((done) => {
            cancel = this.#timer.set(() => done("timeout"), timeoutMs);
          }),
        ]);
        span.setAttributes({ "swamp.serve.grant_config.outcome": outcome });
        if (outcome === "timeout") {
          logger
            .warn`The grant config was not confirmed replicated within ${timeoutMs}ms; it ships with the next sync`;
          confirmed.catch(() => {});
        }
      } catch (error) {
        span.setAttributes({ "swamp.serve.grant_config.outcome": "failed" });
        logger
          .warn`The grant config is committed locally and replicates with the next sync; its confirm did not finish: ${
          unconfirmedReplicationDetail(error)
        }`;
      } finally {
        cancel?.();
      }
    });
  }

  /** held until it settles, so settled() can wait for it at shutdown */
  publishInBackground(): void {
    const task: Promise<void> = this.publish()
      .catch((error) => {
        logger
          .warn`The grant config is committed locally and replicates with the next sync; its confirm did not finish: ${
          unconfirmedReplicationDetail(error)
        }`;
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
  /** writes without loading the policy, which the lead loads after these steps */
  readonly reconcile: () => Promise<{ readonly status: string } | void>;
  readonly publish: GrantConfigPublish;
}

/**
 * the leader enforces its grant config once committed; replication is not
 * waited for here, since a new leader's first sync can outlast the bound
 */
export async function applyGrantConfigAtLead(
  steps: GrantConfigAtLeadSteps,
): Promise<void> {
  await withSpan("swamp.serve.lead.grant_config.admins", {}, steps.commit);
  await withSpan(
    "swamp.serve.lead.grant_config.reconcile",
    {},
    async (span) => {
      const outcome = await steps.reconcile();
      if (outcome !== undefined) {
        span.setAttributes({
          "swamp.serve.lead.grant_config.reconcile_status": outcome.status,
        });
      }
    },
  );
  steps.publish.publishInBackground();
}

export interface LeadPolicyDeps {
  readonly applyGrantConfig: () => Promise<void>;
  readonly loader: { holdRebuilds(): PolicyRebuildHold };
  /** runs one lead step, which logs a failure rather than throw it */
  readonly step: (what: string, run: () => Promise<void>) => Promise<void>;
}

/**
 * the lead's one policy build runs after its grant config's writes commit, so
 * no release offers them before they land; a grant config that failed or was
 * deferred still ends in it, since a takeover releases what a follower held
 */
export async function applyGrantConfigThenBuildPolicy(
  deps: LeadPolicyDeps,
): Promise<void> {
  const rebuilds = deps.loader.holdRebuilds();
  try {
    await deps.step("applying the grant config", deps.applyGrantConfig);
    await deps.step(
      "building the policy from the latest grants",
      async () => {
        await rebuilds.load();
      },
    );
  } finally {
    rebuilds.cancel();
  }
}
