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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join, relative, SEPARATOR } from "@std/path";
import { walk } from "@std/fs";
import { stringify as stringifyYaml } from "@std/yaml";
import { Data } from "../src/domain/data/data.ts";
import { BlobRef } from "../src/domain/datastore_v3/blob_ref.ts";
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
import {
  PendingContentUnavailableError,
  RecoveryDeferredError,
  type SqliteReadModel,
} from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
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

const ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const PARTITION = partitionOf({ kind: "model", type: MODEL_TYPE, id: ID });
const ENDED = "ended-offline-command";
const CUT = "cut-writer";
const TRACKING_START = new Date(1_000);

function nameDir(name: string): string {
  return `data/${MODEL_TYPE.normalized}/${ID}/${name}`;
}

function intent(name: string, version: number) {
  return createIntent(
    {
      kind: "data.save",
      name,
      version,
      model: modelRef(MODEL_TYPE, ID),
    } as never,
  );
}

async function saveOps(name: string, version: number): Promise<Op[]> {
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

function repoData(name: string): Data {
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test" },
  });
}

async function backdate(root: string, at: Date): Promise<void> {
  for await (const entry of walk(join(root, "data"), { includeDirs: false })) {
    await Deno.utime(entry.path, at, at);
  }
}

async function fileText(root: string, key: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(join(root, ...key.split("/")));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** the files a command wrote under these keys, as the outbox holds them */
async function queuedEntry(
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

interface Checkout {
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
async function withCheckout(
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
async function pinQueued(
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

function recoverOptions(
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

async function recoverPath(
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

function catalogVersions(env: V3Env, name: string): {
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

Deno.test("interrupted-writer recovery: a command that ended with writes queued offline is never waited on, and its writes stay (swamp-club#5316)", async () => {
  await withCheckout(["a", "b", "c"], async (checkout) => {
    const { env, root } = checkout;
    // the ended command queued v2 of a and b, as an offline member does
    const ended = checkout.writer(ENDED, "unit-ended");
    await ended.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 queued"));
    await ended.repo.save(MODEL_TYPE, ID, repoData("b"), utf8("b@2 queued"));
    const queued = await queuedEntry(
      root,
      [{ name: "a", version: 2 }, { name: "b", version: 2 }],
      "unit-ended",
      1,
    );
    await pinQueued(env, ["a", "b"], "unit-ended");
    await backdate(root, new Date(Date.now() - 300_000));
    // then a writer that is cut wrote a and c
    const cut = checkout.writer(CUT, "unit-cut");
    await cut.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@3 cut"));
    await cut.repo.save(MODEL_TYPE, ID, repoData("c"), utf8("c@2 cut"));

    const readModel = env.openReadModel();
    try {
      const run = await recoverPath(
        readModel,
        recoverOptions(checkout.since, [queued]),
      );
      assertEquals(run, { path: "targeted", fallback: undefined });
    } finally {
      await readModel.close();
    }
    // the cut writer's versions are gone
    assertEquals(await fileText(root, `${nameDir("a")}/3/raw`), null);
    assertEquals(await fileText(root, `${nameDir("c")}/2/raw`), null);
    assertEquals(await fileText(root, `${nameDir("c")}/latest`), "1");
    // a name both wrote reads as applied; its queued version stays for the flush
    assertEquals(await fileText(root, `${nameDir("a")}/latest`), "1");
    assertEquals(await fileText(root, `${nameDir("a")}/2/raw`), "a@2 queued");
    assertEquals(catalogVersions(env, "a"), { versions: [1], latest: 1 });
    // a queued name the cut writer never touched keeps its queued view
    assertEquals(await fileText(root, `${nameDir("b")}/latest`), "2");
    assertEquals(await fileText(root, `${nameDir("b")}/2/raw`), "b@2 queued");
    assertEquals(catalogVersions(env, "b"), { versions: [1, 2], latest: 2 });
    // the queued unit's rows stay until its entry lands
    const rows = checkout.catalog.touchedScopes();
    assert(rows.some((row) => row.unit_id === "unit-ended"));
    assert(!rows.some((row) => row.unit_id === "unit-cut"));
  });
});

Deno.test("interrupted-writer recovery: a queued file the cut writer rewrote gets the bytes its entry will land (swamp-club#5316)", async () => {
  await withCheckout(["a", "c"], async (checkout) => {
    const { env, root } = checkout;
    const ended = checkout.writer(ENDED, "unit-ended");
    await ended.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 queued"));
    const queued = await queuedEntry(
      root,
      [{ name: "a", version: 2 }],
      "unit-ended",
      1,
    );
    await pinQueued(env, ["a"], "unit-ended");
    await backdate(root, new Date(Date.now() - 300_000));
    // the cut writer appended to the queued version before it was cut
    const cut = checkout.writer(CUT, "unit-cut");
    const raw = join(root, ...nameDir("a").split("/"), "2", "raw");
    cut.journal.record("unit-cut", "", touchedScopeOf(root, raw)!);
    await Deno.writeTextFile(raw, "a@2 queued, then half an append");
    await cut.repo.save(MODEL_TYPE, ID, repoData("c"), utf8("c@2 cut"));

    const readModel = env.openReadModel();
    try {
      const run = await recoverPath(
        readModel,
        recoverOptions(checkout.since, [queued]),
      );
      assertEquals(run.path, "targeted");
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, `${nameDir("a")}/2/raw`), "a@2 queued");
    // the name both wrote reads as applied until its entry lands
    assertEquals(await fileText(root, `${nameDir("a")}/latest`), "1");
    assertEquals(await fileText(root, `${nameDir("c")}/2/raw`), null);
  });
});

Deno.test("interrupted-writer recovery: a queued first version keeps its latest marker, and the cut writer's next version goes (swamp-club#5316)", async () => {
  await withCheckout(["c"], async (checkout) => {
    const { env, root } = checkout;
    const ended = checkout.writer(ENDED, "unit-ended");
    await ended.repo.save(MODEL_TYPE, ID, repoData("d"), utf8("d@1 queued"));
    const queued = await queuedEntry(
      root,
      [{ name: "d", version: 1 }],
      "unit-ended",
      1,
    );
    await pinQueued(env, ["d"], "unit-ended");
    await backdate(root, new Date(Date.now() - 300_000));
    const cut = checkout.writer(CUT, "unit-cut");
    await cut.repo.save(MODEL_TYPE, ID, repoData("d"), utf8("d@2 cut"));

    const readModel = env.openReadModel();
    try {
      const run = await recoverPath(
        readModel,
        recoverOptions(checkout.since, [queued]),
      );
      assertEquals(run.path, "targeted");
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, `${nameDir("d")}/2/raw`), null);
    assertEquals(await fileText(root, `${nameDir("d")}/1/raw`), "d@1 queued");
    assertEquals(await fileText(root, `${nameDir("d")}/latest`), "1");
  });
});

Deno.test("interrupted-writer recovery: a queued file whose content is not in this checkout waits, and every other name is recovered (swamp-club#5316)", async () => {
  await withCheckout(["a", "c"], async (checkout) => {
    const { env, root } = checkout;
    const ended = checkout.writer(ENDED, "unit-ended");
    await ended.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 queued"));
    const key = `${nameDir("a")}/2/raw`;
    // chunked content this checkout never stored
    const missing = BlobRef.create({ sha256: "f".repeat(64), size: 9 });
    const queued: OutboxEntry = {
      commit: modelCommit(101, [
        await putOp({
          intent: intent("a", 2),
          key: RecordKey.create(key),
          blob: missing,
        }),
      ], { partition: PARTITION, txnId: "queued-1" }),
      unitId: "unit-ended",
      base: { seq: 0, txnId: undefined },
      sequence: 1,
      createdAt: 0,
      state: "offline",
    };
    await pinQueued(env, ["a"], "unit-ended");
    await backdate(root, new Date(Date.now() - 300_000));
    const cut = checkout.writer(CUT, "unit-cut");
    const raw = join(root, ...key.split("/"));
    cut.journal.record("unit-cut", "", touchedScopeOf(root, raw)!);
    await Deno.writeTextFile(raw, "torn");
    await cut.repo.save(MODEL_TYPE, ID, repoData("c"), utf8("c@2 cut"));

    const readModel = env.openReadModel();
    try {
      await assertRejects(
        () => readModel.recover("", recoverOptions(checkout.since, [queued])),
        PendingContentUnavailableError,
      );
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, `${nameDir("c")}/2/raw`), null);
    assertEquals(await fileText(root, `${nameDir("a")}/latest`), "1");
    // its rows stay, so the next command recovers it again
    assert(
      checkout.catalog.touchedScopes().some((row) =>
        row.unit_id === "unit-cut"
      ),
    );
  });
});

Deno.test("interrupted-writer recovery: a live writer where the cut writer wrote is still waited on (swamp-club#5316)", async () => {
  await withCheckout(["a"], async (checkout) => {
    const { env, root } = checkout;
    const live = checkout.writer("live-writer", "unit-live");
    await live.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 live"));
    const cut = checkout.writer(CUT, "unit-cut");
    await cut.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@3 cut"));

    const readModel = env.openReadModel();
    try {
      await assertRejects(
        () =>
          readModel.recover(
            "",
            recoverOptions(checkout.since, [], { live: ["live-writer"] }),
          ),
        RecoveryDeferredError,
      );
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, `${nameDir("a")}/3/raw`), "a@3 cut");
  });
});

Deno.test("interrupted-writer recovery: a writer whose marker is there but not judged is waited on, as before (swamp-club#5316)", async () => {
  await withCheckout(["a"], async (checkout) => {
    const { env, root } = checkout;
    const other = checkout.writer("unjudged", "unit-unjudged");
    await other.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 other"));
    const cut = checkout.writer(CUT, "unit-cut");
    await cut.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@3 cut"));

    const readModel = env.openReadModel();
    try {
      const run = await recoverPath(
        readModel,
        recoverOptions(checkout.since, [], { marked: [CUT, "unjudged"] }),
      );
      // overlap with a writer not known gone: as before, never targeted
      assertEquals(run.path, "full");
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, `${nameDir("a")}/3/raw`), null);
  });
});

Deno.test("interrupted-writer recovery: a rejected or abandoned entry is not queued, so its name is recovered as applied (swamp-club#5316)", async () => {
  for (const shape of ["rejected", "abandoned"] as const) {
    await withCheckout(["a"], async (checkout) => {
      const { env, root } = checkout;
      const ended = checkout.writer(ENDED, "unit-ended");
      await ended.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 refused"));
      const entry = await queuedEntry(
        root,
        [{ name: "a", version: 2 }],
        "unit-ended",
        1,
        shape === "rejected" ? "rejected" : "offline",
      );
      const refused = shape === "abandoned"
        ? { ...entry, abandonedAt: 1 }
        : entry;
      await pinQueued(env, ["a"], "unit-ended");
      await backdate(root, new Date(Date.now() - 300_000));
      const cut = checkout.writer(CUT, "unit-cut");
      const raw = join(root, ...nameDir("a").split("/"), "2", "raw");
      cut.journal.record("unit-cut", "", touchedScopeOf(root, raw)!);
      await Deno.writeTextFile(raw, "cut over a refused write");

      const readModel = env.openReadModel();
      try {
        const run = await recoverPath(
          readModel,
          recoverOptions(checkout.since, [refused]),
        );
        assertEquals(run.path, "targeted", shape);
      } finally {
        await readModel.close();
      }
      // no queued write holds it: a file no commit owns, written since the cut
      assertEquals(await fileText(root, `${nameDir("a")}/2/raw`), null, shape);
      assertEquals(await fileText(root, `${nameDir("a")}/latest`), "1", shape);
    });
  }
});

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
