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

type LockMode = "shared" | "exclusive";

interface Waiter {
  readonly mode: LockMode;
  /** queued in front of the ordinary waiters */
  readonly jumped: boolean;
  /** held as an ahead hold once granted */
  readonly ahead: boolean;
  grant: () => void;
}

/**
 * FIFO read/write lock: a queued exclusive acquirer blocks later shared ones so
 * it cannot starve. An acquireSharedAhead passes queued waiters only while no
 * other ahead hold is active, so a queued acquirer waits for at most one batch
 * of them. tryAcquire takes exclusive only when idle and never queues
 */
export class ReadWriteLock {
  #sharedHolders = 0;
  #aheadHolders = 0;
  #exclusiveHeld = false;
  readonly #queue: Waiter[] = [];

  get sharedHolders(): number {
    return this.#sharedHolders;
  }

  get exclusiveHeld(): boolean {
    return this.#exclusiveHeld;
  }

  get waiters(): number {
    return this.#queue.length;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    return this.#enqueue("exclusive", signal);
  }

  acquireShared(signal?: AbortSignal): Promise<void> {
    return this.#enqueue("shared", signal);
  }

  /**
   * shared; released with releaseSharedAhead. With no other ahead hold active
   * it is granted past queued waiters, or queued in front of them while an
   * exclusive holder runs; otherwise it waits in turn like acquireShared
   */
  acquireSharedAhead(signal?: AbortSignal): Promise<void> {
    return this.#enqueue("shared", signal, true);
  }

  tryAcquire(): boolean {
    if (this.#queue.length > 0 || !this.#canGrant("exclusive")) return false;
    this.#exclusiveHeld = true;
    return true;
  }

  release(): void {
    if (!this.#exclusiveHeld) {
      throw new Error("ReadWriteLock: release() without an exclusive holder");
    }
    this.#exclusiveHeld = false;
    this.#drain();
  }

  releaseSharedAhead(): void {
    if (this.#aheadHolders === 0) {
      throw new Error(
        "ReadWriteLock: releaseSharedAhead() without an ahead holder",
      );
    }
    this.#aheadHolders--;
    this.releaseShared();
  }

  releaseShared(): void {
    if (this.#sharedHolders === 0) {
      throw new Error("ReadWriteLock: releaseShared() without a shared holder");
    }
    this.#sharedHolders--;
    this.#drain();
  }

  #canGrant(mode: LockMode): boolean {
    if (this.#exclusiveHeld) return false;
    return mode === "shared" || this.#sharedHolders === 0;
  }

  #take(mode: LockMode, ahead: boolean): void {
    if (mode === "exclusive") this.#exclusiveHeld = true;
    else this.#sharedHolders++;
    if (ahead) this.#aheadHolders++;
  }

  #enqueue(
    mode: LockMode,
    signal?: AbortSignal,
    ahead = false,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
    }

    // jump straight in only when nobody is queued, or for the one ahead batch:
    // granting past a queued exclusive acquirer would otherwise starve it
    const jumped = ahead && this.#aheadHolders === 0;
    if ((jumped || this.#queue.length === 0) && this.#canGrant(mode)) {
      this.#take(mode, ahead);
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.#queue.indexOf(waiter);
        if (idx === -1) return;
        this.#queue.splice(idx, 1);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        // a removed head may have been the only thing blocking the compatible
        // waiters behind it
        this.#drain();
      };
      const waiter: Waiter = {
        mode,
        jumped,
        ahead,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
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
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #drain(): void {
    while (this.#queue.length > 0 && this.#canGrant(this.#queue[0].mode)) {
      const next = this.#queue.shift()!;
      this.#take(next.mode, next.ahead);
      next.grant();
    }
  }
}
