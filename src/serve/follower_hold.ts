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
import { setActiveSpanAttributes } from "../infrastructure/tracing/tracer.ts";

const logger = getSwampLogger(["serve", "follower-hold"]);

export interface FollowerHoldDeps {
  /** undefined before team leadership exists */
  role(): "leader" | "follower" | undefined;
  /** the role the node booted to, used until leadership exists */
  readonly followsAtBoot: boolean;
  /** why its read model may show an older point in history, if it may */
  settlingCause(): string | undefined;
  /** its commit effects were loaded from rows a reset had rolled back */
  policySuspect(): boolean;
}

/**
 * holds a team follower while its state may be rolled back; a single node and
 * a leader never hold
 */
export class FollowerHold {
  readonly #deps: FollowerHoldDeps;
  #held: string | undefined;

  constructor(deps: FollowerHoldDeps) {
    this.#deps = deps;
  }

  holding(): boolean {
    const role = this.#deps.role();
    const follows = role === undefined
      ? this.#deps.followsAtBoot
      : role === "follower";
    const trigger = follows
      ? this.#deps.settlingCause() ??
        (this.#deps.policySuspect() ? "policy-reload" : undefined)
      : undefined;
    if (trigger !== this.#held) this.#announce(trigger);
    return trigger !== undefined;
  }

  #announce(trigger: string | undefined): void {
    const was = this.#held;
    this.#held = trigger;
    setActiveSpanAttributes({ "swamp.serve.follower_hold": trigger ?? "none" });
    if (trigger === undefined) {
      logger
        .info`This follower answers requests again: its copy of the datastore has settled (was ${was})`;
    } else if (was === undefined) {
      logger
        .warn`This follower answers 503 not_ready and /ready 503 until its copy of the datastore settles: ${trigger}`;
    }
  }
}
