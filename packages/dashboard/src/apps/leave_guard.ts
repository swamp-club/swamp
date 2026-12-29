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

/** The history entries the apps area writes carry their position, so a popstate tells how far it went. */
export const HISTORY_INDEX_KEY = "swampAppsIndex";

export interface GuardHistory {
  readonly state: unknown;
  pushState(state: unknown, unused: string, url: string): void;
  replaceState(state: unknown, unused: string, url?: string): void;
  go(delta: number): void;
}

/** What the apps area does with a popstate. */
export type PopDecision = "follow" | "ignore" | "ask";

function indexOf(state: unknown): number | undefined {
  if (typeof state !== "object" || state === null) return undefined;
  const index = (state as Record<string, unknown>)[HISTORY_INDEX_KEY];
  return typeof index === "number" && Number.isInteger(index)
    ? index
    : undefined;
}

function withIndex(state: unknown, index: number): Record<string, unknown> {
  return {
    ...(typeof state === "object" && state !== null ? state : {}),
    [HISTORY_INDEX_KEY]: index,
  };
}

/**
 * Owns the apps area's history while an app holds unsaved changes. A popstate
 * cannot be cancelled, so the guard steps back to the entry it left and asks.
 */
export class LeaveGuard {
  readonly #history: GuardHistory;
  #index: number;
  #unsaved = false;
  /** The index a restore is on its way back to. */
  #restoring: number | null = null;
  /** The index a confirmed Leave is on its way to. */
  #passing: number | null = null;
  #delta = 0;

  constructor(history: GuardHistory) {
    this.#history = history;
    const index = indexOf(history.state);
    this.#index = index ?? 0;
    // a reload keeps the entry's index; a first visit stamps it, URL unchanged
    if (index === undefined) {
      history.replaceState(withIndex(history.state, 0), "");
    }
  }

  get unsaved(): boolean {
    return this.#unsaved;
  }

  setUnsaved(unsaved: boolean): void {
    this.#unsaved = unsaved;
  }

  move(to: string, replace: boolean): void {
    // the app moved while the person was asked; the held move no longer applies
    this.#delta = 0;
    if (replace) {
      this.#history.replaceState(withIndex(null, this.#index), "", to);
      return;
    }
    this.#index += 1;
    this.#history.pushState(withIndex(null, this.#index), "", to);
  }

  popped(): PopDecision {
    const arrived = indexOf(this.#history.state);
    const restoring = this.#restoring;
    this.#restoring = null;
    if (restoring !== null && arrived === restoring) return "ignore";
    const passing = this.#passing;
    this.#passing = null;
    // an entry the apps area did not write has no index to step back by
    if (arrived === undefined) return "follow";
    if (!this.#unsaved || passing === arrived) {
      this.#index = arrived;
      return "follow";
    }
    this.#delta = arrived - this.#index;
    if (this.#delta === 0) return "follow";
    this.#restoring = this.#index;
    this.#history.go(-this.#delta);
    return "ask";
  }

  /** Completes the move the last "ask" held back. */
  leave(): void {
    if (this.#delta === 0) return;
    this.#passing = this.#index + this.#delta;
    this.#history.go(this.#delta);
    this.#delta = 0;
  }

  /** Keeps the entry the last "ask" restored. */
  stay(): void {
    this.#delta = 0;
  }
}

/** A top-level beforeunload while unsaved; the browser decides whether and how to ask. */
export function holdUnload(
  event: { preventDefault(): void; returnValue: unknown },
): void {
  event.preventDefault();
  // older Chromium and Safari ask only when returnValue is set
  event.returnValue = "";
}
