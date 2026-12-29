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
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import type { Commit } from "../../../domain/datastore_v3/commit.ts";
import type { CommitChange } from "../../../domain/datastore_v3/commit_store.ts";
import type { RequiredAccess } from "../../../domain/datastore_v3/commit_authorization.ts";
import { observedBaseEntryToJSON } from "../../../domain/datastore_v3/observed_base.ts";
import { leaseOp } from "../../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../../domain/datastore_v3/partition_key.ts";
import {
  deleteVersion,
  MODEL_TYPE,
  modelCommit,
  savePut,
  versionOp,
} from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { Definition } from "../../../domain/definitions/definition.ts";
import { streamHeadBase } from "../../../serve/head_base/head_base_route.ts";
import { stageHeadBase } from "../head_base_reader.ts";
import {
  ObservedBaseStaging,
  SqliteCommitStore,
} from "../sqlite_commit_store.ts";
import {
  type BaseReadFilter,
  projectBaseEntry,
} from "./base_entry_projection.ts";
import { HeadBaseDriver } from "./head_base_driver.ts";
import { InProcessFolder } from "./head_base_folder_port.ts";
import { removeFoldGeneration } from "./head_base_fold.ts";

const OTHER_MODEL = "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b";

type Step =
  | { kind: "save"; name: string }
  | { kind: "delete"; name: string }
  | { kind: "lease" };

/** each caller a filter: the whole base, the other model hidden, all data hidden */
function filterOf(kind: number): BaseReadFilter | undefined {
  if (kind === 0) return undefined;
  const hides = (required: readonly RequiredAccess[]) =>
    kind === 1
      ? JSON.stringify(required).includes("hidden")
      : JSON.stringify(required).includes('"data');
  return {
    resolver: {
      model: (ref) =>
        Promise.resolve({
          type: MODEL_TYPE,
          definition: Definition.create({
            id: ref.id,
            name: ref.id === OTHER_MODEL ? "hidden" : "shown",
            globalArguments: {},
          }),
        }),
      definitionTags: () => Promise.resolve(undefined),
      workflow: () => Promise.resolve(undefined),
      keyOwner: () => Promise.resolve(undefined),
      isRestrictedType: () => false,
      isAdminDefinedType: () => Promise.resolve(false),
      runRecordGuarded: () => Promise.resolve(false),
    },
    mayRead: (required) => !hides(required),
  };
}

async function commitsOf(steps: readonly Step[]): Promise<Commit[]> {
  const commits: Commit[] = [];
  let main = 0;
  let other = 0;
  const live = new Map<string, number[]>();
  for (const step of steps) {
    if (step.kind === "delete") {
      // removes the name's newest live version, when it has one
      const versions = live.get(step.name) ?? [];
      const version = versions.pop();
      if (version === undefined) continue;
      main++;
      commits.push(modelCommit(main, [deleteVersion(step.name, version)], {
        fence: 1,
        txnId: `delete-${main}`,
      }));
    } else if (step.kind === "save") {
      main++;
      commits.push(modelCommit(
        main,
        [await savePut(step.name, main), versionOp(step.name, main)],
        { fence: 1, txnId: `save-${main}` },
      ));
      live.set(step.name, [...(live.get(step.name) ?? []), main]);
    } else {
      other++;
      commits.push(
        modelCommit(other, [leaseOp({ holder: "serve", fence: 1 })], {
          partition: partitionOf({
            kind: "model",
            type: MODEL_TYPE,
            id: OTHER_MODEL,
          }),
          fence: 1,
          txnId: `lease-${other}`,
        }),
      );
    }
  }
  return commits;
}

/** the base `store` holds, projected for a caller as the paged route sends it */
async function projected(
  store: SqliteCommitStore,
  filter: BaseReadFilter | undefined,
): Promise<string[]> {
  const out: string[] = [];
  const announced = new Set<string>();
  let after: string | undefined;
  do {
    const page = await store.readCompactedBase(after, 7);
    for (const entry of page.entries) {
      const sent = await projectBaseEntry(entry, announced, store, filter);
      for (const one of sent ?? []) {
        out.push(JSON.stringify(observedBaseEntryToJSON(one)));
      }
    }
    after = page.next;
  } while (after !== undefined);
  return out;
}

interface Marks {
  readonly name: string;
  readonly highWater: number;
  readonly removed?: unknown;
}

