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

import type { SourceEvent } from "../domain/event_sources/event_source.ts";
import { RefusedEvent } from "../domain/event_sources/source_event.ts";
import {
  EmitEventParamsSchema,
  RemoteMethod,
  SOURCE_RUN_UNKNOWN,
  type SourceConfigResponse,
} from "../domain/remote/protocol.ts";
import { type RpcChannel, RpcError } from "../domain/remote/rpc_channel.ts";
import { generateOpaqueToken } from "../domain/remote/session_credential.ts";
import { parseUntrustedOrThrow } from "../domain/untrusted_parse.ts";

export interface SourceRunRequest {
  readonly worker: string;
  /** the connection the run is given to: it counts on no other */
  readonly channel: RpcChannel;
  readonly bundleFingerprint: string;
  readonly config: SourceConfigResponse;
  readonly emit: (event: SourceEvent) => Promise<void>;
}

export interface SourceRun extends SourceRunRequest {
  readonly id: string;
  /** unlike a dispatch's, it is known here only, so no dispatch route takes it */
  readonly credential: string;
}

/** the sources running on workers, each from its start until it is closed */
export class SourceRuns {
  readonly #byId = new Map<string, SourceRun>();
  readonly #byCredential = new Map<string, SourceRun>();

  open(request: SourceRunRequest): SourceRun {
    const run: SourceRun = {
      ...request,
      id: crypto.randomUUID(),
      credential: generateOpaqueToken(),
    };
    this.#byId.set(run.id, run);
    this.#byCredential.set(run.credential, run);
    return run;
  }

  /** from here on its emits are refused and its credential opens nothing */
  close(run: SourceRun): void {
    this.#byId.delete(run.id);
    this.#byCredential.delete(run.credential);
  }

  get size(): number {
    return this.#byId.size;
  }

  forCredential(credential: string): SourceRun | undefined {
    const run = this.#byCredential.get(credential);
    // a revoked worker's channel closes before the run on it has ended
    return run === undefined || run.channel.closed ? undefined : run;
  }

  registerHandlers(channel: RpcChannel, worker: string): void {
    channel.register(RemoteMethod.emitEvent, async (raw) => {
      const { runId, emitted } = parseUntrustedOrThrow(
        EmitEventParamsSchema,
        raw,
      );
      const run = this.#byId.get(runId);
      // a closed channel still hands over the frames that reach it
      if (
        run === undefined || run.worker !== worker ||
        run.channel !== channel || channel.closed
      ) {
        throw new RpcError({
          code: SOURCE_RUN_UNKNOWN,
          message: "This worker runs no such event source",
        });
      }
      await run.emit(
        "refused" in emitted
          ? new RefusedEvent(emitted.refused.id, emitted.refused.problem)
          // the emitter checks it, as it does what a source in serve emits
          : emitted.event as SourceEvent,
      );
      return {};
    });
  }
}
