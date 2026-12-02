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

import { join, relative, SEPARATOR } from "@std/path";
import { walk } from "@std/fs";
import { stringify as stringifyYaml } from "@std/yaml";
import { Data } from "../src/domain/data/data.ts";
import type { OutboxEntry } from "../src/domain/datastore_v3/commit_outbox.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import {
  dataVersionOp,
  type Op,
  putOp,
} from "../src/domain/datastore_v3/op.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { PendingWrites } from "../src/domain/datastore_v3/pending_writes.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  base64,
  metadata,
  MODEL_TYPE,
  modelCommit,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import type { SqliteReadModel } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import {
  TouchedScopeJournal,
  touchedScopeOf,
} from "../src/infrastructure/datastore_v3/touched_scope_journal.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import {
  catalogV3Path,
  readCatalog,
  type V3Env,
  withV3Env,
} from "./datastore_v3_read_model_helpers.ts";

export const ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
export const PARTITION = partitionOf({
  kind: "model",
  type: MODEL_TYPE,
  id: ID,
});
export const ENDED = "ended-offline-command";
export const CUT = "cut-writer";
const TRACKING_START = new Date(1_000);

export function nameDir(name: string): string {
  return `data/${MODEL_TYPE.normalized}/${ID}/${name}`;
}

export function intent(name: string, version: number) {
  return createIntent(
    {
      kind: "data.save",
      name,
      version,
      model: modelRef(MODEL_TYPE, ID),
    } as never,
  );
}

export async function saveOps(name: string, version: number): Promise<Op[]> {
  return [
    await putOp({
      intent: intent(name, version),
      key: RecordKey.create(`${nameDir(name)}/${version}/raw`),
      inline: base64(`${name}@${version} committed`),
    }),
    await putOp({
      intent: intent(name, version),
      key: RecordKey.create(`${nameDir(name)}/${version}/metadata.yaml`),
      inline: base64(stringifyYaml(metadata(name, version))),
    }),
    dataVersionOp({
      key: RecordKey.create(`${nameDir(name)}/${version}/metadata.yaml`),
      metadata: metadata(name, version) as never,
    }),
    await putOp({
      intent: intent(name, version),
      key: RecordKey.create(`${nameDir(name)}/latest`),
      inline: base64(String(version)),
    }),
  ];
}

export function repoData(name: string): Data {
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test" },
  });
}

export async function backdate(root: string, at: Date): Promise<void> {
  for await (const entry of walk(join(root, "data"), { includeDirs: false })) {
    await Deno.utime(entry.path, at, at);
  }
}