// data-name marks may run ahead of the reference: both routes read them as the partition stands now
function assertSameBase(
  streamed: readonly string[],
  reference: readonly string[],
): void {
  const strip = (json: string) => {
    const entry = JSON.parse(json);
    return entry.kind === "partition"
      ? JSON.stringify({ ...entry, names: [] })
      : json;
  };
  assertEquals(streamed.map(strip), reference.map(strip));
  for (const [i, json] of reference.entries()) {
    const want = JSON.parse(json);
    if (want.kind !== "partition") continue;
    const got = new Map(
      (JSON.parse(streamed[i]).names as Marks[]).map((m) => [m.name, m]),
    );
    for (const mark of want.names as Marks[]) {
      const seen = got.get(mark.name);
      assertEquals(
        seen !== undefined && seen.highWater >= mark.highWater,
        true,
      );
    }
  }
}

Deno.test("head base: for any log, restore point, applied head and caller, the stream is the per-caller base the leader would serve after compacting exactly through that head", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.oneof(
          fc.record({
            kind: fc.constant("save" as const),
            name: fc.constantFrom("a", "b", "c"),
          }),
          fc.record({
            kind: fc.constant("delete" as const),
            name: fc.constantFrom("a", "b", "c"),
          }),
          fc.record({ kind: fc.constant("lease" as const) }),
        ),
        { minLength: 3, maxLength: 30 },
      ),
      fc.double({ min: 0, max: 1, noNaN: true }),
      fc.double({ min: 0, max: 1, noNaN: true }),
      fc.integer({ min: 0, max: 2 }),
      async (steps, restoreAt, boundAt, callerKind) => {
        const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-prop-" });
        const copy = SqliteCommitStore.open(join(dir, "copy.db"));
        const reference = SqliteCommitStore.open(join(dir, "reference.db"));
        let driver: HeadBaseDriver | undefined;
        try {
          for (const commit of await commitsOf(steps)) {
            await copy.append(commit);
          }
          const changes = await copy.changesSince(0, 1000);
          const cursors = changes.map((change) => change.cursor);
          // deletes of names never saved write nothing: no history to fold
          fc.pre(cursors.length > 0);
          const pick = (at: number) =>
            cursors[
              Math.min(cursors.length - 1, Math.floor(at * cursors.length))
            ];
          const bound = pick(boundAt);
          const restore = pick(restoreAt);
          for (const change of changes) {
            if (change.cursor <= bound) {
              await reference.appendFromLeader(change);
            }
          }
          await reference.compactHistory(bound);
          // the follower's copy, compacted where its last restore left it
          await copy.compactHistory(restore);

          driver = new HeadBaseDriver({
            namespace: "",
            copy: () => copy,
            bound: () => bound,
            offering: () => true,
            folder: () => new InProcessFolder(join(dir, "fold"), ""),
            removeGeneration: removeFoldGeneration,
          });
          await driver.refresh(new AbortController().signal);
          const filter = filterOf(callerKind);
          const response = streamHeadBase(driver, "", "caller", () => filter);
          if (restore > bound) {
            // a base past the applied bound is never published
            assertEquals(response.status, 409);
            await response.body?.cancel();
            return;
          }
          const lines = (await new Response(
            response.body!.pipeThrough(new DecompressionStream("gzip")),
          ).text()).trimEnd().split("\n").map((line) => JSON.parse(line));
          const streamed = lines
            .filter((line) => line.entry !== undefined)
            .map((line) => JSON.stringify(line.entry));
          assertEquals(lines[0].manifest.head, bound);
          assertSameBase(streamed, await projected(reference, filter));

          // and the member stages exactly those partitions' heads
          const again = streamHeadBase(driver, "", "member", () => filter);
          const staging = ObservedBaseStaging.create(join(dir, "s.db"), "");
          try {
            await stageHeadBase(
              again.body!,
              "",
              staging,
              new AbortController().signal,
            );
            const heads = staging.heads()
              .map((head) => `${head.partition}@${head.seq}`).sort();
            const expected = streamed
              .map((json) => JSON.parse(json))
              .filter((entry) => entry.kind === "partition")
              .map((entry) => `${entry.partition}@${entry.seq}`).sort();
            assertEquals(heads, expected);
          } finally {
            staging.close();
          }
        } finally {
          await driver?.stop();
          await copy.close();
          await reference.close();
          if (Deno.build.os === "windows") {
            await Deno.remove(dir, { recursive: true }).catch(() => {});
          } else {
            await Deno.remove(dir, { recursive: true });
          }
        }
      },
    ),
    {
      numRuns: 25,
      examples: [[
        [{ kind: "delete", name: "a" }, { kind: "delete", name: "b" }, {
          kind: "delete",
          name: "c",
        }],
        0,
        0,
        0,
      ]],
    },
  );
});

type Action =
  | { readonly kind: "advance"; readonly to: number }
  | { readonly kind: "apply"; readonly to: number }
  | { readonly kind: "refresh"; readonly long: boolean }
  | { readonly kind: "restart" }
  | { readonly kind: "restore"; readonly at: number; readonly base: number }
  | {
    readonly kind: "rewind";
    readonly at: number;
    readonly base: number;
    readonly forks: number;
    readonly catchUp: boolean;
  }
  | { readonly kind: "stream" };

