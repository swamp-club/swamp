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

import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  heapInUseBytes,
  type HeapPressureReading,
} from "./heap_pressure_monitor.ts";

const logger = getSwampLogger(["serve", "heap"]);
const MB = 1_000_000;

export interface HeapPressureRestartDeps {
  /** restart-on-heap-pressure as last loaded or reloaded */
  readonly enabled: () => boolean;
  readonly shuttingDown: () => boolean;
  /** whether this node may restart now, after its peers have had their turn */
  readonly takeTurn: () => Promise<boolean>;
  readonly restart: () => Promise<void>;
}

export class HeapPressureRestart {
  readonly #deps: HeapPressureRestartDeps;
  #askingForTurn = false;

  constructor(deps: HeapPressureRestartDeps) {
    this.#deps = deps;
  }

  levelChanged(reading: HeapPressureReading): void {
    const used = Math.round(heapInUseBytes(reading) / MB);
    const limit = Math.round(reading.heapLimitBytes / MB);
    const replaced = reading.replacedBundleVersions;
    if (reading.level === "normal") {
      logger.info`Heap use is back to normal: ${used} MB of ${limit} MB`;
    } else if (this.#deps.enabled()) {
      logger
        .warn`Extension reloads are filling the heap: ${used} MB of ${limit} MB in use, replaced bundle versions still loaded: ${replaced}. An extension may keep its old versions, for example with a timer it starts as it loads. Serve drains and exits for its supervisor to restart it before the heap is full`;
    } else {
      logger
        .warn`Extension reloads are filling the heap: ${used} MB of ${limit} MB in use, replaced bundle versions still loaded: ${replaced}. An extension may keep its old versions, for example with a timer it starts as it loads. Serve crashes when the heap is full. Restart it to free them, or set restart-on-heap-pressure where a supervisor starts serve again`;
    }
  }

  async restartNeeded(reading: HeapPressureReading): Promise<void> {
    if (!this.#mayRestart()) return;
    // a turn that never comes, or a store that hangs, must not cost the drain
    if (reading.level !== "urgent") {
      if (this.#askingForTurn || !await this.#takeTurn()) return;
      // a stop may have been asked for while the store answered
      if (!this.#mayRestart()) return;
    }
    logger
      .warn`Restarting before the heap is full: draining runs, then exiting for the supervisor to start serve again`;
    await this.#deps.restart();
  }

  #mayRestart(): boolean {
    return this.#deps.enabled() && !this.#deps.shuttingDown();
  }

  async #takeTurn(): Promise<boolean> {
    this.#askingForTurn = true;
    try {
      return await this.#deps.takeTurn();
    } catch (error) {
      logger.debug`Could not ask for a turn to restart: ${
        error instanceof Error ? error.message : String(error)
      }`;
      return false;
    } finally {
      this.#askingForTurn = false;
    }
  }
}