export async function fileText(
  root: string,
  key: string,
): Promise<string | null> {
  try {
    return await Deno.readTextFile(join(root, ...key.split("/")));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** the files a command wrote under these keys, as the outbox holds them */
export async function queuedEntry(
  root: string,
  keys: readonly { name: string; version: number }[],
  unitId: string,
  sequence: number,
  state: OutboxEntry["state"] = "offline",
): Promise<OutboxEntry> {
  const ops: Op[] = [];
  for (const { name, version } of keys) {
    const dir = join(root, ...nameDir(name).split("/"), String(version));
    for await (const entry of walk(dir, { includeDirs: false })) {
      const key = relative(root, entry.path).split(SEPARATOR).join("/");
      ops.push(
        await putOp({
          intent: intent(name, version),
          key: RecordKey.create(key),
          inline: bytesBase64(await Deno.readFile(entry.path)),
        }),
      );
    }
    // the version's catalog row, as a real save's commit carries it
    ops.push(dataVersionOp({
      key: RecordKey.create(`${nameDir(name)}/${version}/metadata.yaml`),
      metadata: metadata(name, version) as never,
    }));
    ops.push(
      await putOp({
        intent: intent(name, version),
        key: RecordKey.create(`${nameDir(name)}/latest`),
        inline: bytesBase64(
          await Deno.readFile(
            join(root, ...nameDir(name).split("/"), "latest"),
          ),
        ),
      }),
    );
  }
  return {
    commit: modelCommit(100 + sequence, ops, {
      partition: PARTITION,
      txnId: `queued-${sequence}`,
    }),
    unitId,
    base: { seq: 0, txnId: undefined },
    sequence,
    createdAt: 0,
    ...(state === undefined ? {} : { state }),
  };
}

export interface Checkout {
  readonly env: V3Env;
  readonly root: string;
  readonly since: number;
  readonly catalog: CatalogStore;
  /** a repository writing as one writer, its journal rows under its token */
  writer(instance: string, unitId: string): {
    readonly repo: FileSystemUnifiedDataRepository;
    readonly journal: TouchedScopeJournal;
  };
}

/** names committed at v1, caught up, then left older than the cut writer */
export async function withCheckout(
  committed: readonly string[],
  fn: (checkout: Checkout) => Promise<void>,
): Promise<void> {
  await withV3Env(async (env) => {
    let seq = 0;
    for (const name of committed) {
      seq++;
      await env.store.append(
        modelCommit(seq, await saveOps(name, 1), {
          partition: PARTITION,
          txnId: `h-${seq}`,
        }),
      );
    }
    const readModel = env.openReadModel({ clock: () => TRACKING_START });
    try {
      await readModel.catchUp(AbortSignal.timeout(30_000));
    } finally {
      await readModel.close();
    }
    const root = env.cacheRoot("");
    await backdate(root, new Date(Date.now() - 600_000));
    const catalog = new CatalogStore(catalogV3Path(env));
    const journals: TouchedScopeJournal[] = [];
    try {
      await fn({
        env,
        root,
        since: Date.now() - 60_000,
        catalog,
        writer: (instance, unitId) => {
          const journal = new TouchedScopeJournal(catalogV3Path(env), instance);
          journals.push(journal);
          const repo = new FileSystemUnifiedDataRepository(
            env.repoDir,
            undefined,
            catalog,
            (path?: string) => {
              const scope = path === undefined
                ? undefined
                : touchedScopeOf(root, path);
              if (scope !== undefined) journal.record(unitId, "", scope);
              return Promise.resolve();
            },
          );
          return { repo, journal };
        },
      });
    } finally {
      for (const journal of journals) journal.close();
      catalog.close();
    }
  });
}

/** what teardown leaves for a command whose entries are still queued */
export async function pinQueued(
  env: V3Env,
  names: readonly string[],
  unitId: string,
): Promise<void> {
  const readModel = env.openReadModel({ clock: () => TRACKING_START });
  try {
    await readModel.releaseDirtyNames(
      names.map((name, i) => ({
        namespace: "",
        type: MODEL_TYPE.normalized,
        modelId: ID,
        name,
        partition: PARTITION.toString(),
        txnId: `queued-${i}`,
      })),
      () => Promise.resolve(false),
      [unitId],
    );
  } finally {
    await readModel.close();
  }
}

/** a read model that shows queued writes again after recovery, as a checkout's does */
export function recoveringReadModel(
  env: V3Env,
  entries: readonly OutboxEntry[],
  foreignOf: (entry: OutboxEntry) => ReadonlySet<string> | "all" = () =>
    new Set(),
): SqliteReadModel {
  return env.openReadModel({
    queuedOverlay: (namespace) =>
      Promise.resolve(
        entries
          .filter((entry) =>
            entry.commit.namespace === namespace &&
            entry.abandonedAt === undefined && entry.state === "offline"
          )
          .map((entry) => ({
            commit: entry.commit,
            foreignKeys: foreignOf(entry),
          })),
      ),
  });
}

export function recoverOptions(
  since: number,
  entries: readonly OutboxEntry[],
  peers: { live?: string[]; marked?: string[] } = {},
): Parameters<SqliteReadModel["recover"]>[1] {
  return {
    since,
    admits: () => true,
    signal: AbortSignal.timeout(30_000),
    entry: "interrupted_writer",
    targeted: true,
    journaled: true,
    instance: CUT,
    liveInstances: peers.live ?? [],
    deadInstances: [CUT],
    markedInstances: peers.marked ?? [CUT, ...(peers.live ?? [])],
    pending: PendingWrites.of(entries),
  };
}

export async function recoverPath(
  readModel: SqliteReadModel,
  options: Parameters<SqliteReadModel["recover"]>[1],
): Promise<{ path: unknown; fallback: unknown }> {
  let found = { path: undefined as unknown, fallback: undefined as unknown };
  await withCapturedSpans(async (spans) => {
    await readModel.recover("", options);
    const attributes =
      findSpan(spans, "swamp.datastore.v3.readmodel.recover").attributes;
    found = {
      path: attributes["swamp.datastore.v3.readmodel.recover.path"],
      fallback: attributes["swamp.datastore.v3.readmodel.recover.fallback"],
    };
  });
  return found;
}

export function catalogVersions(env: V3Env, name: string): {
  versions: number[];
  latest: number | undefined;
} {
  const rows = readCatalog(catalogV3Path(env)).rows
    .filter((row) => row.data_name === name);
  return {
    versions: rows.map((row) => Number(row.version)),
    latest: rows.find((row) => row.is_latest === 1)?.version as
      | number
      | undefined,
  };
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function bytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
