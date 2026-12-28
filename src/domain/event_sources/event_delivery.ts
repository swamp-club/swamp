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

import type { SignalSendOutcome } from "../models/signal_sender.ts";

export type DeliveryDecision =
  /** startedRun: the run must also be published before the source may acknowledge */
  | { readonly action: "acknowledge"; readonly startedRun: boolean }
  /** sent again under the same key; unrecorded: a run was launched but is not on record yet */
  | {
    readonly action: "resend";
    readonly code: string;
    readonly unrecorded: boolean;
  }
  /** sending it again would be refused again, so the source stops at this event */
  | { readonly action: "stop"; readonly code: string };

/** refusals that stored nothing and that time, a run's end or a wait's opening may lift */
const PASSING_REFUSALS: ReadonlySet<string> = new Set([
  "aborted",
  "already_pending",
  "already_settled",
  "busy",
  "closed",
  "expired",
  "failed",
  "no_open_wait",
  "too_many_pending",
]);

/**
 * whether swamp is now responsible for an event. A refusal it does not know
 * stops the source, so none is ever taken for a delivery
 */
export function decideDelivery(outcome: SignalSendOutcome): DeliveryDecision {
  switch (outcome.outcome) {
    case "accepted":
    case "held":
      return { action: "acknowledge", startedRun: false };
    case "started":
      return outcome.recorded
        ? { action: "acknowledge", startedRun: true }
        : UNRECORDED;
    case "duplicate":
      // recorded is absent when the earlier signal woke a run or is held
      return outcome.recorded === false
        ? UNRECORDED
        : { action: "acknowledge", startedRun: outcome.recorded === true };
    case "refused":
      return PASSING_REFUSALS.has(outcome.code)
        ? { action: "resend", code: outcome.code, unrecorded: false }
        : { action: "stop", code: outcome.code };
  }
}

const UNRECORDED: DeliveryDecision = {
  action: "resend",
  code: "run_not_recorded",
  unrecorded: true,
};
