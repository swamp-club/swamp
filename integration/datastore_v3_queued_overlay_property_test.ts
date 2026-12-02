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
import fc from "fast-check";
import {
  MODEL_TYPE,
  modelCommit,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import type { QueuedOverlay } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import {
  catalogVersions,
  fileText,
  ID,
  nameDir,
  PARTITION,
  queuedEntry,
  recoverPath,
  repoData,
  saveOps,
  utf8,
  withCheckout,
} from "./queued_offline_harness.ts";

type Step = "queue" | "foreign" | "rebuild" | "dropped";

interface Queued {
  readonly overlay: QueuedOverlay;
  readonly version: number;
  readonly bytes: string;
  /** foreign commits applied when it was queued */
  readonly foreignAtBase: number;
}

Deno.test("SqliteReadModel.recover (property): after any recovery the checkout shows each queued version exactly when no applied commit holds its number and nothing foreign landed since its base, keeps committed bytes, and latest agrees with the catalog (swamp-club#5331)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.constantFrom<Step>("queue", "foreign", "rebuild", "dropped"),
        { minLength: 2, maxLength: 9 },
      ),
      async (steps) => {
        await withCheckout(["b"], async (checkout) => {
          const { env, root } = checkout;
          const queued: Queued[] = [];
          const committed = new Map<number, string>([[1, "b@1 committed"]]);
          let seq = 1;
          let foreign = 0;
          const foreignKeys = new Set<string>();
          const recover = async (entry: "view_change" | "dropped_work") => {
            const overlay = queued.map((one) => ({
              commit: one.overlay.commit,
              foreignKeys: one.foreignAtBase === foreign
                ? new Set<string>()
                : new Set(foreignKeys),
            }));
            const readModel = env.openReadModel({
              queuedOverlay: () => Promise.resolve(overlay),
            });
            try {
              await readModel.catchUp(AbortSignal.timeout(30_000));
              await recoverPath(readModel, {
                since: 0,
                admits: () => true,
                signal: AbortSignal.timeout(30_000),
                entry,
                ...(entry === "dropped_work"
                  ? { journaled: true, targeted: true }
                  : {}),
              });
            } finally {
              await readModel.close();
            }
            const catalog = catalogVersions(env, "b");
            // the harness's save does not count queued numbers, as a real
            // allocation does, so a later write can reuse a hidden one's
            const shown = new Set(
              queued.filter((one) =>
                !committed.has(one.version) && one.foreignAtBase === foreign
              ).map((one) => one.version),
            );
            for (const one of queued) {
              const raw = await fileText(
                root,
                `${nameDir("b")}/${one.version}/raw`,
              );
              const taken = committed.get(one.version);
              if (taken !== undefined) {
                assertEquals(raw, taken, `committed v${one.version} kept`);
              } else if (one.foreignAtBase === foreign) {
                assertEquals(raw, one.bytes, `queued v${one.version} shown`);
                assert(catalog.versions.includes(one.version));
              } else if (!shown.has(one.version)) {
                assert(!catalog.versions.includes(one.version));
              }
            }
            const latest = await fileText(root, `${nameDir("b")}/latest`);
            assert(latest !== null);
            assert(
              await fileText(root, `${nameDir("b")}/${latest}/raw`) !== null,
              `latest ${latest} names a present version`,
            );
            assertEquals(catalog.latest, Number(latest));
          };
          for (const step of steps) {
            if (step === "queue") {
              const writer = checkout.writer("w", `unit-${queued.length}`);
              const bytes = `b queued ${queued.length}`;
              const data = await writer.repo.save(
                MODEL_TYPE,
                ID,
                repoData("b"),
                utf8(bytes),
              );
              const entry = await queuedEntry(
                root,
                [{ name: "b", version: data.version }],
                `unit-${queued.length}`,
                queued.length + 1,
              );
              queued.push({
                overlay: { commit: entry.commit, foreignKeys: new Set() },
                version: data.version,
                bytes,
                foreignAtBase: foreign,
              });
            } else if (step === "foreign") {
              // serve's next number, which may be one a queued write holds
              const version = Math.max(...committed.keys()) + 1;
              const ops = await saveOps("b", version);
              await env.store.append(
                modelCommit(++seq, ops, {
                  partition: PARTITION,
                  txnId: `theirs-${version}`,
                }),
              );
              committed.set(version, `b@${version} committed`);
              foreign++;
              for (const op of ops) {
                if ("key" in op) foreignKeys.add(op.key.toString());
              }
            } else {
              await recover(
                step === "rebuild" ? "view_change" : "dropped_work",
              );
            }
          }
          await recover("view_change");
        });
      },
    ),
    { numRuns: 60 },
  );
});
