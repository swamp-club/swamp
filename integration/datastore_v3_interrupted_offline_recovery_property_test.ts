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

import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import fc from "fast-check";
import type { OutboxEntry } from "../src/domain/datastore_v3/commit_outbox.ts";
import { PendingWrites } from "../src/domain/datastore_v3/pending_writes.ts";
import {
  MODEL_TYPE,
  modelCommit,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { touchedScopeOf } from "../src/infrastructure/datastore_v3/touched_scope_journal.ts";
import {
  catalogV3Path,
  readCatalog,
  readTree,
} from "./datastore_v3_read_model_helpers.ts";
import {
  backdate,
  CUT,
  ENDED,
  ID,
  nameDir,
  PARTITION,
  pinQueued,
  queuedEntry,
  recoveringReadModel,
  recoverOptions,
  recoverPath,
  repoData,
  saveOps,
  utf8,
  withCheckout,
} from "./interrupted_offline_harness.ts";

const NAMES = ["a", "b", "c"] as const;

const arbBefore = fc.record({
  kind: fc.constantFrom("foreign", "queue", "queue", "compact"),
  name: fc.constantFrom(...NAMES),
});

const arbCut = fc.record({
  kind: fc.constantFrom("save", "save", "overwrite", "unlink", "unowned"),
  name: fc.constantFrom(...NAMES),
  pick: fc.nat(),
});

const coverage = { runs: 0, queued: 0, foreign: 0, landed: 0, rewritten: 0 };

/** the version number a name's next save takes, as the repository allocates */
async function nextVersion(root: string, name: string): Promise<number> {
  let top = 0;
  try {
    for await (
      const entry of Deno.readDir(join(root, ...nameDir(name).split("/")))
    ) {
      const version = Number(entry.name);
      if (entry.isDirectory && Number.isSafeInteger(version)) {
        top = Math.max(top, version);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return top + 1;
}

function dataFiles(tree: Map<string, string>): Map<string, string> {
  return new Map([...tree].filter(([key]) => key.startsWith("data/")));
}

Deno.test({
  name:
    "interrupted-writer recovery beside queued offline writes: no read returns the cut writer's bytes, and every queued write lands exactly once (swamp-club#5316)",
  sanitizeResources: false,
  fn: async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbBefore, { minLength: 1, maxLength: 8 }),
        fc.array(arbCut, { minLength: 1, maxLength: 6 }),
        async (before, cuts) => {
          coverage.runs++;
          await withCheckout(NAMES, async (checkout) => {
            const { env, root } = checkout;
            const entries: OutboxEntry[] = [];
            let seq = NAMES.length;
            // what the overlay counts as foreign since each entry's base, as
            // queuedOverlayOf reads it from the history
            const foreignSince = new Map<number, Set<string> | "all">();
            const touchedByOthers = (keys: Iterable<string> | "all") => {
              for (const [sequence, seen] of foreignSince) {
                if (seen === "all") continue;
                if (keys === "all") foreignSince.set(sequence, "all");
                else for (const key of keys) seen.add(key);
              }
            };
            const ended = checkout.writer(ENDED, "unit-ended");
            for (const step of before) {
              if (step.kind === "compact") {
                await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
                touchedByOthers("all");
              } else if (step.kind === "foreign") {
                // another member's commit, caught up, possibly at a version a
                // queued write already took here
                coverage.foreign++;
                seq++;
                const version = await nextVersion(root, step.name) -
                  (entries.length > 0 ? 1 : 0);
                const ops = await saveOps(step.name, version);
                const appended = await env.store.append(
                  modelCommit(seq, ops, {
                    partition: PARTITION,
                    txnId: `foreign-${seq}`,
                  }),
                ).then(() => true, () => false);
                if (appended) {
                  touchedByOthers(
                    ops.flatMap((op) => "key" in op ? [op.key.toString()] : []),
                  );
                }
                const readModel = env.openReadModel();
                try {
                  await readModel.catchUp(AbortSignal.timeout(30_000));
                } finally {
                  await readModel.close();
                }
              } else {
                coverage.queued++;
                const saved = await ended.repo.save(
                  MODEL_TYPE,
                  ID,
                  repoData(step.name),
                  utf8(`${step.name} queued ${entries.length}`),
                );
                entries.push(
                  await queuedEntry(
                    root,
                    [{ name: step.name, version: saved.version }],
                    "unit-ended",
                    entries.length + 1,
                  ),
                );
                foreignSince.set(entries.length, new Set());
              }
            }
            await pinQueued(env, [...NAMES], "unit-ended");
            await backdate(root, new Date(Date.now() - 300_000));
            // the oracle: the checkout as it stood before the cut writer ran
            const snapshot = dataFiles(await readTree(root));

            const cut = checkout.writer(CUT, "unit-cut");
            for (const step of cuts) {
              const files = [...snapshot.keys()];
              if (step.kind === "save") {
                await cut.repo.save(
                  MODEL_TYPE,
                  ID,
                  repoData(step.name),
                  utf8(`${step.name} cut ${step.pick}`),
                ).catch(() => {});
              } else if (files.length > 0 && step.kind !== "unowned") {
                const key = files[step.pick % files.length];
                const path = join(root, ...key.split("/"));
                const scope = touchedScopeOf(root, path);
                if (scope !== undefined) {
                  cut.journal.record("unit-cut", "", scope);
                }
                if (step.kind === "overwrite") {
                  await Deno.writeTextFile(path, `cut ${step.pick}`);
                } else {
                  await Deno.remove(path).catch(() => {});
                }
              } else {
                const path = join(
                  root,
                  ...nameDir(step.name).split("/"),
                  String(90 + step.pick % 5),
                  "raw",
                );
                const scope = touchedScopeOf(root, dirname(dirname(path)));
                if (scope !== undefined) {
                  cut.journal.record("unit-cut", "", scope);
                }
                await Deno.mkdir(dirname(path), { recursive: true });
                await Deno.writeTextFile(path, "cut unowned");
              }
            }

            const readModel = recoveringReadModel(
              env,
              entries,
              (entry) => foreignSince.get(entry.sequence) ?? "all",
            );
            let applied: Map<string, string>;
            try {
              const run = await recoverPath(
                readModel,
                recoverOptions(checkout.since, entries),
              );
              assertEquals(run.path, "targeted", String(run.fallback));
              applied = new Map(
                (await readModel.liveRecords("", PARTITION)).map((record) => [
                  record.key.toString(),
                  record.sha256,
                ]),
              );
            } finally {
              await readModel.close();
            }
            const after = dataFiles(await readTree(root));
            const pending = PendingWrites.of(entries);
            const shownRows = readCatalog(catalogV3Path(env)).rows;
            // the overlay decides what it shows; read it from the catalog
            const shownQueued = (key: string, sha: string): boolean => {
              const change = pending.changeOf("", key);
              if (change?.put?.sha256 !== sha) return false;
              const name = NAMES.find((n) => key.startsWith(`${nameDir(n)}/`));
              const entry = entries.find((e) => e.sequence === change.sequence);
              if (name === undefined || entry === undefined) return false;
              const versions = new Set(
                entry.commit.ops
                  .flatMap((op) => op.kind === "put" ? [op] : [])
                  .map((op) =>
                    op.key.toString().slice(nameDir(name).length + 1).split(
                      "/",
                    )[0]
                  )
                  .filter((segment) => /^[0-9]+$/.test(segment))
                  .map(Number),
              );
              return shownRows.some((row) =>
                row.data_name === name && versions.has(Number(row.version))
              );
            };
            // every file holds what was there before the cut, what the read
            // model applied, or the latest queued bytes of a name the overlay
            // showed: never a byte only the cut writer wrote
            for (const [key, sha] of after) {
              assert(
                sha === snapshot.get(key) || sha === applied.get(key) ||
                  shownQueued(key, sha),
                `${key} holds bytes neither the checkout, a commit nor a shown queued write held`,
              );
              if (sha !== snapshot.get(key)) coverage.rewritten++;
            }
            // a queued write no commit holds keeps the bytes its entry lands
            for (const entry of entries) {
              for (const op of entry.commit.ops) {
                if (op.kind !== "put") continue;
                const key = op.key.toString();
                if (applied.has(key)) continue;
                const change = pending.changeOf("", key);
                if (change?.sequence !== entry.sequence) continue;
                assertEquals(
                  after.get(key),
                  op.sha256,
                  `${key}: a queued write was lost`,
                );
              }
            }
            // a name's marker names a version whose files are there, and the
            // catalog agrees with it
            const rows = readCatalog(catalogV3Path(env)).rows;
            for (const name of NAMES) {
              const marker = after.has(`${nameDir(name)}/latest`)
                ? (await Deno.readTextFile(
                  join(root, ...nameDir(name).split("/"), "latest"),
                )).trim()
                : undefined;
              if (marker === undefined) continue;
              assert(
                after.has(`${nameDir(name)}/${marker}/metadata.yaml`),
                `${name}'s marker names ${marker}, whose files are gone`,
              );
              const latest = rows.find((row) =>
                row.data_name === name && row.is_latest === 1
              );
              assertEquals(
                String(latest?.version),
                marker,
                `${name}: the catalog and the marker disagree`,
              );
            }

            // the flush lands each queued write once; one whose version a
            // foreign commit took is refused, as a rebase would renumber it
            const landed = new Set<string>();
            for (const entry of entries) {
              seq++;
              const appended = await env.store.append(
                modelCommit(seq, entry.commit.ops, {
                  partition: PARTITION,
                  txnId: entry.commit.txnId,
                }),
              ).then(() => true, () => false);
              if (appended) landed.add(entry.commit.txnId);
              else seq--;
            }
            coverage.landed += landed.size;
            const reader = env.openReadModel();
            try {
              await reader.catchUp(AbortSignal.timeout(30_000));
            } finally {
              await reader.close();
            }
            const txnIds = (await env.store.changesSince(
              await env.store.compactionPoint(),
              10_000,
            ))
              .map((change) => change.commit.txnId)
              .filter((txnId) => txnId.startsWith("queued-"));
            assertEquals(txnIds.length, new Set(txnIds).size);
            assertEquals(new Set(txnIds), landed);
          });
        },
      ),
      { numRuns: 60 },
    );
    console.log(`offline recovery coverage: ${JSON.stringify(coverage)}`);
    assert(coverage.queued > 0 && coverage.foreign > 0);
    assert(coverage.rewritten > 0, "no run put a file back");
  },
});
