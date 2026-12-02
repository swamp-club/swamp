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
import { join } from "@std/path";
import { BlobRef } from "../src/domain/datastore_v3/blob_ref.ts";
import {
  type OutboxEntry,
  outboxKeyOf,
} from "../src/domain/datastore_v3/commit_outbox.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  MODEL_TYPE,
  modelCommit,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  PendingContentUnavailableError,
  RecoveryDeferredError,
} from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import { touchedScopeOf } from "../src/infrastructure/datastore_v3/touched_scope_journal.ts";
import { queuedOverlayOf } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  backdate,
  catalogVersions,
  CUT,
  ENDED,
  fileText,
  ID,
  intent,
  nameDir,
  PARTITION,
  pinQueued,
  queuedEntry,
  recoveringReadModel,
  recoverOptions,
  recoverPath,
  repoData,
  utf8,
  withCheckout,
} from "./interrupted_offline_harness.ts";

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

    const readModel = recoveringReadModel(env, [queued]);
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
    // a name both wrote shows its queued version again until the flush lands it
    assertEquals(await fileText(root, `${nameDir("a")}/latest`), "2");
    assertEquals(await fileText(root, `${nameDir("a")}/2/raw`), "a@2 queued");
    assertEquals(catalogVersions(env, "a"), { versions: [1, 2], latest: 2 });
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

    const readModel = recoveringReadModel(env, [queued]);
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
    // the name both wrote shows its queued version again until its entry lands
    assertEquals(await fileText(root, `${nameDir("a")}/latest`), "2");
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

    const readModel = recoveringReadModel(env, [queued]);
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

    const readModel = recoveringReadModel(env, [queued]);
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

Deno.test("interrupted-writer recovery: a writer whose marker is there but not judged is waited on (swamp-club#5316)", async () => {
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
      // overlap with a writer not known gone is never targeted
      assertEquals(run.path, "full");
    } finally {
      await readModel.close();
    }
    assertEquals(await fileText(root, `${nameDir("a")}/3/raw`), null);
  });
});

Deno.test("interrupted-writer recovery: a writer that marks itself while recovery runs is not taken as ended (swamp-club#5316)", async () => {
  await withCheckout(["a"], async (checkout) => {
    const { env, root } = checkout;
    // it marked after the markers were judged, then journaled where the cut
    // writer wrote
    const late = checkout.writer("late-writer", "unit-late");
    await late.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 late"));
    const cut = checkout.writer(CUT, "unit-cut");
    await cut.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@3 cut"));

    const readModel = env.openReadModel();
    try {
      const run = await recoverPath(readModel, {
        ...recoverOptions(checkout.since, []),
        markedNow: () => Promise.resolve([CUT, "late-writer"]),
      });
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

      const readModel = recoveringReadModel(env, [refused]);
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

Deno.test("interrupted-writer recovery: the cut writer's prepared entry is neither kept nor shown again, so if it later drops no version it held stays (swamp-club#5316)", async () => {
  await withCheckout(["a"], async (checkout) => {
    const { env, root } = checkout;
    // the cut writer saved a v2 and prepared its commit, then was cut mid-send
    const cut = checkout.writer(CUT, "unit-cut");
    await cut.repo.save(MODEL_TYPE, ID, repoData("a"), utf8("a@2 in flight"));
    const prepared = await queuedEntry(
      root,
      [{ name: "a", version: 2 }],
      "unit-cut",
      1,
    );
    const outbox = new SqliteCommitOutbox(join(env.dir, "outbox.db"));
    try {
      // based on the head it saw, so the overlay counts nothing as foreign
      await outbox.prepare({
        commit: prepared.commit,
        unitId: "unit-cut",
        base: { seq: 1, txnId: "h-1" },
      });
      const listed = (await outbox.entries()).entries;
      assertEquals(listed.map((entry) => entry.state), [undefined]);

      // the read model as a checkout opens it, its overlay read from the outbox
      const readModel = env.openReadModel({
        queuedOverlay: (namespace) =>
          queuedOverlayOf(env.store, outbox, namespace),
      });
      try {
        const run = await recoverPath(
          readModel,
          recoverOptions(checkout.since, listed),
        );
        assertEquals(run.path, "targeted");
      } finally {
        await readModel.close();
      }
      assertEquals(await fileText(root, `${nameDir("a")}/2/raw`), null);
      assertEquals(await fileText(root, `${nameDir("a")}/latest`), "1");
      assertEquals(catalogVersions(env, "a"), { versions: [1], latest: 1 });

      // the send never landed: the entry drops, and nothing it held is left
      await outbox.discard([outboxKeyOf(prepared.commit)]);
      assertEquals((await outbox.entries()).entries, []);
      assertEquals(await fileText(root, `${nameDir("a")}/2/raw`), null);
      assertEquals(await fileText(root, `${nameDir("a")}/latest`), "1");
    } finally {
      outbox.close();
    }
  });
});
