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

export type RunSyncLane = "pull" | "push";

interface Waiter {
  readonly lane: RunSyncLane;
  /** queued in front of the ordinary waiters */
  readonly jumped: boolean;
  /** held as an ahead hold once granted */
  readonly ahead: boolean;
  grant: () => void;
}

/**
 * a pull never overlaps a push: an older remote marker read before a push
 * committed could overwrite the local one after the push verified it. Waiters
 * are granted in arrival order, so no lane starves; an ahead acquirer passes
 * them only while no other ahead hold is active.
 */
export class RunSyncLanes {
  #active: RunSyncLane | undefined;
  #holders = 0;
  #aheadHolders = 0;
  readonly #queue: Waiter[] = [];

  get active(): RunSyncLane | undefined {
    return this.#active;
  }

  get holders(): number {
    return this.#holders;
  }

  get waiters(): number {
    return this.#queue.length;
  }

  acquire(
    lane: RunSyncLane,
    signal?: AbortSignal,
    ahead = false,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
    }
    const jumped = ahead && this.#aheadHolders === 0;
    if (
      (jumped || this.#queue.length === 0) &&
      (this.#active === undefined || this.#active === lane)
    ) {
      this.#active = lane;
      this.#holders++;
      if (ahead) this.#aheadHolders++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#queue.indexOf(waiter);
        if (index === -1) return;
        this.#queue.splice(index, 1);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        // A removed head may have been all that kept its followers waiting.
        this.#drain();
      };
      const waiter: Waiter = {
        lane,
        jumped,
        ahead,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (jumped) {
        const firstBehind = this.#queue.findIndex((queued) => !queued.jumped);
        this.#queue.splice(
          firstBehind === -1 ? this.#queue.length : firstBehind,
          0,
          waiter,
        );
      } else {
        this.#queue.push(waiter);
      }
    });
  }

  release(ahead = false): void {
    if (this.#holders === 0) {
      throw new Error("RunSyncLanes: release() without a holder");
    }
    if (ahead) {
      if (this.#aheadHolders === 0) {
        throw new Error("RunSyncLanes: release(true) without an ahead holder");
      }
      this.#aheadHolders--;
    }
    this.#holders--;
    if (this.#holders === 0) this.#active = undefined;
    this.#drain();
  }

  #drain(): void {
    while (this.#queue.length > 0) {
      const head = this.#queue[0];
      if (this.#active !== undefined && this.#active !== head.lane) return;
      this.#queue.shift();
      this.#active = head.lane;
      this.#holders++;
      if (head.ahead) this.#aheadHolders++;
      head.grant();
    }
  }
}
