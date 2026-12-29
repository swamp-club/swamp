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

import type { DatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import { vaultlessRefusingEvaluate } from "../../domain/expressions/expression_evaluation_service.ts";
import { getAutoResolver } from "../../domain/extensions/auto_resolver_context.ts";
import { resolveEventSourceType } from "../../domain/extensions/extension_auto_resolver.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { isReloading } from "../extension_reload.ts";
import type { ConnectionContext } from "../handlers/shared.ts";
import type { HealthSnapshotEventSource } from "../health_collector.ts";
import { serveRunPublisher, sleepFor } from "../run_publisher.ts";
import type { MergedServeOptions } from "../serve_config.ts";
import { createSignalSender } from "../signal_sender.ts";
import { auditEventSourceNotice } from "../trigger_audit.ts";
import {
  buildEventSource,
  currentEventSourceCode,
} from "./event_source_builder.ts";
import { foreseenSignalRefusal } from "./event_source_access.ts";
import { configuredEventSources } from "./event_source_config.ts";
import {
  EventSourceHost,
  type EventSourceStatus,
} from "./event_source_host.ts";
import type { SourcePlacements } from "./source_placements.ts";

const logger = getSwampLogger(["serve", "event-sources"]);

export interface ServeEventSourcesDeps {
  readonly ctx: ConnectionContext;
  readonly settings: MergedServeOptions;
  readonly repoDir: string;
  readonly datastoreConfig: DatastoreConfig;
  readonly defaultVault: string | undefined;
  /** the check that lets this instance fire lifecycle triggers */
  readonly leads: () => boolean;
  readonly trustedCollectives: () => readonly string[];
  readonly placements: Pick<SourcePlacements, "take">;
  /** writes one line of --json output; absent in log mode */
  readonly writeJsonLine?: (line: string) => void;
}

/** the host holds no timer or connection until it leads and has a source, so serve always builds it */
export function createServeEventSources(
  deps: ServeEventSourcesDeps,
): EventSourceHost {
  const { ctx, repoDir, datastoreConfig } = deps;
  return new EventSourceHost(configuredEventSources(deps.settings), {
    place: (entry, options) => deps.placements.take(entry, options),
    build: (entry, placement) =>
      buildEventSource(entry, {
        ...(placement === undefined ? {} : { placement }),
        resolveType: (type) => resolveEventSourceType(type, getAutoResolver()),
        trustedCollectives: deps.trustedCollectives,
        openVault: () =>
          VaultService.fromRepository(repoDir, {
            defaultVaultName: deps.defaultVault,
          }),
      }),
    leads: deps.leads,
    typesSettled: () => !isReloading(),
    currentCode: async (type) => {
      await eventSourceTypeRegistry.ensureTypeLoaded(type);
      return currentEventSourceCode(type);
    },
    sender: createSignalSender(ctx),
    evaluate: vaultlessRefusingEvaluate(),
    publisher: (signal) =>
      serveRunPublisher(repoDir, ctx.repoContext, datastoreConfig, signal, {
        slow: (error) =>
          logger
            .warn`An event waits for the datastore's bucket and is not acknowledged until the run it started is saved there: ${error}`,
        resumed: () =>
          logger.info`The datastore's bucket answers again; the event goes on`,
      }),
    foreseenRefusal: (entry) =>
      foreseenSignalRefusal(ctx, entry.signal.workflow),
    clock: { now: Date.now, sleep: sleepFor },
    onNotice: (entry, notice) => {
      auditEventSourceNotice(ctx, entry, notice);
      if (notice.kind === "ended" && notice.reason === "stopped") {
        deps.writeJsonLine?.(JSON.stringify({
          status: "event_source_stopped",
          source: entry.name,
          type: entry.type,
          workflow: entry.signal.workflow,
          code: notice.code,
          ...(notice.event !== undefined
            ? { event: JSON.parse(notice.event) }
            : {}),
          ...(notice.worker !== undefined ? { worker: notice.worker } : {}),
          message: notice.message,
        }));
      }
    },
  });
}

export function eventSourceHealth(
  statuses: readonly EventSourceStatus[],
): HealthSnapshotEventSource[] {
  const iso = (ms: number) => new Date(ms).toISOString();
  return statuses.map((status) => ({
    name: status.name,
    type: status.type,
    workflow: status.workflow,
    state: status.state,
    worker: status.worker ?? null,
    waitingFor: status.waitingFor ?? null,
    lastEventAt: status.lastEventAt === undefined
      ? null
      : iso(status.lastEventAt),
    restarts: status.restarts,
    waiting: status.waiting === undefined ? null : {
      code: status.waiting.code,
      since: iso(status.waiting.since),
      event: status.waiting.event,
    },
    lastError: status.lastError ?? null,
  }));
}