const fraction = fc.double({ min: 0, max: 1, noNaN: true });
const arbAction: fc.Arbitrary<Action> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      to: fraction,
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({ kind: fc.constant("apply" as const), to: fraction }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("refresh" as const),
      long: fc.boolean(),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({ kind: fc.constant("restart" as const) }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("restore" as const),
      at: fraction,
      base: fraction,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("rewind" as const),
      at: fraction,
      base: fraction,
      forks: fc.integer({ min: 1, max: 3 }),
      catchUp: fc.boolean(),
    }),
    weight: 2,
  },
  { arbitrary: fc.record({ kind: fc.constant("stream" as const) }), weight: 3 },
);
const arbStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("save" as const),
    name: fc.constantFrom("a", "b"),
  }),
  fc.record({
    kind: fc.constant("delete" as const),
    name: fc.constantFrom("a", "b"),
  }),
  fc.record({ kind: fc.constant("lease" as const) }),
);

/** a copy of the leader's log through `head`, compacted where a restore left it */
async function copyOf(
  path: string,
  changes: readonly CommitChange[],
  head: number,
  base: number,
): Promise<SqliteCommitStore> {
  const store = SqliteCommitStore.open(path);
  for (const change of changes) {
    if (change.cursor <= head) await store.appendFromLeader(change);
  }
  if (base > 0) await store.compactHistory(Math.min(base, head));
  return store;
}

/** the leader's log through `at`, then saves no earlier history wrote, at least as long as the history it replaces */
async function forkOf(
  path: string,
  changes: readonly CommitChange[],
  at: number,
  forks: number,
  tag: string,
): Promise<readonly CommitChange[]> {
  const fork = SqliteCommitStore.open(path);
  try {
    let seq = 0;
    for (const change of changes) {
      if (change.cursor > at) break;
      await fork.appendFromLeader(change);
      if (!change.commit.txnId.startsWith("lease-")) seq = change.commit.seq;
    }
    const replaced = changes.filter((change) => change.cursor > at).length;
    for (let i = 0; i < Math.max(forks, replaced); i++) {
      seq++;
      await fork.append(modelCommit(
        seq,
        [await savePut(tag, seq), versionOp(tag, seq)],
        { fence: 1, txnId: `${tag}-${seq}` },
      ));
    }
    return await fork.changesSince(0, 10_000);
  } finally {
    await fork.close();
  }
}

