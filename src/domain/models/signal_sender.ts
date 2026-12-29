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

import type { Principal } from "../access/principal.ts";
import type { LifecycleChain } from "./lifecycle.ts";

export interface SignalSendRequest {
  /** a name or id, resolved by delivery, which checks the canonical name */
  readonly workflow: string;
  readonly key: string;
  readonly scope?: string;
  readonly payload: Record<string, unknown>;
  readonly idempotencyKey: string;
  readonly sender: Principal;
  /** absent for a signal no lifecycle transition caused, which starts none */
  readonly chain?: LifecycleChain;
}

export type SignalSendOutcome =
  | { readonly outcome: "accepted" | "held" }
  /**
   * recorded false: the run was only launched and may yet be lost, so a sender
   * that must not lose the signal sends it again under the same key, a
   * bounded number of times
   */
  | { readonly outcome: "started"; readonly recorded: boolean }
  /** recorded only when the earlier signal started a run */
  | { readonly outcome: "duplicate"; readonly recorded?: boolean }
  | {
    readonly outcome: "refused";
    readonly code: string;
    readonly message: string;
  };

/** how swamp's own services send a workflow signal, through the same delivery a person's signal takes */
export interface SignalSender {
  /** cancels only before delivery starts; a stored signal is never withdrawn */
  send(
    request: SignalSendRequest,
    signal: AbortSignal,
  ): Promise<SignalSendOutcome>;
}
