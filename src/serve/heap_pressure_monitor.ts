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

import { runDetached } from "../infrastructure/tracing/mod.ts";
import type { LoadedBundleCounts } from "../domain/extensions/loaded_bundles.ts";
import {
  classifyHeapPressure,
  type HeapPressureLevel,
  lowerHeapPressure,
  oldGenerationLimitBytes,
} from "./heap_pressure.ts";

export const DEFAULT_HEAP_PRESSURE_INTERVAL_MS = 5_000;

// a forced collection waits this many times as long as the last one took, so
// they stay under a twentieth of serve's time
const COLLECTION_REST_FACTOR = 20;

export interface HeapPressureReading {
  readonly level: HeapPressureLevel;
  /** what survived the last forced collection; null before the first */
  readonly liveHeapBytes: number | null;
  readonly liveHeapReadAt: string | null;
  readonly heapUsedBytes: number;
  readonly heapLimitBytes: number;
  readonly loadedBundleVersions: number;
  readonly replacedBundleVersions: number;
}

/** the last live reading, unless V8 has since collected below it */
export function heapInUseBytes(reading: HeapPressureReading): number {
  return Math.min(
    reading.liveHeapBytes ?? reading.heapUsedBytes,
    reading.heapUsedBytes,
  );
}

export interface HeapPressureMonitorOptions {
  heapUsedBytes: () => number;
  heapSizeLimitBytes: () => number;
  /** forces a full collection; undefined when that is not possible */
  liveHeapBytes: () => number | undefined;
  bundles: () => LoadedBundleCounts;
  bundleReplacements: () => number;
  onLevelChange: (reading: HeapPressureReading) => void;
  /** called on every tick spent at critical or urgent */
  onRestartNeeded: (reading: HeapPressureReading) => void;
  onError: (error: unknown) => void;
  intervalMs?: number;
  now?: () => number;
  setTimeout?: (fn: () => void, delayMs: number) => number;
  clearTimeout?: (id: number) => void;
  unrefTimer?: (id: number) => void;
}

/**
 * raw heap use counts garbage V8 has not collected yet, so only a reading taken
 * after a forced collection can ask for a restart; one is forced only when
 * bundles were replaced since the last, the growth a restart undoes
 */
export class HeapPressureMonitor {
  readonly #options: HeapPressureMonitorOptions;
  readonly #intervalMs: number;
  readonly #now: () => number;
  readonly #setTimeout: (fn: () => void, delayMs: number) => number;
  readonly #clearTimeout: (id: number) => void;
  readonly #unrefTimer: (id: number) => void;
  #timer: number | null = null;
  #stopped = false;
  #level: HeapPressureLevel = "normal";
  #live: { bytes: number; at: string } | null = null;
  #replacementsAtReading = 0;
  #nextCollectionAt = -Infinity;

  constructor(options: HeapPressureMonitorOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? DEFAULT_HEAP_PRESSURE_INTERVAL_MS;
    this.#now = options.now ?? (() => performance.now());
    this.#setTimeout = options.setTimeout ??
      ((fn, delayMs) =>
        globalThis.setTimeout(fn, delayMs) as unknown as number);
    this.#clearTimeout = options.clearTimeout ??
      ((id) => globalThis.clearTimeout(id));
    this.#unrefTimer = options.unrefTimer ?? ((id) => Deno.unrefTimer(id));
  }

  start(): void {
    if (this.#stopped || this.#timer !== null) return;
    this.#arm();
  }

  /** for good: a shutdown that has begun must never become a restart */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) this.#clearTimeout(this.#timer);
    this.#timer = null;
  }

  reading(): HeapPressureReading {
    const { loaded, replaced } = this.#options.bundles();
    return {
      level: this.#level,
      liveHeapBytes: this.#live?.bytes ?? null,
      liveHeapReadAt: this.#live?.at ?? null,
      heapUsedBytes: this.#options.heapUsedBytes(),
      heapLimitBytes: oldGenerationLimitBytes(
        this.#options.heapSizeLimitBytes(),
      ),
      loadedBundleVersions: loaded,
      replacedBundleVersions: replaced,
    };
  }

  #arm(): void {
    const id = runDetached(() =>
      this.#setTimeout(() => {
        if (this.#timer !== id) return;
        try {
          this.#check();
        } catch (error) {
          this.#options.onError(error);
        }
        if (!this.#stopped) this.#arm();
      }, this.#intervalMs)
    );
    this.#timer = id;
    this.#unrefTimer(id);
  }

  #check(): void {
    const level = this.#judge();
    const changed = level !== this.#level;
    this.#level = level;
    if (changed) this.#options.onLevelChange(this.reading());
    if (level === "critical" || level === "urgent") {
      this.#options.onRestartNeeded(this.reading());
    }
  }

  #judge(): HeapPressureLevel {
    const limit = oldGenerationLimitBytes(this.#options.heapSizeLimitBytes());
    const raw = classifyHeapPressure(this.#options.heapUsedBytes(), limit);
    if (raw === "normal") return "normal";
    // never bundles() before the collection: counting keeps what it counts
    const replacements = this.#options.bundleReplacements();
    const startedAt = this.#now();
    if (
      replacements <= this.#replacementsAtReading ||
      startedAt < this.#nextCollectionAt
    ) {
      // live heap never exceeds raw, so a raw reading may lower the level
      return lowerHeapPressure(this.#level, raw);
    }
    const live = this.#options.liveHeapBytes();
    this.#replacementsAtReading = replacements;
    // garbage may explain a raw reading, so alone it warns and never restarts
    if (live === undefined) return "warning";
    const endedAt = this.#now();
    this.#nextCollectionAt = endedAt +
      (endedAt - startedAt) * COLLECTION_REST_FACTOR;
    this.#live = { bytes: live, at: new Date().toISOString() };
    // with every replaced version collected, a restart would free nothing
    return this.#options.bundles().replaced === 0
      ? "normal"
      : classifyHeapPressure(live, limit);
  }
}
