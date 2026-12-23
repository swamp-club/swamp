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

import type {
  RunModelOptions,
  RunModelResult,
} from "../domain/models/model.ts";
import type { RemoteRunModel } from "../domain/remote/remote_dispatch.ts";

function ended(): RunModelResult {
  return {
    ok: false,
    error: { message: "The step that called runModel has ended" },
  };
}

/**
 * the runs one dispatch attempt started for its worker; none may outlive the
 * attempt, since the step's locks are released after it
 */
export class DispatchNestedRuns {
  readonly #run: RemoteRunModel;
  readonly #beforeRun: () => Promise<void>;
  readonly #running = new Set<Promise<unknown>>();
  readonly #lost = new AbortController();
  #open = true;

  constructor(run: RemoteRunModel, beforeRun: () => Promise<void>) {
    this.#run = run;
    this.#beforeRun = beforeRun;
  }

  start(
    options: RunModelOptions,
    signal: AbortSignal,
  ): Promise<RunModelResult> {
    if (!this.#open) return Promise.resolve(ended());
    const either = AbortSignal.any([signal, this.#lost.signal]);
    const running = (async () => {
      await this.#beforeRun();
      if (either.aborted) return ended();
      return await this.#run(options, either);
    })();
    const settled = () => void this.#running.delete(running);
    this.#running.add(running);
    running.then(settled, settled);
    return running;
  }

  /** refuses further calls, then waits; `cancel` when no worker is waiting */
  async end(cancel: boolean): Promise<void> {
    this.#open = false;
    if (cancel) this.#lost.abort();
    while (this.#running.size > 0) {
      await Promise.allSettled(this.#running);
    }
  }
}
