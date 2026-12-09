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

import type { DataQueryService } from "../domain/data/data_query_service.ts";
import type { DataRecord } from "../domain/data/data_record.ts";
import { WorkerStateSchema } from "../domain/models/worker/worker_model.ts";
import type { LibSwampContext } from "../libswamp/context.ts";
import { consumeStream, withDefaults } from "../libswamp/stream.ts";
import {
  type WorkerListDeps,
  workerTokenList,
  type WorkerTokenListEvent,
} from "../libswamp/worker/list.ts";
import type {
  PrunableToken,
  PrunableWorker,
  WorkerPruneDeps,
} from "../libswamp/worker/prune.ts";
import { ownNamespaceTerm } from "./namespace_predicate.ts";
import { workerGcListPredicate } from "./worker_gc_service.ts";

/**
 * The worker and token listings every prune path reads. Both are held to the
 * repo's own namespace: a pulled foreign row must never be previewed, choose
 * a local token's bindings, or drive the delete of a local definition.
 */
export function createWorkerPruneListing(
  dataQueryService: Pick<DataQueryService, "query">,
  namespace: string,
  libCtx: LibSwampContext,
): Pick<WorkerPruneDeps, "listWorkers" | "listTokens"> {
  const tokenListDeps: WorkerListDeps = {
    query: async (predicate) =>
      await dataQueryService.query(
        `${predicate} && ${ownNamespaceTerm(namespace)}`,
        { loadAttributes: true },
      ) as DataRecord[],
  };

  return {
    listWorkers: async () => {
      const records = await dataQueryService.query(
        workerGcListPredicate(namespace),
        { loadAttributes: true },
      ) as DataRecord[];
      return records.flatMap((r): PrunableWorker[] => {
        const parsed = WorkerStateSchema.safeParse(r.attributes);
        if (!parsed.success) return [];
        const s = parsed.data;
        return [{
          name: s.name,
          definitionName: `worker-${s.name}`,
          definitionId: r.modelId,
          status: s.status,
          tokenName: s.tokenName,
          disconnectedAt: s.disconnectedAt,
          lastSeenAt: s.lastSeenAt,
        }];
      });
    },

    listTokens: async () => {
      const tokens: PrunableToken[] = [];
      await consumeStream(
        workerTokenList(libCtx, tokenListDeps),
        withDefaults<WorkerTokenListEvent>({
          completed: (event) => {
            for (const t of event.data.tokens) {
              tokens.push({ name: t.name, bindings: t.bindings });
            }
          },
        }),
      );
      return tokens;
    },
  };
}
