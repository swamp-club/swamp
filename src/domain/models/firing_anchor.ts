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

import { UserError } from "../errors.ts";

/** the state and _lifecycle record version a firing was armed from */
export interface FiringAnchor {
  readonly state: string;
  readonly version: number;
}

export type AnchorRefusalReason = "stale" | "transition_pending";

export const FIRING_REFUSAL_CODES: Record<AnchorRefusalReason, string> = {
  stale: "firing_stale",
  transition_pending: "firing_transition_pending",
};

export class AnchorRefusal extends UserError {
  constructor(readonly reason: AnchorRefusalReason, message: string) {
    super(message, FIRING_REFUSAL_CODES[reason]);
    this.name = "AnchorRefusal";
  }
}

export function isAnchorRefusal(error: unknown): error is AnchorRefusal {
  return error instanceof AnchorRefusal;
}
