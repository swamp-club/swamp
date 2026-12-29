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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type { Commit } from "../../../domain/datastore_v3/commit.ts";
import { HeadBaseRefusedError } from "../../../domain/datastore_v3/head_base/head_base_manifest.ts";
import { leaseOp } from "../../../domain/datastore_v3/op.ts";
import { Definition } from "../../../domain/definitions/definition.ts";
import { partitionOf } from "../../../domain/datastore_v3/partition_key.ts";
import {
  MODEL_TYPE,
  modelCommit,
  savePut,
  versionOp,
} from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { stageHeadBase } from "../head_base_reader.ts";
import {
  ObservedBaseStaging,
  SqliteCommitStore,
} from "../sqlite_commit_store.ts";
import { type FolderPort, HeadBaseDriver } from "./head_base_driver.ts";
import { InProcessFolder } from "./head_base_folder_port.ts";
import { streamHeadBase } from "../../../serve/head_base/head_base_route.ts";

const OTHER_MODEL = "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b";

async function save(seq: number, name: string): Promise<Commit> {
  return modelCommit(
    seq,
    [await savePut(name, seq), versionOp(name, seq)],
    { fence: 1, txnId: `txn-${name}-${seq}` },
  );
}

function otherLease(seq: number): Commit {
  return modelCommit(seq, [leaseOp({ holder: "serve", fence: 1 })], {
    partition: partitionOf({
      kind: "model",
      type: MODEL_TYPE,
      id: OTHER_MODEL,
    }),
    fence: 1,
    txnId: `lease-${seq}`,
  });
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-driver-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function filled(dir: string): Promise<SqliteCommitStore> {
  const copy = SqliteCommitStore.open(join(dir, "copy.db"));
  for (let seq = 1; seq <= 8; seq++) {
    await copy.append(await save(seq, `n${seq % 3}`));
    await copy.append(otherLease(seq));
  }
  await copy.compactHistory(6);
  return copy;
}

function driverFor(
  copy: SqliteCommitStore,
  folder: () => FolderPort,
  bound: () => number = () => copy.highWaterMark().cursor,
): HeadBaseDriver {
  return new HeadBaseDriver({
    namespace: "",
    copy: () => copy,
    bound,
    offering: () => true,
    folder,
    removeGeneration: (path) => Deno.remove(path).catch(() => {}),
  });
}

async function bodyText(response: Response): Promise<string> {
  const text = await new Response(
    response.body!.pipeThrough(new DecompressionStream("gzip")),
  ).text();
  return text;
}

Deno.test("HeadBaseDriver: a member stages the stream at the applied head, with every partition's head", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      await driver.refresh(new AbortController().signal);
      const response = streamHeadBase(driver, "", "alice", () => undefined);
      assertEquals(response.status, 200);
      const staging = ObservedBaseStaging.create(
        join(dir, "staging.db"),
        "",
      );
      try {
        const manifest = await stageHeadBase(
          response.body!,
          "",
          staging,
          new AbortController().signal,
        );
        assertEquals(manifest.head, copy.highWaterMark().cursor);
        assertEquals(manifest.logId, copy.logId());
        assertEquals(staging.heads().map((h) => h.seq).sort(), [8, 8]);
      } finally {
        staging.close();
      }
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseDriver: folds only through the applied bound, never past it", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    const bound = copy.highWaterMark().cursor - 2;
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
      () => bound,
    );
    try {
      await driver.refresh(new AbortController().signal);
      const held = driver.hold("alice")!;
      assertEquals(held.generation.head, bound);
      held.release();
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("streamHeadBase: a partition the caller may not read appears nowhere in the reply", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      await driver.refresh(new AbortController().signal);
      const whole = await bodyText(
        streamHeadBase(driver, "", "a", () => undefined),
      );
      assertStringIncludes(whole, OTHER_MODEL);
      const filtered = await bodyText(
        streamHeadBase(driver, "", "b", () => ({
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
          mayRead: (required) => !JSON.stringify(required).includes("hidden"),
        })),
      );
      assert(!filtered.includes(OTHER_MODEL), "the hidden model leaked");
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("streamHeadBase: a node with no fold, or a principal already streaming, answers 409", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      assertEquals(
        streamHeadBase(driver, "", "a", () => undefined).status,
        409,
      );
      assertEquals(
        streamHeadBase(undefined, "", "a", () => undefined).status,
        409,
      );
      await driver.refresh(new AbortController().signal);
      const first = streamHeadBase(driver, "", "a", () => undefined);
      assertEquals(
        streamHeadBase(driver, "", "a", () => undefined).status,
        409,
      );
      await first.body!.cancel();
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("stageHeadBase: refuses a body cut short, tampered or too expanded", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    const gz = (text: string) =>
      new Response(
        new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
      ).body!;
    const stage = async (body: ReadableStream<Uint8Array>) => {
      const staging = ObservedBaseStaging.create(
        join(dir, `s-${crypto.randomUUID()}.db`),
        "",
      );
      try {
        await stageHeadBase(body, "", staging, new AbortController().signal);
      } finally {
        staging.close();
      }
    };
    try {
      await driver.refresh(new AbortController().signal);
      const whole = await bodyText(
        streamHeadBase(driver, "", "a", () => undefined),
      );
      const lines = whole.trimEnd().split("\n");
      await assertRejects(
        async () => await stage(gz(lines.slice(0, -1).join("\n") + "\n")),
        HeadBaseRefusedError,
      );
      // the same lines and bytes in another order: only the hash tells
      const tampered = [lines[0], lines[2], lines[1], ...lines.slice(3)];
      await assertRejects(
        async () => await stage(gz(tampered.join("\n") + "\n")),
        HeadBaseRefusedError,
      );
      await assertRejects(
        async () => await stage(gz("\n".repeat(80 * 1024 ** 2))),
        HeadBaseRefusedError,
      );
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseDriver: a lease take mid-seed stops between pages, and nothing is offered after", async () => {
  await withDir(async (dir) => {
    const store = await filled(dir);
    let paused!: () => void;
    const pausedAt = new Promise<void>((resolve) => paused = resolve);
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => resume = resolve);
    let pages = 0;
    // the copy's base in pages of two entries, held at the second
    const copy = Object.assign(Object.create(store), {
      readCompactedBase: async (after: string | undefined) => {
        if (++pages === 2) {
          paused();
          await resumed;
        }
        return await store.readCompactedBase(after, 2);
      },
      changesSince: (cursor: number, limit: number) =>
        store.changesSince(cursor, limit),
      compactedPartition: (
        ...args: Parameters<SqliteCommitStore["compactedPartition"]>
      ) => store.compactedPartition(...args),
      logId: () => store.logId(),
      fileIdentityRows: () => store.fileIdentityRows(),
    }) as SqliteCommitStore;
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
      () => store.highWaterMark().cursor,
    );
    try {
      const refreshing = driver.refresh(new AbortController().signal).then(
        () => "folded",
        () => "stopped",
      );
      await pausedAt;
      const stopping = driver.stop();
      resume();
      await stopping;
      assertEquals(await refreshing, "stopped");
      assertEquals(pages, 2);
      assertEquals(driver.hold("alice"), undefined);
    } finally {
      await driver.stop();
      await store.close();
    }
  });
});

Deno.test("HeadBaseDriver: a lease take mid-fold aborts the compaction, and nothing is offered after", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    let folding!: () => void;
    const started = new Promise<void>((resolve) => folding = resolve);
    const driver = driverFor(copy, () => {
      const folder = new InProcessFolder(join(dir, "fold"), "");
      return {
        beginSeed: () => folder.beginSeed(),
        addSeed: (entries) => folder.addSeed(entries),
        finishSeed: (point, rows) => folder.finishSeed(point, rows),
        append: (changes) => folder.append(changes),
        fold: async (signal) => {
          folding();
          await new Promise((resolve) =>
            signal.addEventListener("abort", resolve, { once: true })
          );
          return await folder.fold(signal);
        },
        close: () => folder.close(),
      };
    });
    try {
      const refreshing = driver.refresh(new AbortController().signal).then(
        () => "folded",
        () => "stopped",
      );
      await started;
      await driver.stop();
      assertEquals(await refreshing, "stopped");
      assertEquals(driver.hold("alice"), undefined);
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("streamHeadBase: a commit past the applied bound is never streamed, whatever the caller may read", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    for (let seq = 1; seq <= 6; seq++) await copy.append(await save(seq, "a"));
    // what a revoke at the bound would hide: written after it, not yet applied
    const bound = copy.highWaterMark().cursor;
    for (let seq = 7; seq <= 9; seq++) await copy.append(await save(seq, "a"));
    await copy.append(otherLease(1));
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
      () => bound,
    );
    try {
      await driver.refresh(new AbortController().signal);
      const lines = (await bodyText(streamHeadBase(driver, "", "a", () =>
        undefined)))
        .trimEnd().split("\n").map((line) => JSON.parse(line));
      assertEquals(lines[0].manifest.head, bound);
      const versions = lines
        .filter((line) => line.entry?.kind === "version")
        .map((line) => line.entry.metadata.version as number);
      assert(versions.length > 0, "the applied versions are streamed");
      assert(
        versions.every((version) => version <= 6),
        `versions past the bound leaked: ${versions}`,
      );
      assert(
        !lines.some((line) => JSON.stringify(line).includes(OTHER_MODEL)),
        "a partition first written past the bound leaked",
      );
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseDriver: a refresh that keeps failing reseeds after a wait that doubles, never every tick", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    let now = 1_000_000;
    let seeds = 0;
    const driver = new HeadBaseDriver({
      namespace: "",
      copy: () => copy,
      bound: () => copy.highWaterMark().cursor,
      offering: () => true,
      folder: () => {
        seeds++;
        const folder = new InProcessFolder(join(dir, `fold-${seeds}`), "");
        return {
          beginSeed: () => folder.beginSeed(),
          addSeed: (entries) => folder.addSeed(entries),
          finishSeed: (point, rows) => folder.finishSeed(point, rows),
          append: () => Promise.reject(new Error("the copy diverged")),
          fold: (signal) => folder.fold(signal),
          close: () => folder.close(),
        };
      },
      removeGeneration: (path) => Deno.remove(path).catch(() => {}),
      now: () => now,
    });
    try {
      const tick = (ms: number) => {
        now += ms;
        return driver.refresh(new AbortController().signal);
      };
      await tick(0);
      assertEquals(seeds, 1);
      await tick(5_000);
      assertEquals(seeds, 1, "no reseed inside the first wait");
      await tick(5_000);
      assertEquals(seeds, 2, "reseeded once the first 10 s passed");
      await tick(10_000);
      assertEquals(seeds, 2, "the second wait is 20 s");
      await tick(10_000);
      assertEquals(seeds, 3);
      assertEquals(driver.hold("alice"), undefined);
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseDriver: a fold is published at most every 5 minutes, or every 60 s while 200 commits are pending", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    let now = 1_000_000;
    let seq = 8;
    const write = async (count: number) => {
      for (let i = 0; i < count; i++) await copy.append(await save(++seq, "z"));
    };
    const driver = new HeadBaseDriver({
      namespace: "",
      copy: () => copy,
      bound: () => copy.highWaterMark().cursor,
      offering: () => true,
      folder: () => new InProcessFolder(join(dir, "fold"), ""),
      removeGeneration: (path) => Deno.remove(path).catch(() => {}),
      now: () => now,
    });
    const head = () => {
      const held = driver.hold("probe")!;
      held.release();
      return held.generation.head;
    };
    try {
      const tick = async (ms: number) => {
        now += ms;
        await driver.refresh(new AbortController().signal);
      };
      await tick(0);
      const first = head();
      await write(5);
      await tick(60_000);
      assertEquals(head(), first, "a few commits wait for the interval");
      await tick(240_000);
      assertEquals(
        head(),
        copy.highWaterMark().cursor,
        "published after 5 min",
      );
      const second = head();
      await write(200);
      await tick(10_000);
      assertEquals(head(), second, "never sooner than 60 s, however many pend");
      await tick(50_000);
      assert(head() > second, "200 pending commits publish once 60 s passed");
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseDriver: abandon returns at once while a fold's copy is in flight, and settled waits for it", async () => {
  await withDir(async (dir) => {
    const copy = await filled(dir);
    let folding!: () => void;
    const started = new Promise<void>((resolve) => folding = resolve);
    let finish!: () => void;
    const copying = new Promise<void>((resolve) => finish = resolve);
    let copied = false;
    const driver = driverFor(copy, () => {
      const folder = new InProcessFolder(join(dir, "fold"), "");
      return {
        beginSeed: () => folder.beginSeed(),
        addSeed: (entries) => folder.addSeed(entries),
        finishSeed: (point, rows) => folder.finishSeed(point, rows),
        append: (changes) => folder.append(changes),
        // a copy that, like Deno.copyFile, no abort reaches
        fold: async () => {
          folding();
          await copying;
          copied = true;
          return await folder.fold(new AbortController().signal);
        },
        close: () => folder.close(),
      };
    });
    try {
      const refreshing = driver.refresh(new AbortController().signal).then(
        () => "folded",
        () => "stopped",
      );
      await started;
      driver.abandon();
      assertEquals(driver.hold("alice"), undefined);
      assertEquals(copied, false, "abandon did not wait for the copy");
      finish();
      await driver.settled();
      assertEquals(copied, true);
      await refreshing;
      assertEquals(driver.hold("alice"), undefined);
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("streamHeadBase: a caller who can read none of several store pages in a row still gets the whole stream", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    for (let seq = 1; seq <= 600; seq++) {
      await copy.append(await save(seq, `n${seq}`));
    }
    for (let seq = 1; seq <= 3; seq++) await copy.append(otherLease(seq));
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      await driver.refresh(new AbortController().signal);
      const response = streamHeadBase(driver, "", "bob", () => ({
        resolver: {
          model: (ref) =>
            Promise.resolve({
              type: MODEL_TYPE,
              definition: Definition.create({
                id: ref.id,
                name: ref.id === OTHER_MODEL ? "shown" : "hidden",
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
        mayRead: (required) => !JSON.stringify(required).includes("hidden"),
      }));
      const text = await new Response(
        response.body!.pipeThrough(new DecompressionStream("gzip")),
      ).text();
      const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line));
      assert(lines.at(-1).trailer !== undefined, "the stream ended");
      assert(
        lines.some((line) => JSON.stringify(line).includes(OTHER_MODEL)),
        "the readable partition came through",
      );
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

const hideByName = (hidden: string) => ({
  resolver: {
    model: (ref: { id: string }) =>
      Promise.resolve({
        type: MODEL_TYPE,
        definition: Definition.create({
          id: ref.id,
          name: ref.id === OTHER_MODEL ? "other" : "main",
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
  mayRead: (required: readonly unknown[]) =>
    !JSON.stringify(required).includes(`"${hidden}"`),
});

Deno.test("HeadBaseDriver: a restore landing between the seed's last page and its marks starts the seed over", async () => {
  await withDir(async (dir) => {
    const store = await filled(dir);
    let restored = false;
    const copy = Object.assign(Object.create(store), {
      readCompactedBase: (after: string | undefined, limit: number) =>
        store.readCompactedBase(after, limit),
      // the marks are read after the page: the copy is compacted on, as an
      // in-place restore would move it, before they are answered
      compactedPartition: async (
        ...args: Parameters<SqliteCommitStore["compactedPartition"]>
      ) => {
        if (!restored) {
          restored = true;
          await store.compactHistory(10);
        }
        return await store.compactedPartition(...args);
      },
      changesSince: (cursor: number, limit: number) =>
        store.changesSince(cursor, limit),
      logId: () => store.logId(),
      fileIdentityRows: () => store.fileIdentityRows(),
      compactionPoint: () => store.compactionPoint(),
    }) as SqliteCommitStore;
    let finished = 0;
    const driver = driverFor(
      copy,
      () => {
        const folder = new InProcessFolder(join(dir, "fold"), "");
        return Object.assign(Object.create(folder), {
          finishSeed: (...args: Parameters<InProcessFolder["finishSeed"]>) => {
            finished++;
            return folder.finishSeed(...args);
          },
          beginSeed: () => folder.beginSeed(),
          addSeed: (...args: Parameters<InProcessFolder["addSeed"]>) =>
            folder.addSeed(...args),
          append: (...args: Parameters<InProcessFolder["append"]>) =>
            folder.append(...args),
          fold: (...args: Parameters<InProcessFolder["fold"]>) =>
            folder.fold(...args),
          close: () => folder.close(),
        });
      },
      () => store.highWaterMark().cursor,
    );
    try {
      await driver.refresh(new AbortController().signal);
      assertEquals(restored, true);
      assertEquals(finished, 0, "no seed was finished across the restore");
      assertEquals(driver.hold("alice"), undefined);
    } finally {
      await driver.stop();
      await store.close();
    }
  });
});

async function manySaves(dir: string): Promise<SqliteCommitStore> {
  const copy = SqliteCommitStore.open(join(dir, "copy.db"));
  for (let seq = 1; seq <= 600; seq++) {
    await copy.append(await save(seq, `n${seq}`));
  }
  for (let seq = 1; seq <= 3; seq++) await copy.append(otherLease(seq));
  return copy;
}

Deno.test("streamHeadBase: a stream pulled across a restore that rolls the copy back ends with no trailer", async () => {
  await withDir(async (dir) => {
    const copy = await manySaves(dir);
    let bound = copy.highWaterMark().cursor;
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
      () => bound,
    );
    try {
      await driver.refresh(new AbortController().signal);
      const response = streamHeadBase(driver, "", "a", () => undefined);
      const reader = response.body!
        .pipeThrough(new DecompressionStream("gzip"))
        .pipeThrough(new TextDecoderStream())
        .getReader();
      let text = (await reader.read()).value ?? "";
      bound = 1;
      let failed = false;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
        }
      } catch {
        failed = true;
      }
      assertEquals(failed, true, "the stream ended in an error");
      assert(!text.includes('"trailer"'), "no trailer was sent");
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("streamHeadBase: a revoke applied mid-stream hides what it covers from the next page on", async () => {
  await withDir(async (dir) => {
    const copy = await manySaves(dir);
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      await driver.refresh(new AbortController().signal);
      let pages = 0;
      // the policy snapshot changes after the first page: main is revoked
      const response = streamHeadBase(
        driver,
        "",
        "a",
        () => ++pages === 1 ? hideByName("nobody") : hideByName("main"),
      );
      const text = await new Response(
        response.body!.pipeThrough(new DecompressionStream("gzip")),
      ).text();
      const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line));
      assert(lines.at(-1).trailer !== undefined, "the stream completed");
      const mainEntries = lines.filter((line) =>
        line.entry !== undefined && !JSON.stringify(line).includes(OTHER_MODEL)
      ).length;
      assert(pages > 1, "the policy was read again per page");
      assert(
        mainEntries <= 600,
        `${mainEntries} revoked entries were sent after the first page`,
      );
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("streamHeadBase: a grant applied mid-stream shows what it covers from the next page on, with no decision kept from the earlier policy", async () => {
  await withDir(async (dir) => {
    const copy = await manySaves(dir);
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      await driver.refresh(new AbortController().signal);
      let pages = 0;
      const mainOf = async (filterNow: () => ReturnType<typeof hideByName>) => {
        const response = streamHeadBase(driver, "", "a", filterNow);
        const text = await new Response(
          response.body!.pipeThrough(new DecompressionStream("gzip")),
        ).text();
        const lines = text.trimEnd().split("\n").map((line) =>
          JSON.parse(line)
        );
        assert(lines.at(-1).trailer !== undefined, "the stream completed");
        return lines.filter((line) =>
          line.entry !== undefined &&
          !JSON.stringify(line).includes(OTHER_MODEL)
        ).length;
      };
      const whole = await mainOf(() => hideByName("nobody"));
      // main is hidden on the first page only, which holds at most a page of it
      const granted = await mainOf(() =>
        ++pages === 1 ? hideByName("main") : hideByName("nobody")
      );
      assert(pages > 2, "the policy was read again per page");
      let firstPages = 0;
      const firstOnly = await mainOf(() =>
        ++firstPages === 1 ? hideByName("nobody") : hideByName("main")
      );
      // one page holds at most 500 entries, so a policy kept past it shows
      assert(firstOnly <= 500, `${firstOnly} main entries after its revoke`);
      assertEquals(
        granted + firstOnly,
        whole + 1,
        "every main entry past the first page, and main's partition line once more",
      );
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});

Deno.test("HeadBaseDriver: a copy rewound within its log onto another history is never offered from the old fold, and is folded afresh", async () => {
  await withDir(async (dir) => {
    const copy = SqliteCommitStore.open(join(dir, "copy.db"));
    for (let seq = 1; seq <= 12; seq++) {
      await copy.append(await save(seq, `n${seq}`));
    }
    const driver = driverFor(
      copy,
      () => new InProcessFolder(join(dir, "fold"), ""),
    );
    try {
      await driver.refresh(new AbortController().signal);
      const before = driver.hold("probe")!;
      before.release();
      assertEquals(before.generation.head, copy.highWaterMark().cursor);

      // the same log restored to cursor 8, then other commits at 9..12
      const kept = (await copy.changesSince(0, 100)).slice(0, 8);
      const temp = join(dir, "rewound.db");
      const rewound = SqliteCommitStore.open(temp);
      for (const change of kept) await rewound.appendFromLeader(change);
      for (let seq = 9; seq <= 12; seq++) {
        await rewound.append(await save(seq, `other${seq}`));
      }
      await rewound.close();
      const db = new DatabaseSync(temp);
      db.prepare("UPDATE log_identity SET log_id = ? WHERE id = 1").run(
        copy.logId(),
      );
      db.close();
      await copy.installFileFrom(temp);
      assertEquals(copy.highWaterMark().cursor, before.generation.head);

      assertEquals(
        driver.hold("probe"),
        undefined,
        "the old fold is not offered over the rewound copy",
      );
      await driver.refresh(new AbortController().signal);
      const lines = (await bodyText(
        streamHeadBase(driver, "", "probe", () => undefined),
      )).trimEnd().split("\n").map((line) => JSON.parse(line));
      const text = JSON.stringify(lines);
      assert(text.includes("other9"), "the new history is folded");
      assert(!text.includes('"n9"'), "the abandoned history is gone");
    } finally {
      await driver.stop();
      await copy.close();
    }
  });
});
