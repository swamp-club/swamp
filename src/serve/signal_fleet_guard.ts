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
import type { PeerCapability } from "./peer_capability_check.ts";

const logger = getSwampLogger(["serve", "lifecycle-triggers"]);

// an older node drops a signal's chain, so a loop through it is not bounded
export const LIFECYCLE_SIGNALS_CAPABILITY = "lifecycle-signals-1";

/** shorter than a tick, so one burst reads the fleet once and the next tick again */
const ANSWER_TTL_MS = 15_000;

export interface SignalHold {
  code: "instance_outdated" | "instance_check_failed";
  message: string;
  instances?: readonly string[];
}

/** undefined when a signal may be sent */
export type SignalFleetGuard = () => Promise<SignalHold | undefined>;

function logHold(hold: SignalHold | undefined): void {
  if (hold === undefined) {
    logger.info`Lifecycle signals are no longer held`;
  } else if (hold.code === "instance_outdated") {
    logger
      .warn`Holding lifecycle signals while serve instances too old to carry a signal's chain are live: ${
      hold.instances?.join(", ")
    }. Upgrade or stop those instances; a signal held for about 15 minutes is refused`;
  } else {
    logger.warn`Holding lifecycle signals: ${hold.message}`;
  }
}

export function createSignalFleetGuard(deps: {
  check(): Promise<PeerCapability>;
  now?(): number;
  /** told when a hold begins, changes or ends; logs by default */
  report?(hold: SignalHold | undefined): void;
}): SignalFleetGuard {
  const now = deps.now ?? Date.now;
  const report = deps.report ?? logHold;
  let answered: { at: number; hold: SignalHold | undefined } | undefined;

  const read = async (): Promise<SignalHold | undefined> => {
    let capability: PeerCapability;
    try {
      capability = await deps.check();
    } catch (error) {
      return {
        code: "instance_check_failed",
        message: `The serve instances could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    return capability.ok ? undefined : {
      code: "instance_outdated",
      message: `Serve instances too old to carry a signal's chain are live: ${
        capability.instances.join(", ")
      }`,
      instances: capability.instances,
    };
  };

  return async () => {
    if (answered !== undefined && now() - answered.at < ANSWER_TTL_MS) {
      return answered.hold;
    }
    const before = answered?.hold;
    const hold = await read();
    answered = { at: now(), hold };
    // not the message, whose error text may differ on every read
    if (
      hold?.code !== before?.code ||
      hold?.instances?.join() !== before?.instances?.join()
    ) report(hold);
    return hold;
  };
}
