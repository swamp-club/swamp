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
import type { AuditSink } from "./audit_sink.ts";

const logger = getSwampLogger(["serve", "audit", "hot-reload"]);

/** the part of AuditEmitter a reload needs */
export interface AuditSinkHost {
  flush(): Promise<void>;
  replaceSinks(sinks: AuditSink[]): void;
}

export class AuditSinkHotReloader {
  readonly #host: AuditSinkHost;
  readonly #fixedSinks: readonly AuditSink[];
  #externalSinks: readonly AuditSink[];

  constructor(
    host: AuditSinkHost,
    fixedSinks: readonly AuditSink[],
    externalSinks: readonly AuditSink[],
  ) {
    this.#host = host;
    this.#fixedSinks = fixedSinks;
    this.#externalSinks = externalSinks;
  }

  /** a failed build throws and leaves the running sinks untouched */
  async reload(build: () => Promise<AuditSink[]>): Promise<number> {
    const next = await build();
    // a sink this reload removes still records the reload itself
    await this.#host.flush();
    const retired = this.#externalSinks;
    const sinks = [...this.#fixedSinks, ...next];
    // swap before closing: a closed sink accepts events and drops them
    this.#host.replaceSinks(sinks);
    this.#externalSinks = next;
    await closeAuditSinks(retired);
    return sinks.length;
  }
}

export async function closeAuditSinks(
  sinks: readonly AuditSink[],
): Promise<void> {
  for (const sink of sinks) {
    try {
      await sink.flush();
    } catch (error: unknown) {
      logger.warn("Audit sink {sink} flush failed while closing it: {error}", {
        sink: sink.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await sink.close();
    } catch (error: unknown) {
      logger.warn("Audit sink {sink} close failed: {error}", {
        sink: sink.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
