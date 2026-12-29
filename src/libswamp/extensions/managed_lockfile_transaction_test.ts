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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import type {
  LockfileEntryDelta,
  PendingLockfilePublish,
} from "../../infrastructure/persistence/pending_lockfile_publish.ts";
import {
  readUpstreamExtensions,
  type UpstreamExtensionsMap,
} from "../../infrastructure/persistence/upstream_extensions.ts";
import { LockfilePublishRefusedError } from "../../domain/extensions/lockfile_publish_refused_error.ts";
import { runInRootUnitOfWork } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import {
  createRootLockfileSync,
  inManagedLockfileTransaction,
  LockfilePublishWiringError,
  ManagedLockfileTransaction,
  ManagedLockfileUnpublishedError,
  refreshManagedLockfile,
  withManagedLockfileTransaction,
} from "./managed_lockfile_transaction.ts";

const PULLED_AT = "2026-09-30T00:00:00.000Z";

/**
 * runs the transaction with no root unit of work, as the fake sync port
 * publishes without one
 */
const noRoot = <T>(fn: () => Promise<T>): Promise<T> => fn();
const entry = (version: string) => ({ version, pulledAt: PULLED_AT });

interface Harness {
  lockfilePath: string;
  events: string[];
  remote: { entries: UpstreamExtensionsMap };
  pending: { value: PendingLockfilePublish };
  failPublish: { value: boolean };
  refusePublish: { value: boolean };
  failClear: { value: boolean };
  pushSendsNothing: { value: boolean };
  mustUpload: boolean[];
  earlierChangeOnly: boolean[];
  warnings: string[];
  transaction: (
    publishFailure?: "throw" | "defer",
  ) => ManagedLockfileTransaction;
}

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lockfile-txn-" });
  try {
    const lockfilePath = join(dir, "config", "upstream_extensions.json");
    const events: string[] = [];
    const remote = { entries: {} as UpstreamExtensionsMap };
    const pending = { value: { kind: "none" } as PendingLockfilePublish };
    const failPublish = { value: false };
    const refusePublish = { value: false };
    const failClear = { value: false };
    const pushSendsNothing = { value: false };
    const mustUpload: boolean[] = [];
    const earlierChangeOnly: boolean[] = [];
    const warnings: string[] = [];
    const transaction = (publishFailure?: "throw" | "defer") =>
      new ManagedLockfileTransaction({
        lockfilePath,
        inRoot: noRoot,
        publishFailure,
        onWarning: (message) => warnings.push(message),
        lock: {
          acquire: () => {
            events.push("acquire");
            return Promise.resolve();
          },
          release: () => {
            events.push("release");
            return Promise.resolve();
          },
        },
        sync: {
          hydrate: async () => {
            events.push("hydrate");
            await new LockfileRepository(lockfilePath).replaceAll(
              structuredClone(remote.entries),
            );
          },
          publish: async (options) => {
            events.push("publish");
            mustUpload.push(options.mustUpload);
            earlierChangeOnly.push(options.earlierChangeOnly);
            if (refusePublish.value) {
              throw new LockfilePublishRefusedError(
                new Error("Not authorized to admin access:*"),
              );
            }
            if (failPublish.value) throw new Error("datastore unreachable");
            if (pushSendsNothing.value) {
              if (options.mustUpload) {
                throw new Error("the push uploaded nothing");
              }
              return;
            }
            remote.entries = await readUpstreamExtensions(lockfilePath);
          },
        },
        pending: {
          read: () => Promise.resolve(pending.value),
          write: (delta: LockfileEntryDelta) => {
            events.push("pending-write");
            pending.value = { kind: "delta", delta };
            return Promise.resolve();
          },
          clear: () => {
            if (failClear.value) return Promise.reject(new Error("disk full"));
            pending.value = { kind: "none" };
            return Promise.resolve();
          },
        },
      });
    await fn({
      lockfilePath,
      events,
      remote,
      pending,
      failPublish,
      refusePublish,
      failClear,
      pushSendsNothing,
      mustUpload,
      earlierChangeOnly,
      warnings,
      transaction,
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("ManagedLockfileTransaction.run: fetches under the lock, keeps a peer's entry and publishes the change", async () => {
  await withHarness(async (h) => {
    h.remote.entries = { "@peer/p": entry("1") };
    await new LockfileRepository(h.lockfilePath).replaceAll({});

    await h.transaction().run(async () => {
      h.events.push("change");
      const repo = await LockfileRepository.create(h.lockfilePath);
      await repo.writeEntry("@me/x", "1", []);
    });

    assertEquals(h.events, [
      "acquire",
      "hydrate",
      "change",
      "pending-write",
      "publish",
      "release",
    ]);
    assertEquals(Object.keys(h.remote.entries).sort(), ["@me/x", "@peer/p"]);
    assertEquals(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a change that writes nothing publishes nothing", async () => {
  await withHarness(async (h) => {
    h.remote.entries = { "@peer/p": entry("1") };
    await h.transaction().refresh();
    assertEquals(h.events, ["acquire", "hydrate", "release"]);
    assertEquals(h.pending.value, { kind: "none" });
    assertEquals(await readUpstreamExtensions(h.lockfilePath), {
      "@peer/p": entry("1"),
    });
  });
});

Deno.test("ManagedLockfileTransaction.run: nested runs join the outer transaction and publish once", async () => {
  await withHarness(async (h) => {
    const transaction = h.transaction();
    await transaction.run(async () => {
      await transaction.run(async () => {
        await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
          "@me/dep",
          "1",
          [],
        );
      });
      await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
        "@me/x",
        "1",
        [],
      );
    });
    assertEquals(h.events.filter((e) => e === "acquire").length, 1);
    assertEquals(h.events.filter((e) => e === "publish").length, 1);
    assertEquals(Object.keys(h.remote.entries).sort(), ["@me/dep", "@me/x"]);
  });
});

Deno.test("ManagedLockfileTransaction.run: a failed publish is recorded and replayed after the next fetch", async () => {
  await withHarness(async (h) => {
    h.failPublish.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      Error,
      "datastore unreachable",
    );
    assertEquals(h.pending.value.kind, "delta");
    assertEquals(h.events.at(-1), "release");

    h.remote.entries = { "@peer/p": entry("1") };
    h.failPublish.value = false;
    await h.transaction().refresh();

    assertEquals(Object.keys(h.remote.entries).sort(), ["@me/x", "@peer/p"]);
    assertEquals(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a replayed removal survives the fetch", async () => {
  await withHarness(async (h) => {
    h.remote.entries = { "@me/x": entry("1"), "@peer/p": entry("1") };
    h.pending.value = {
      kind: "delta",
      delta: { upserts: {}, removals: ["@me/x"] },
    };
    await h.transaction().refresh();
    assertEquals(Object.keys(h.remote.entries), ["@peer/p"]);
  });
});

Deno.test("ManagedLockfileTransaction.run: a legacy record merges local entries into the fetched lockfile", async () => {
  await withHarness(async (h) => {
    await new LockfileRepository(h.lockfilePath).replaceAll({
      "@me/x": entry("2"),
    });
    h.remote.entries = { "@me/x": entry("1"), "@peer/p": entry("1") };
    h.pending.value = { kind: "unknown" };

    await h.transaction().refresh();

    assertEquals(h.remote.entries, {
      "@me/x": entry("2"),
      "@peer/p": entry("1"),
    });
    assertEquals(h.warnings.length, 1);
    assertEquals(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a change that throws after writing still publishes, and its error wins", async () => {
  await withHarness(async (h) => {
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
          throw new Error("dependency failed");
        }),
      Error,
      "dependency failed",
    );
    assertEquals(Object.keys(h.remote.entries), ["@me/x"]);

    h.failPublish.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/y",
            "1",
            [],
          );
          throw new Error("dependency failed");
        }),
      Error,
      "dependency failed",
    );
    assertEquals(h.pending.value.kind, "delta");
  });
});

Deno.test("ManagedLockfileTransaction.run: a failed fetch changes nothing and releases the lock", async () => {
  await withHarness(async (h) => {
    const transaction = new ManagedLockfileTransaction({
      lockfilePath: h.lockfilePath,
      inRoot: noRoot,
      lock: {
        acquire: () => Promise.resolve(void h.events.push("acquire")),
        release: () => Promise.resolve(void h.events.push("release")),
      },
      sync: {
        hydrate: () => Promise.reject(new Error("fetch failed")),
        publish: () => Promise.resolve(void h.events.push("publish")),
      },
      pending: {
        read: () => Promise.resolve({ kind: "none" }),
        write: () => Promise.resolve(),
        clear: () => Promise.resolve(),
      },
    });
    let ran = false;
    await assertRejects(
      () =>
        transaction.run(() => {
          ran = true;
          return Promise.resolve();
        }),
      Error,
      "fetch failed",
    );
    assertEquals(ran, false);
    assertEquals(h.events, ["acquire", "release"]);
  });
});

Deno.test("ManagedLockfileTransaction.run: deferred publish failures warn and complete", async () => {
  await withHarness(async (h) => {
    h.failPublish.value = true;
    await h.transaction("defer").run(async () => {
      await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
        "@me/x",
        "1",
        [],
      );
    });
    assertEquals(h.warnings.length, 1);
    assertEquals(h.pending.value.kind, "delta");
  });
});

Deno.test("inManagedLockfileTransaction: runs through the ambient transaction only for its lockfile", async () => {
  await withHarness(async (h) => {
    const transaction = h.transaction();
    await withManagedLockfileTransaction(transaction, async () => {
      await inManagedLockfileTransaction(
        join(h.lockfilePath, "..", "..", "other.json"),
        () => Promise.resolve(),
      );
      assertEquals(h.events, []);
      await inManagedLockfileTransaction(h.lockfilePath, () => {
        h.events.push("change");
        return Promise.resolve();
      });
    });
    assertEquals(h.events, [
      "acquire",
      "hydrate",
      "change",
      "release",
    ]);
  });
});

Deno.test("refreshManagedLockfile: refreshes the repository's snapshot from the fetched lockfile", async () => {
  await withHarness(async (h) => {
    const repo = await LockfileRepository.create(h.lockfilePath);
    h.remote.entries = { "@peer/p": entry("1") };

    await refreshManagedLockfile(repo);
    assertEquals(repo.getEntry("@peer/p"), null);

    await withManagedLockfileTransaction(h.transaction(), async () => {
      await refreshManagedLockfile(repo);
    });
    assertEquals(repo.getEntry("@peer/p")?.version, "1");
  });
});

Deno.test("ManagedLockfileTransaction.run: a pending change is published even when the fetch leaves it in place (no datastore lockfile yet)", async () => {
  await withHarness(async (h) => {
    const remote: { entries: UpstreamExtensionsMap | null } = {
      entries: null,
    };
    const pending = { value: { kind: "none" } as PendingLockfilePublish };
    let failPublish = true;
    const transaction = () =>
      new ManagedLockfileTransaction({
        lockfilePath: h.lockfilePath,
        inRoot: noRoot,
        lock: {
          acquire: () => Promise.resolve(),
          release: () => Promise.resolve(),
        },
        sync: {
          hydrate: async () => {
            if (remote.entries) {
              await new LockfileRepository(h.lockfilePath).replaceAll(
                remote.entries,
              );
            }
          },
          publish: async () => {
            if (failPublish) throw new Error("datastore unreachable");
            remote.entries = await readUpstreamExtensions(h.lockfilePath);
          },
        },
        pending: {
          read: () => Promise.resolve(pending.value),
          write: (delta) => {
            pending.value = { kind: "delta", delta };
            return Promise.resolve();
          },
          clear: () => {
            pending.value = { kind: "none" };
            return Promise.resolve();
          },
        },
      });

    await assertRejects(
      () =>
        transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      Error,
      "datastore unreachable",
    );
    assertEquals(remote.entries, null);

    // The retry sees the change already in the fetched copy; the diff is
    // empty, but the pending record still forces the publish.
    failPublish = false;
    await transaction().refresh();
    assertEquals(Object.keys(remote.entries ?? {}), ["@me/x"]);
    assertEquals(pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a second failed publish keeps the first change in the record (no datastore lockfile yet)", async () => {
  await withHarness(async (h) => {
    let remote: UpstreamExtensionsMap | null = null;
    const pending = { value: { kind: "none" } as PendingLockfilePublish };
    let failPublish = true;
    const transaction = () =>
      new ManagedLockfileTransaction({
        lockfilePath: h.lockfilePath,
        inRoot: noRoot,
        lock: {
          acquire: () => Promise.resolve(),
          release: () => Promise.resolve(),
        },
        sync: {
          hydrate: async () => {
            if (remote) {
              await new LockfileRepository(h.lockfilePath).replaceAll(remote);
            }
          },
          publish: async () => {
            if (failPublish) throw new Error("datastore unreachable");
            remote = await readUpstreamExtensions(h.lockfilePath);
          },
        },
        pending: {
          read: () => Promise.resolve(pending.value),
          write: (delta) => {
            pending.value = { kind: "delta", delta };
            return Promise.resolve();
          },
          clear: () => {
            pending.value = { kind: "none" };
            return Promise.resolve();
          },
        },
      });
    const install = (name: string) =>
      transaction().run(async () => {
        await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
          name,
          "1",
          [],
        );
      });

    await assertRejects(() => install("@me/x"), Error, "unreachable");
    await assertRejects(() => install("@me/y"), Error, "unreachable");
    remote = { "@peer/z": entry("1") };
    failPublish = false;
    await transaction().refresh();

    assertEquals(Object.keys(remote ?? {}).sort(), [
      "@me/x",
      "@me/y",
      "@peer/z",
    ]);
    assertEquals(pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a failed publish surfaces as ManagedLockfileUnpublishedError", async () => {
  await withHarness(async (h) => {
    h.failPublish.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      ManagedLockfileUnpublishedError,
      "datastore unreachable",
    );
  });
});

Deno.test("ManagedLockfileTransaction.run: a legacy record's local entries survive a fetch that overwrites the lockfile and then fails", async () => {
  await withHarness(async (h) => {
    await new LockfileRepository(h.lockfilePath).replaceAll({
      "@me/new": entry("1"),
    });
    h.pending.value = { kind: "unknown" };
    h.remote.entries = { "@peer/p": entry("1") };

    const failingFetch = new ManagedLockfileTransaction({
      lockfilePath: h.lockfilePath,
      inRoot: noRoot,
      lock: {
        acquire: () => Promise.resolve(),
        release: () => Promise.resolve(),
      },
      sync: {
        hydrate: async () => {
          await new LockfileRepository(h.lockfilePath).replaceAll(
            structuredClone(h.remote.entries),
          );
          throw new Error("timed out on a later file");
        },
        publish: () => Promise.resolve(),
      },
      pending: {
        read: () => Promise.resolve(h.pending.value),
        write: (delta) => {
          h.pending.value = { kind: "delta", delta };
          return Promise.resolve();
        },
        clear: () => {
          h.pending.value = { kind: "none" };
          return Promise.resolve();
        },
      },
    });
    await assertRejects(
      () => failingFetch.refresh(),
      Error,
      "timed out on a later file",
    );

    await h.transaction().refresh();
    assertEquals(Object.keys(h.remote.entries).sort(), ["@me/new", "@peer/p"]);
  });
});

Deno.test("ManagedLockfileTransaction.run: removing an extension an unpublished change added is recorded as a removal", async () => {
  await withHarness(async (h) => {
    h.failPublish.value = true;
    const change = (fn: (repo: LockfileRepository) => Promise<void>) =>
      h.transaction().run(async () =>
        fn(await LockfileRepository.create(h.lockfilePath))
      );
    await assertRejects(
      () => change((repo) => repo.writeEntry("@me/x", "1", [])),
      ManagedLockfileUnpublishedError,
    );
    await assertRejects(
      () => change((repo) => repo.removeEntry("@me/x")),
      ManagedLockfileUnpublishedError,
    );

    h.failPublish.value = false;
    await h.transaction().refresh();

    assertEquals(h.remote.entries, {});
    assertEquals(await readUpstreamExtensions(h.lockfilePath), {});
    assertEquals(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a replayed change is kept pending when the push sends nothing", async () => {
  await withHarness(async (h) => {
    h.failPublish.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      ManagedLockfileUnpublishedError,
    );

    h.remote.entries = { "@peer/p": entry("1") };
    h.failPublish.value = false;
    h.pushSendsNothing.value = true;
    await assertRejects(
      () => h.transaction().refresh(),
      ManagedLockfileUnpublishedError,
      "the push uploaded nothing",
    );
    assertEquals(h.mustUpload.at(-1), true);
    assertEquals(h.remote.entries, { "@peer/p": entry("1") });
    assertEquals(
      h.pending.value.kind === "delta" &&
        Object.keys(h.pending.value.delta.upserts),
      ["@me/x"],
    );

    h.pushSendsNothing.value = false;
    await h.transaction().refresh();
    assertEquals(Object.keys(h.remote.entries).sort(), ["@me/x", "@peer/p"]);
    assertEquals(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a deferred push that sends nothing warns and keeps the change pending", async () => {
  await withHarness(async (h) => {
    h.pushSendsNothing.value = true;
    await h.transaction("defer").run(async () => {
      await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
        "@me/x",
        "1",
        [],
      );
    });
    assertEquals(h.warnings.length, 1);
    assertEquals(h.remote.entries, {});
    assertEquals(h.pending.value.kind, "delta");
  });
});

Deno.test("ManagedLockfileTransaction.run: a pending change the datastore already has clears when the push sends nothing", async () => {
  await withHarness(async (h) => {
    h.remote.entries = { "@me/x": entry("1") };
    h.pending.value = {
      kind: "delta",
      delta: { upserts: { "@me/x": entry("1") }, removals: [] },
    } as PendingLockfilePublish;
    h.pushSendsNothing.value = true;

    await h.transaction().refresh();

    assertEquals(h.mustUpload, [false]);
    assertEquals(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.run: a publish of only an earlier change says so, and one carrying this change does not", async () => {
  await withHarness(async (h) => {
    h.failPublish.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      ManagedLockfileUnpublishedError,
    );
    await assertRejects(
      () => h.transaction().refresh(),
      ManagedLockfileUnpublishedError,
    );
    assertEquals(h.earlierChangeOnly, [false, true]);
  });
});

interface RootHarness {
  lockfilePath: string;
  events: string[];
  pending: { value: PendingLockfilePublish };
  roots: { value: number };
  pushed: { value: number | undefined };
  signals: (AbortSignal | undefined)[];
  transaction: (
    options?: { withRoot?: boolean; publishFailure?: "throw" | "defer" },
  ) => ManagedLockfileTransaction;
}

async function withRootHarness(
  fn: (h: RootHarness) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lockfile-root-" });
  try {
    const lockfilePath = join(dir, "config", "upstream_extensions.json");
    const events: string[] = [];
    const pending = { value: { kind: "none" } as PendingLockfilePublish };
    const roots = { value: 0 };
    const pushed = { value: 1 as number | undefined };
    const signals: (AbortSignal | undefined)[] = [];
    const markDirty = (path?: string) => {
      events.push(`mark ${path === undefined ? "(bulk)" : "lockfile"}`);
      return Promise.resolve();
    };
    const transaction = (
      { withRoot = true, publishFailure }: {
        withRoot?: boolean;
        publishFailure?: "throw" | "defer";
      } = {},
    ) =>
      new ManagedLockfileTransaction({
        lockfilePath,
        publishFailure,
        inRoot: withRoot
          ? (run) => {
            roots.value++;
            return runInRootUnitOfWork(
              { markDirty },
              {
                flush: undefined,
                checkpoint: ({ signal }) => {
                  events.push("checkpoint");
                  signals.push(signal);
                  return Promise.resolve(pushed.value);
                },
              },
              () => run(),
            );
          }
          : noRoot,
        lock: {
          acquire: () => Promise.resolve(void events.push("acquire")),
          release: () => Promise.resolve(void events.push("release")),
        },
        sync: createRootLockfileSync({
          syncService: {
            pullChanged: () => {
              events.push("pull");
              return Promise.resolve(0);
            },
          },
          namespace: undefined,
          timeoutMs: 10_000,
          lockfilePath,
          markDirty,
        }),
        pending: {
          read: () => Promise.resolve(pending.value),
          write: (delta: LockfileEntryDelta) => {
            pending.value = { kind: "delta", delta };
            return Promise.resolve();
          },
          clear: () => {
            pending.value = { kind: "none" };
            return Promise.resolve();
          },
        },
      });
    await fn({
      lockfilePath,
      events,
      pending,
      roots,
      pushed,
      signals,
      transaction,
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function addEntry(lockfilePath: string, name: string): Promise<void> {
  return new LockfileRepository(lockfilePath).writeEntry(name, "1.0.0", []);
}

Deno.test("createRootLockfileSync: stages the lockfile, then pushes at the root's checkpoint, before the lock is released", async () => {
  await withRootHarness(async (h) => {
    await h.transaction().run(() => addEntry(h.lockfilePath, "@a/x"));
    assertEquals(h.events, [
      "acquire",
      "pull",
      "mark lockfile",
      "checkpoint",
      "release",
    ]);
    assertEquals(h.roots.value, 1);
    assertEquals(h.pending.value.kind, "none");
    assertEquals(h.signals[0] instanceof AbortSignal, true);
  });
});

Deno.test("createRootLockfileSync: a push that sends nothing when the lockfile must upload fails and keeps the change pending", async () => {
  await withRootHarness(async (h) => {
    h.pushed.value = 0;
    const error = await assertRejects(
      () => h.transaction().run(() => addEntry(h.lockfilePath, "@a/x")),
      ManagedLockfileUnpublishedError,
      "the push uploaded nothing",
    );
    assertEquals(error.code, "managed_config_unpublished");
    assertEquals(h.pending.value.kind, "delta");
  });
});

Deno.test("createRootLockfileSync: a push that reports no count is not a failed upload", async () => {
  await withRootHarness(async (h) => {
    h.pushed.value = undefined;
    await h.transaction().run(() => addEntry(h.lockfilePath, "@a/x"));
    assertEquals(h.pending.value.kind, "none");
  });
});

Deno.test("createRootLockfileSync: an empty change with an earlier pending record still stages and pushes at the checkpoint", async () => {
  await withRootHarness(async (h) => {
    h.pending.value = {
      kind: "delta",
      delta: { upserts: { "@a/earlier": entry("1.0.0") }, removals: [] },
    };
    await h.transaction().refresh();
    assertEquals(h.events, [
      "acquire",
      "pull",
      "mark lockfile",
      "checkpoint",
      "release",
    ]);
    assertEquals(h.pending.value.kind, "none");
  });
});

Deno.test("createRootLockfileSync: a change that writes nothing opens a root but stages and pushes nothing", async () => {
  await withRootHarness(async (h) => {
    await h.transaction().run(() => Promise.resolve());
    assertEquals(h.events, ["acquire", "pull", "release"]);
    assertEquals(h.roots.value, 1);
  });
});

Deno.test("ManagedLockfileTransaction.run: a nested run joins the outer run's root and publishes once", async () => {
  await withRootHarness(async (h) => {
    const transaction = h.transaction();
    await transaction.run(async () => {
      await addEntry(h.lockfilePath, "@a/x");
      await transaction.run(() => addEntry(h.lockfilePath, "@a/y"));
    });
    assertEquals(h.roots.value, 1);
    assertEquals(h.events.filter((event) => event === "checkpoint"), [
      "checkpoint",
    ]);
  });
});

Deno.test("createRootLockfileSync: a publish outside a root unit of work fails as a wiring error instead of pushing by hand", async () => {
  await withRootHarness(async (h) => {
    await assertRejects(
      () =>
        h.transaction({ withRoot: false }).run(() =>
          addEntry(h.lockfilePath, "@a/x")
        ),
      LockfilePublishWiringError,
      "outside a root unit of work",
    );
    assertEquals(h.events, ["acquire", "pull", "release"]);
    assertEquals(h.pending.value.kind, "delta");
  });
});

Deno.test("createRootLockfileSync: serve's defer does not turn a missing root into a warning", async () => {
  await withRootHarness(async (h) => {
    await assertRejects(
      () =>
        h.transaction({ withRoot: false, publishFailure: "defer" }).run(() =>
          addEntry(h.lockfilePath, "@a/x")
        ),
      LockfilePublishWiringError,
    );
  });
});

Deno.test("createRootLockfileSync: a missing root wins over a change that threw after writing", async () => {
  await withRootHarness(async (h) => {
    await assertRejects(
      () =>
        h.transaction({ withRoot: false }).run(async () => {
          await addEntry(h.lockfilePath, "@a/x");
          throw new Error("the change failed");
        }),
      LockfilePublishWiringError,
    );
  });
});

Deno.test("ManagedLockfileTransaction.run: a change refused for lack of access is not kept, and the datastore's entries come back", async () => {
  await withHarness(async (h) => {
    h.remote.entries = { "@peer/p": entry("1") };
    h.refusePublish.value = true;
    const error = await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      ManagedLockfileUnpublishedError,
      "Only an admin can change it",
    );
    assertEquals(error.code, "forbidden");
    assertEquals(error.message.includes("@me/x"), true);
    assertEquals(h.pending.value, { kind: "none" });
    assertEquals(
      await readUpstreamExtensions(h.lockfilePath),
      h.remote.entries,
    );
  });
});

Deno.test("ManagedLockfileTransaction.refresh: an earlier change refused for lack of access is dropped with a warning", async () => {
  await withHarness(async (h) => {
    h.remote.entries = { "@peer/p": entry("1") };
    h.pending.value = {
      kind: "delta",
      delta: { upserts: { "@me/x": entry("1") }, removals: [] },
    };
    h.refusePublish.value = true;

    await h.transaction().refresh();

    assertEquals<PendingLockfilePublish>(h.pending.value, { kind: "none" });
    assertEquals(h.warnings.length, 1);
    assertEquals(h.warnings[0].includes("@me/x"), true);
    assertEquals(
      await readUpstreamExtensions(h.lockfilePath),
      h.remote.entries,
    );
  });
});

Deno.test("ManagedLockfileTransaction.run: a refused publish does not replace the change's own error", async () => {
  await withHarness(async (h) => {
    h.refusePublish.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
          throw new Error("install failed");
        }),
      Error,
      "install failed",
    );
    assertEquals<PendingLockfilePublish>(h.pending.value, { kind: "none" });
  });
});

Deno.test("ManagedLockfileTransaction.refresh: an earlier change older than the datastore's pin is dropped without publishing", async () => {
  await withHarness(async (h) => {
    const moved = { version: "1", pulledAt: "2026-10-01T00:00:00.000Z" };
    h.remote.entries = { "@me/x": moved };
    h.pending.value = {
      kind: "delta",
      delta: { upserts: { "@me/x": entry("2") }, removals: [] },
    };

    await h.transaction().refresh();

    assertEquals(h.remote.entries, { "@me/x": moved });
    assertEquals<PendingLockfilePublish>(h.pending.value, { kind: "none" });
    assertEquals(h.events.includes("publish"), false);
    assertEquals(h.warnings.length, 1);
  });
});

Deno.test("ManagedLockfileTransaction.run: a refusal is still reported when the refused change cannot be cleared", async () => {
  await withHarness(async (h) => {
    h.refusePublish.value = true;
    h.failClear.value = true;
    await assertRejects(
      () =>
        h.transaction().run(async () => {
          await (await LockfileRepository.create(h.lockfilePath)).writeEntry(
            "@me/x",
            "1",
            [],
          );
        }),
      ManagedLockfileUnpublishedError,
      "Only an admin can change it",
    );
    assertEquals(h.warnings, ["Failed to drop the refused lockfile change"]);
  });
});
