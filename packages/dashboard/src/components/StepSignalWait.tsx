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

/** @jsxRuntime automatic */
/** @jsxImportSource react */

/** A step's wait for a signal, as the run view carries it. */
export interface StepSignalWaitInfo {
  id: string;
  deadline: string;
  /** The key a signal sent by key reaches the wait with. */
  key?: string;
  /** The one item the wait is for, when its step keeps one wait per item. */
  scope?: string;
  receipt?: {
    id: string;
    receivedAt: string;
    submittedBy: string;
    /**
     * The signal came by key before the wait was open, and serve held it
     * until the wait took it.
     */
    heldAsPending?: true;
  };
}

interface StepSignalWaitProps {
  /** The step's status, as the run view reports it. */
  status: string;
  wait?: StepSignalWaitInfo;
}

/**
 * A `wait_for_signal` step's wait: its ID, key and deadline while it
 * waits, and the receipt of the signal that settled it, marked when serve
 * held that signal for the wait before the wait was open. A step still `waiting` with a
 * receipt was signalled after the run suspended; the next resume applies
 * the signal. Renders nothing for a step with no wait.
 */
export function StepSignalWait({ status, wait }: StepSignalWaitProps) {
  if (!wait) return null;
  const waiting = status === "waiting";
  return (
    <div
      className={wait.receipt
        ? "step-signal-wait is-received"
        : "step-signal-wait"}
    >
      {wait.receipt
        ? (
          <span>
            Signal <span className="mono">{wait.receipt.id}</span> from{" "}
            {wait.receipt.submittedBy} at{" "}
            <span className="mono">{wait.receipt.receivedAt}</span>
            {wait.receipt.heldAsPending &&
              ", held as a pending signal until the wait took it"}
            {waiting && " — a resume applies it"}
          </span>
        )
        : (
          <span>
            {waiting ? "Waiting for signal" : "Waited for signal"}{" "}
            <span className="mono">{wait.id}</span> {wait.key && (
              <>
                (key <span className="mono">{wait.key}</span>
                {wait.scope && (
                  <>
                    , scope <span className="mono">{wait.scope}</span>
                  </>
                )}){" "}
              </>
            )}
            until <span className="mono">{wait.deadline}</span>
          </span>
        )}
    </div>
  );
}
