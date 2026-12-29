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

export interface PageAccount {
  readonly id: string;
  readonly username: string;
}

export const PAGE_SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const MAX_PAGE_SESSIONS = 64;

interface Held {
  readonly account: PageAccount;
  lastUsed: number;
}

/**
 * Browsers signed in to one `swamp start`, held in memory so every session
 * ends with the process. A session left idle past the limit is gone.
 */
export class PageSessions {
  readonly #held = new Map<string, Held>();

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly idleMs: number = PAGE_SESSION_IDLE_MS,
    private readonly max: number = MAX_PAGE_SESSIONS,
  ) {}

  open(account: PageAccount): string {
    this.#sweep();
    // the least recently used gives way, so a flood of sign-ins is bounded
    while (this.#held.size >= this.max) {
      let oldest: string | null = null;
      let oldestAt = Infinity;
      for (const [id, held] of this.#held) {
        if (held.lastUsed < oldestAt) {
          oldest = id;
          oldestAt = held.lastUsed;
        }
      }
      if (oldest === null) break;
      this.#held.delete(oldest);
    }
    const id = this.newId();
    this.#held.set(id, { account, lastUsed: this.now() });
    return id;
  }

  /** the account behind a live session, which counts as a use */
  accountFor(id: string | null): PageAccount | null {
    if (id === null) return null;
    const held = this.#held.get(id);
    if (held === undefined) return null;
    const now = this.now();
    if (now - held.lastUsed >= this.idleMs) {
      this.#held.delete(id);
      return null;
    }
    held.lastUsed = now;
    return held.account;
  }

  /** whether a session is still live, without counting the look as a use */
  isLive(id: string): boolean {
    const held = this.#held.get(id);
    return held !== undefined && this.now() - held.lastUsed < this.idleMs;
  }

  /** the account behind a session, without counting the look as a use */
  peek(id: string): PageAccount | null {
    return this.isLive(id) ? this.#held.get(id)!.account : null;
  }

  end(id: string | null): void {
    if (id !== null) this.#held.delete(id);
  }

  get size(): number {
    return this.#held.size;
  }

  #sweep(): void {
    const now = this.now();
    for (const [id, held] of this.#held) {
      if (now - held.lastUsed >= this.idleMs) this.#held.delete(id);
    }
  }
}
