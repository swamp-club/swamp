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

import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import {
  type EventSourceConfigEntry,
  shownEventSource,
} from "./event_source_config.ts";
import {
  EventSourceRunner,
  type EventSourceRunnerDeps,
  type EventSourceRunnerStatus,
} from "./event_source_runner.ts";

const logger = getSwampLogger(["serve", "event-sources"]);

/** how long a reload or a shutdown waits for a source's code to return, or to start */
const DEFAULT_WAIT_MS = 10_000;

export interface EventSourceStatus extends EventSourceRunnerStatus {
  readonly name: string;
  readonly type: string;
  readonly workflow: string;
  readonly key: string;
}

export interface EventSourceReloadResult {
  /** absent when there are none and were none: sources that serve.yaml asks for, that are neither stopped nor unplaced and whose events no grant is known to refuse */
  readonly active?: number;
  readonly warnings: readonly string[];
}

export interface EventSourceHostDeps extends EventSourceRunnerDeps {
  /** the code a source of this type would run now */
  readonly currentCode: (type: string) => Promise<unknown>;
  readonly waitMs?: number;
}

interface Slot {
  /** absent once serve.yaml no longer asks for it */
  wanted: EventSourceConfigEntry | undefined;
  runner: EventSourceRunner;
  /** set while the runner's code has yet to return before the next one starts */
  replacing?: Promise<void>;
}

/**
 * which sources run on this instance. One name has one runner at a time: a
 * replacement starts only when the code it replaces has returned
 */
export class EventSourceHost {
  readonly #deps: EventSourceHostDeps;
  readonly #slots = new Map<string, Slot>();
  #led = false;
  #closed = false;
  #reconciling = false;

  constructor(
    entries: readonly EventSourceConfigEntry[],
    deps: EventSourceHostDeps,
  ) {
    this.#deps = {
      ...deps,
      // reconcile runs inside the reload, after the types are in place again
      typesSettled: () => this.#reconciling || deps.typesSettled(),
    };
    for (const entry of entries) this.#add(entry);
  }

  /** this instance does the leader's work from here on; each start asks leads() again */
  lead(): void {
    if (this.#led || this.#closed) return;
    this.#led = true;
    for (const { runner } of this.#slots.values()) runner.start();
  }

  /**
   * makes the sources those of a reloaded serve.yaml. A source whose entry and
   * code are the same keeps running; every other one starts afresh, a stopped
   * one too, since the reload may be what its operator did about it
   */
  async reconcile(
    entries: readonly EventSourceConfigEntry[],
  ): Promise<EventSourceReloadResult> {
    if (this.#closed) return { active: 0, warnings: [] };
    this.#reconciling = true;
    try {
      const wanted = new Map(entries.map((entry) => [entry.name, entry]));
      const names = new Set([...this.#slots.keys(), ...wanted.keys()]);
      if (names.size === 0) return { warnings: [] };
      const warnings = await Promise.all(
        [...names].map((name) => this.#reconcileOne(name, wanted.get(name))),
      );
      const refused = await this.#foreseenRefusals();
      return {
        active: [...this.#slots.values()].filter(({ wanted, runner }) =>
          wanted !== undefined && runner.status().state !== "stopped" &&
          runner.status().state !== "unplaced" && !refused.has(wanted.name)
        ).length,
        warnings: [
          ...warnings.filter((warning) =>
            warning !== undefined
          ),
          ...refused.values(),
        ],
      };
    } finally {
      this.#reconciling = false;
    }
  }

  /** ends every source for good: none resolves an event from the call on */
  async stop(): Promise<void> {
    this.#closed = true;
    const runners = [...this.#slots.values()].map(({ runner }) => runner);
    for (const runner of runners) runner.end();
    await Promise.all(runners.map(async (runner) => {
      if (await this.#within(runner.ended)) return;
      logger.warn(
        "Event source {source} did not stop when told to; it can deliver nothing more",
        { source: runner.entry.name },
      );
    }));
  }

  status(): EventSourceStatus[] {
    return [...this.#slots.values()].map(({ runner }) => ({
      ...shownEventSource(runner.entry),
      ...runner.status(),
    }));
  }

  /** running sources only: one that is stopped or retrying has said why */
  async #foreseenRefusals(): Promise<Map<string, string>> {
    const running = [...this.#slots.values()].flatMap(({ wanted, runner }) =>
      wanted !== undefined && runner.status().state === "running"
        ? [wanted]
        : []
    );
    const found = await Promise.all(running.map(async (entry) => {
      const reason = await this.#deps.foreseenRefusal(entry);
      return reason === undefined ? undefined : [
        entry.name,
        `Event source ${entry.name} stops at its next event: ${reason}`,
      ] as const;
    }));
    return new Map(found.filter((entry) => entry !== undefined));
  }

  #add(entry: EventSourceConfigEntry): Slot {
    const slot: Slot = {
      wanted: entry,
      runner: new EventSourceRunner(entry, this.#deps),
    };
    this.#slots.set(entry.name, slot);
    return slot;
  }

  async #reconcileOne(
    name: string,
    entry: EventSourceConfigEntry | undefined,
  ): Promise<string | undefined> {
    const slot = this.#slots.get(name);
    if (slot === undefined) {
      if (entry === undefined) return undefined;
      const { runner } = this.#add(entry);
      return await this.#startWithin(runner);
    }
    if (entry !== undefined) {
      const code = await this.#deps.currentCode(entry.type)
        .catch(() => undefined);
      if (this.#closed) return undefined;
      // an earlier reload's removal may have ended meanwhile and taken the slot:
      // a runner started on it would be one that nothing can stop
      if (this.#slots.get(name) !== slot) {
        return await this.#reconcileOne(name, entry);
      }
      if (slot.runner.isCurrent(entry, code)) return undefined;
    }
    if (this.#closed) return undefined;
    slot.wanted = entry;
    slot.runner.end();
    // one an earlier reload began picks up what this one wants
    slot.replacing ??= slot.runner.ended.then(() => this.#replace(name, slot));
    if (!await this.#within(slot.replacing)) {
      return entry === undefined
        ? `Event source ${name} did not stop within ${
          this.#waitMs / 1000
        }s; it can deliver nothing more`
        : `Event source ${name} did not stop within ${
          this.#waitMs / 1000
        }s; it starts again once it has`;
    }
    const current = this.#slots.get(name)?.runner;
    return current === undefined ? undefined : await this.#startWithin(current);
  }

  #replace(name: string, slot: Slot): void {
    slot.replacing = undefined;
    if (slot.wanted === undefined) {
      this.#slots.delete(name);
      return;
    }
    if (this.#closed) return;
    slot.runner = new EventSourceRunner(slot.wanted, this.#deps);
    if (this.#led) slot.runner.start();
  }

  async #startWithin(runner: EventSourceRunner): Promise<string | undefined> {
    if (!this.#led || this.#closed) return undefined;
    runner.start();
    if (!this.#deps.leads()) return undefined;
    await this.#within(runner.firstOutcome);
    const { state, lastError, waitingFor } = runner.status();
    if (state === "unplaced") {
      return `Event source ${runner.entry.name} does not run yet: it waits for ${waitingFor}`;
    }
    return state === "stopped" || state === "retrying"
      ? `Event source ${runner.entry.name} is ${state}: ${lastError}`
      : undefined;
  }

  get #waitMs(): number {
    return this.#deps.waitMs ?? DEFAULT_WAIT_MS;
  }

  async #within(work: Promise<void>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.#waitMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
