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

import type { LifecycleDefinition } from "../domain/models/lifecycle.ts";
import type { LifecycleRecord } from "../domain/models/lifecycle.ts";
import {
  type ArmedTimer,
  armedTimers,
} from "../domain/models/lifecycle_timer_due.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "lifecycle-timers"]);

export interface TimerBehavior {
  id: string;
  name: string;
  type: string;
  tags?: Readonly<Record<string, string>>;
}

export type VersionedLifecycleRead =
  | { kind: "absent" }
  | { kind: "read"; value: LifecycleRecord; version: number }
  | { kind: "unreadable" };

export interface LifecycleTimerIndexDeps {
  timerTypes(): Promise<string[]>;
  behaviorsOf(type: string): Promise<TimerBehavior[]>;
  lifecycleOf(behavior: TimerBehavior): LifecycleDefinition | undefined;
  readRecord(behavior: TimerBehavior): Promise<VersionedLifecycleRead>;
}

export interface IndexedBehavior {
  behavior: TimerBehavior;
  /** absent until the behavior's first record */
  version?: number;
  armed: ArmedTimer[];
}

export interface DueTimer {
  entry: IndexedBehavior;
  armed: ArmedTimer;
}

/** a behavior it could not read is left out, so nothing is known newer for it */
export class LifecycleTimerIndex {
  #entries = new Map<string, IndexedBehavior>();

  constructor(private readonly deps: LifecycleTimerIndexDeps) {}

  async rebuild(): Promise<void> {
    const entries = new Map<string, IndexedBehavior>();
    for (const type of await this.deps.timerTypes()) {
      let behaviors: TimerBehavior[];
      try {
        behaviors = await this.deps.behaviorsOf(type);
      } catch (error) {
        logger
          .warn`Listing behaviors of ${type} for lifecycle timers failed: ${error}`;
        continue;
      }
      for (const behavior of behaviors) {
        const entry = await this.#read(behavior);
        if (entry !== undefined) entries.set(behavior.id, entry);
      }
    }
    this.#entries = entries;
  }

  async refresh(behavior: TimerBehavior): Promise<void> {
    const entry = await this.#read(behavior);
    if (entry === undefined) this.#entries.delete(behavior.id);
    else this.#entries.set(behavior.id, entry);
  }

  due(now: Date): DueTimer[] {
    const due: DueTimer[] = [];
    for (const entry of this.#entries.values()) {
      for (const armed of entry.armed) {
        if (armed.dueAt.getTime() <= now.getTime()) due.push({ entry, armed });
      }
    }
    return due;
  }

  knowsNewerThan(behaviorId: string, version: number): boolean {
    const latest = this.#entries.get(behaviorId)?.version;
    return latest !== undefined && latest > version;
  }

  versionOf(behaviorId: string): number | undefined {
    return this.#entries.get(behaviorId)?.version;
  }

  get size(): number {
    return this.#entries.size;
  }

  async #read(behavior: TimerBehavior): Promise<IndexedBehavior | undefined> {
    const lifecycle = this.deps.lifecycleOf(behavior);
    if (lifecycle?.timers === undefined) return undefined;
    let read: VersionedLifecycleRead;
    try {
      read = await this.deps.readRecord(behavior);
    } catch (error) {
      logger
        .warn`Reading the lifecycle record of ${behavior.name} for its timers failed: ${error}`;
      return undefined;
    }
    if (read.kind === "unreadable") return undefined;
    if (read.kind === "absent") return { behavior, armed: [] };
    return {
      behavior,
      version: read.version,
      armed: armedTimers(lifecycle, {
        state: read.value.state,
        version: read.version,
        transitionedAt: read.value.transitionedAt,
      }),
    };
  }
}