Deno.test("head base: nothing is offered or streamed past what the follower applied, under the policy it applied, through any restore, restart, refresh or revoke", async () => {
  const coverage = {
    served: 0,
    refused: 0,
    servedRevoked: 0,
    rolledBack: 0,
    servedAfterRewind: 0,
    servedAcrossRewind: 0,
  };
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbStep, { minLength: 3, maxLength: 20 }),
      fc.array(arbAction, { minLength: 6, maxLength: 24 }),
      fraction,
      async (steps, actions, revokeAt) => {
        const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-inv-" });
        const leader = SqliteCommitStore.open(join(dir, "leader.db"));
        const stores: SqliteCommitStore[] = [];
        let driver: HeadBaseDriver | undefined;
        try {
          for (const commit of await commitsOf(steps)) {
            await leader.append(commit);
          }
          // the history the copy follows; a same-log rewind replaces it past a point
          let changes = await leader.changesSince(0, 10_000);
          fc.pre(changes.length > 0);
          let cursors = changes.map((change) => change.cursor);
          let rewound = false;
          // the highest bound any refresh folded under, and the rewind point it was folded across
          let foldedTo = 0;
          let rewoundBelow: number | undefined;
          const pick = (at: number) =>
            cursors[
              Math.min(cursors.length - 1, Math.floor(at * cursors.length))
            ];
          // a revoke at this cursor hides the other model once it is applied
          const revoke = pick(revokeAt);
          const policy = (applied: number) =>
            filterOf(applied >= revoke ? 1 : 0);

          let copies = 0;
          let copyHead = 0;
          let copy = await copyOf(join(dir, `c${copies}.db`), changes, 0, 0);
          stores.push(copy);
          let bound = 0;
          let now = 1_000_000;
          let folds = 0;
          const start = () =>
            new HeadBaseDriver({
              namespace: "",
              copy: () => copy,
              bound: () => bound,
              offering: () => true,
              folder: () =>
                new InProcessFolder(join(dir, `fold${folds++}`), ""),
              removeGeneration: removeFoldGeneration,
              now: () => now,
            });
          driver = start();

          for (const action of actions) {
            switch (action.kind) {
              case "advance": {
                const to = Math.max(copyHead, pick(action.to));
                for (const change of changes) {
                  if (change.cursor > copyHead && change.cursor <= to) {
                    await copy.appendFromLeader(change);
                  }
                }
                copyHead = to;
                break;
              }
              case "apply":
                bound = Math.min(copyHead, Math.max(bound, pick(action.to)));
                break;
              case "refresh":
                now += action.long ? 360_000 : 10_000;
                await driver.refresh(new AbortController().signal);
                foldedTo = Math.max(foldedTo, bound);
                break;
              case "restart":
                await driver.stop();
                driver = start();
                break;
              case "restore": {
                // a restore may roll the copy back onto another log
                if (pick(action.at) < copyHead) coverage.rolledBack++;
                copyHead = pick(action.at);
                copy = await copyOf(
                  join(dir, `c${++copies}.db`),
                  changes,
                  copyHead,
                  pick(action.base),
                );
                stores.push(copy);
                bound = Math.min(bound, copyHead);
                break;
              }
              case "rewind": {
                // the same log restored to an earlier point, then given another history
                // below what a refresh folded, when one did, so the old fold runs past it
                const below = cursors.filter((cursor) =>
                  cursor < Math.min(copyHead, foldedTo)
                );
                const at = below.length > 0
                  ? below[Math.floor(action.at * below.length)]
                  : Math.min(copyHead, pick(action.at));
                const tag = `fork${copies + 1}`;
                changes = await forkOf(
                  join(dir, `f${copies + 1}.db`),
                  changes,
                  at,
                  action.forks,
                  tag,
                );
                cursors = changes.map((change) => change.cursor);
                const temp = await copyOf(
                  join(dir, `t${++copies}.db`),
                  changes,
                  at,
                  Math.min(at, pick(action.base)),
                );
                await temp.close();
                const db = new DatabaseSync(join(dir, `t${copies}.db`));
                db.prepare("UPDATE log_identity SET log_id = ? WHERE id = 1")
                  .run(copy.logId());
                db.close();
                await copy.installFileFrom(join(dir, `t${copies}.db`));
                copyHead = at;
                bound = Math.min(bound, at);
                rewound = true;
                if (foldedTo > at) rewoundBelow = at;
                if (action.catchUp) {
                  for (const change of changes) {
                    if (change.cursor > copyHead) {
                      await copy.appendFromLeader(change);
                    }
                  }
                  copyHead = cursors[cursors.length - 1];
                  bound = copyHead;
                  now += 360_000;
                  await driver.refresh(new AbortController().signal);
                  foldedTo = Math.max(foldedTo, bound);
                }
                break;
              }
              case "stream": {
                const filter = policy(bound);
                const response = streamHeadBase(driver, "", "m", () => filter);
                if (response.status === 409) {
                  coverage.refused++;
                  await response.body?.cancel();
                  break;
                }
                coverage.served++;
                if (rewound) coverage.servedAfterRewind++;
                if (bound >= revoke) coverage.servedRevoked++;
                const lines = (await new Response(
                  response.body!.pipeThrough(new DecompressionStream("gzip")),
                ).text()).trimEnd().split("\n").map((line) => JSON.parse(line));
                const head = lines[0].manifest.head as number;
                if (rewoundBelow !== undefined && head > rewoundBelow) {
                  coverage.servedAcrossRewind++;
                }
                assert(
                  head <= bound,
                  `streamed head ${head} past bound ${bound}`,
                );
                assertEquals(lines[0].manifest.logId, copy.logId());
                const streamed = lines
                  .filter((line) => line.entry !== undefined)
                  .map((line) => JSON.stringify(line.entry));
                if (bound >= revoke) {
                  assert(
                    !streamed.some((entry) => entry.includes(OTHER_MODEL)),
                    "a revoked model was streamed",
                  );
                }
                const reference = await copyOf(
                  join(dir, `r${head}-${crypto.randomUUID()}.db`),
                  changes,
                  head,
                  head,
                );
                try {
                  assertSameBase(streamed, await projected(reference, filter));
                } finally {
                  await reference.close();
                }
                break;
              }
            }
          }
        } finally {
          await driver?.stop();
          for (const store of stores) await store.close();
          await leader.close();
          if (Deno.build.os === "windows") {
            await Deno.remove(dir, { recursive: true }).catch(() => {});
          } else {
            await Deno.remove(dir, { recursive: true });
          }
        }
      },
    ),
    { numRuns: 100 },
  );
  console.error(`head base invariant coverage: ${JSON.stringify(coverage)}`);
  assert(
    coverage.served > 0 && coverage.servedRevoked > 0 &&
      coverage.rolledBack > 0 && coverage.servedAfterRewind > 0,
  );
});
