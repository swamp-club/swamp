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
import { Data } from "../../../domain/data/data.ts";
import { ModelType } from "../../../domain/models/model_type.ts";
import { CatalogStore } from "../../persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../persistence/unified_data_repository.ts";
import { swampPath } from "../../persistence/paths.ts";

/** one step a v2 store went through, replayable through v2's own writers */
export type V2StoreStep =
  | {
    readonly kind: "save";
    readonly model: number;
    readonly name: number;
    readonly bytes: number;
    readonly keep: number;
  }
  | { readonly kind: "append"; readonly model: number; readonly name: number }
  | {
    readonly kind: "delete_version";
    readonly model: number;
    readonly name: number;
    readonly back: number;
  }
  | {
    readonly kind: "delete_name";
    readonly model: number;
    readonly name: number;
  }
  | { readonly kind: "gc"; readonly model: number }
  | {
    readonly kind: "legacy_latest";
    readonly model: number;
    readonly name: number;
  };

export interface V2StoreFixture {
  /** the repository directory; the v2 datastore is its .swamp */
  readonly repoDir: string;
  readonly datastoreRoot: string;
  readonly types: readonly ModelType[];
  readonly modelIds: readonly string[];
  /** replays more steps into the same store, as writers during a rehearsal */
  apply(steps: readonly V2StoreStep[]): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const TYPES = ["test/fixture", "@swamp/aws/ec2"].map((t) =>
  ModelType.create(t)
);
const MODEL_IDS = [
  "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11",
  "5f1e2d3c-4b5a-4968-8778-695a4b3c2d1e",
  "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
];
const NAMES = ["vpc", "subnet", "state", "report"];

function bytesOf(
  step: { model: number; name: number },
  n: number,
  salt: string,
) {
  // deterministic, distinct per step, sized to cross the inline limit at times
  const text = `${salt}:${step.model}:${step.name}:`.padEnd(
    Math.max(1, n),
    String.fromCharCode(97 + (n % 26)),
  );
  return new TextEncoder().encode(text);
}

/** a v2 store built by v2's real writers, in a temp directory of its own */
export async function v2StoreFixture(
  steps: readonly V2StoreStep[],
): Promise<V2StoreFixture> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-v2-fixture-" });
  const datastoreRoot = swampPath(repoDir);
  await Deno.mkdir(join(datastoreRoot, "data"), { recursive: true });
  const catalog = new CatalogStore(join(datastoreRoot, "data", "_catalog.db"));
  const repo = new FileSystemUnifiedDataRepository(repoDir, undefined, catalog);
  let salt = 0;
  const target = (step: { model: number }) => ({
    type: TYPES[step.model % TYPES.length],
    modelId: MODEL_IDS[step.model % MODEL_IDS.length],
  });
  const apply = async (more: readonly V2StoreStep[]) => {
    for (const step of more) {
      const { type, modelId } = target(step);
      const name = "name" in step ? NAMES[step.name % NAMES.length] : "";
      try {
        switch (step.kind) {
          case "save": {
            const data = Data.create({
              name,
              contentType: "text/plain",
              lifetime: "infinite",
              garbageCollection: Math.max(1, step.keep),
              tags: { type: "resource", fixture: String(step.model) },
              ownerDefinition: {
                ownerType: "model-method",
                ownerRef: `${type.normalized}:fixture`,
              },
            });
            await repo.save(
              type,
              modelId,
              data,
              bytesOf(step, step.bytes, `${salt++}`),
            );
            break;
          }
          case "append":
            await repo.append(
              type,
              modelId,
              name,
              bytesOf(step, 8, `+${salt++}`),
            );
            break;
          case "delete_version": {
            const versions = await repo.listVersions(type, modelId, name);
            const version = versions[versions.length - 1 - step.back];
            if (version !== undefined) {
              await repo.delete(type, modelId, name, version);
            }
            break;
          }
          case "delete_name":
            await repo.delete(type, modelId, name);
            break;
          case "gc":
            await repo.collectGarbage(type, modelId);
            break;
          case "legacy_latest": {
            const dir = join(
              datastoreRoot,
              "data",
              type.toDirectoryPath(),
              modelId,
              name,
            );
            const versions = await repo.listVersions(type, modelId, name);
            const latest = versions[versions.length - 1];
            if (latest === undefined) break;
            await Deno.remove(join(dir, "latest")).catch(() => {});
            await Deno.symlink(String(latest), join(dir, "latest"));
            break;
          }
        }
      } catch (error) {
        // a step v2 itself refuses (an append with nothing to append to) is
        // part of a random history, not a fixture failure
        if (!(error instanceof Error)) throw error;
      }
    }
  };
  await apply(steps);
  return {
    repoDir,
    datastoreRoot,
    types: TYPES,
    modelIds: MODEL_IDS,
    apply,
    async [Symbol.asyncDispose]() {
      catalog.close();
      await Deno.remove(repoDir, { recursive: true }).catch((error) => {
        if (Deno.build.os !== "windows") throw error;
      });
    },
  };
}
