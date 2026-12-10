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

import { join } from "@std/path";
import { Data } from "../../domain/data/data.ts";
import type { DataQueryService } from "../../domain/data/data_query_service.ts";
import type { ForeignContentFetcher } from "../../domain/data/repositories.ts";
import { ENROLLMENT_TOKEN_MODEL_TYPE } from "../../domain/models/worker/enrollment_token_model.ts";
import type { CatalogRow } from "../../infrastructure/persistence/catalog_store.ts";
import { createRepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";

export const LOCAL_NS = "team-a";
export const FOREIGN_NS = "team-b";

export interface TokenBodyFields {
  createdAt: string;
  secretKey: string;
  vaultName?: string;
  state?: string;
}

export function tokenBody(name: string, fields: TokenBodyFields) {
  return {
    name,
    state: fields.state ?? "unused",
    createdAt: fields.createdAt,
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: fields.vaultName ?? "local-vault",
    secretKey: fields.secretKey,
    maxEnrollments: 1,
    bindings: [],
  };
}

export interface TokenCatalog extends AsyncDisposable {
  readonly queryService: DataQueryService;
  /** every foreign body the query service asked for, as namespace:path */
  readonly foreignFetches: string[];
  saveLocalToken(name: string, fields: TokenBodyFields): Promise<void>;
  plantForeignToken(name: string, fields: TokenBodyFields): void;
}

/** a team-a repository whose catalog also holds team-b rows, as after a pull */
export async function createTokenCatalog(): Promise<TokenCatalog> {
  const root = await Deno.makeTempDir({ prefix: "swamp-token-catalog-" });
  const repoDir = join(root, "repo");
  await Deno.mkdir(repoDir);
  const foreignBodies = new Map<string, Uint8Array>();
  const foreignFetches: string[] = [];
  const fetcher: ForeignContentFetcher = (namespace, relPath) => {
    foreignFetches.push(`${namespace}:${relPath}`);
    for (const [modelId, bytes] of foreignBodies) {
      if (relPath.includes(modelId)) return Promise.resolve(bytes);
    }
    return Promise.resolve(null);
  };
  const repo = createRepositoryContext({
    repoDir,
    enableIndexing: false,
    namespace: LOCAL_NS,
    fetchForeignContent: fetcher,
  });
  const catalog = repo.catalogStore;
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));

  return {
    queryService: repo.dataQueryService,
    foreignFetches,
    saveLocalToken: async (name, fields) => {
      await repo.unifiedDataRepo.save(
        ENROLLMENT_TOKEN_MODEL_TYPE,
        crypto.randomUUID(),
        Data.create({
          name: "token-main",
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource", modelName: name, specName: "token" },
          ownerDefinition: {
            ownerType: "model-method",
            ownerRef: `${ENROLLMENT_TOKEN_MODEL_TYPE.normalized}:${name}`,
          },
        }),
        encode(tokenBody(name, fields)),
      );
    },
    plantForeignToken: (name, fields) => {
      const modelId = crypto.randomUUID();
      const bytes = encode(tokenBody(name, fields));
      foreignBodies.set(modelId, bytes);
      const row: CatalogRow = {
        namespace: FOREIGN_NS,
        type_normalized: ENROLLMENT_TOKEN_MODEL_TYPE.normalized,
        model_id: modelId,
        data_name: "token-main",
        id: crypto.randomUUID(),
        version: 1,
        is_latest: 1,
        is_step_latest: 1,
        model_name: name,
        spec_name: "token",
        data_type: "resource",
        content_type: "application/json",
        lifetime: "infinite",
        garbage_collection: "10",
        lifecycle: "active",
        owner_type: "model-method",
        streaming: 0,
        size: bytes.length,
        created_at: fields.createdAt,
        tags: JSON.stringify({
          type: "resource",
          modelName: name,
          specName: "token",
        }),
        owner_ref: "",
        workflow_run_id: "",
        workflow_name: "",
        job_name: "",
        step_name: "",
        source: "",
      };
      catalog.bulkUpsertForeign(FOREIGN_NS, [row]);
    },
    [Symbol.asyncDispose]: async () => {
      catalog.close();
      if (Deno.build.os === "windows") {
        await Deno.remove(root, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(root, { recursive: true });
      }
    },
  };
}
