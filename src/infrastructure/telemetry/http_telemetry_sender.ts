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
  TelemetryFlushResult,
  TelemetrySender,
} from "../../domain/telemetry/telemetry_sender.ts";
import type { TelemetryEntry } from "../../domain/telemetry/telemetry_entry.ts";

export class HttpTelemetrySender implements TelemetrySender {
  constructor(
    private readonly endpointUrl: string,
    private readonly userAgent?: string,
  ) {}

  async sendBatch(
    entries: TelemetryEntry[],
    distinctId: string,
    repoId?: string,
    authToken?: string,
    signal?: AbortSignal,
  ): Promise<TelemetryFlushResult> {
    // insert_id is the ingest idempotency key, so a re-POST is deduplicated
    // rather than counted twice; endpoint is local spool routing, not event
    // data
    // the entry's own ids win: the sender may be draining entries other
    // commands recorded, and one stamped without a repo id is sent without one
    const events = entries.map((entry) => {
      const {
        endpoint: _endpoint,
        repoId: entryRepoId,
        distinctId: entryDistinctId,
        ...data
      } = entry.toData();
      const sentRepoId = entryDistinctId === undefined
        ? entryRepoId ?? repoId
        : entryRepoId;
      return {
        event: "cli_invocation",
        distinct_id: entryDistinctId ?? distinctId,
        insert_id: entry.id,
        properties: {
          ...data,
          ...(sentRepoId ? { $repo_id: sentRepoId } : {}),
        },
      };
    });

    const body = events.length === 1
      ? JSON.stringify(events[0])
      : JSON.stringify({ events });

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(authToken ? { "x-api-key": authToken } : {}),
        ...(this.userAgent ? { "User-Agent": this.userAgent } : {}),
      };

      const fetchSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000);

      const response = await fetch(`${this.endpointUrl}/ingest`, {
        method: "POST",
        headers,
        body,
        // a followed redirect would carry x-api-key to the host it names
        redirect: "manual",
        signal: fetchSignal,
      });
      await response.body?.cancel();
      if (response.status === 202) {
        return { ok: true };
      }
      return { ok: false, reason: `HTTP ${response.status}` };
    } catch (error: unknown) {
      if (
        error instanceof DOMException &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        return { ok: false, reason: "timeout" };
      }
      return { ok: false, reason: "network error" };
    }
  }
}
