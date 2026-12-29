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

import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  lockAttemptOutcome,
  LockfileRepository,
} from "./lockfile_repository.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { UserError } from "../../domain/errors.ts";
import {
  lockfileAdvisoryLockPath,
  registerManagedConfig,
  resetManagedConfigRegistry,
} from "./paths.ts";
import { assertPathEquals } from "./path_test_helpers.ts";
import {
  readUpstreamExtensions,
  type UpstreamExtensionEntry,
} from "./upstream_extensions.ts";

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lockfile-repo-test-" });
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

Deno.test("LockfileRepository.create: missing lockfile yields empty cache", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);

    assertEquals(repo.getAllEntries(), {});
    assertEquals(repo.getEntry("@scope/missing"), null);
    assertEquals(repo.getLockedVersion("@scope/missing"), null);
  });
});

Deno.test("LockfileRepository.create: existing lockfile populates cache", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const initial = {
      "@scope/foo": {
        version: "2026.01.01.1",
        pulledAt: "2026-01-01T00:00:00.000Z",
        files: ["models/foo.ts"],
      },
    };
    await atomicWriteTextFile(path, JSON.stringify(initial, null, 2));

    const repo = await LockfileRepository.create(path);

    assertEquals(repo.getEntry("@scope/foo")?.version, "2026.01.01.1");
    assertEquals(repo.getLockedVersion("@scope/foo"), "2026.01.01.1");
    assertEquals(Object.keys(repo.getAllEntries()), ["@scope/foo"]);
  });
});

Deno.test("LockfileRepository: cross-instance snapshot regression — repoA caches old, repoB sees new", async () => {
  // mutates disk through a sibling repository, not repoA.writeEntry, to test
  // cross-instance staleness rather than within-instance coherence
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const initial = {
      "@scope/foo": {
        version: "2026.01.01.1",
        pulledAt: "2026-01-01T00:00:00.000Z",
      },
    };
    await atomicWriteTextFile(path, JSON.stringify(initial, null, 2));

    const repoA = await LockfileRepository.create(path);
    assertEquals(repoA.getLockedVersion("@scope/foo"), "2026.01.01.1");

    const sibling = await LockfileRepository.create(path);
    await sibling.writeEntry("@scope/foo", "2026.05.05.1", []);

    assertEquals(repoA.getLockedVersion("@scope/foo"), "2026.01.01.1");

    const repoB = await LockfileRepository.create(path);
    assertEquals(repoB.getLockedVersion("@scope/foo"), "2026.05.05.1");
  });
});

Deno.test("LockfileRepository.writeEntry: creates file and updates own cache", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "nested", "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);

    await repo.writeEntry("@scope/foo", "2026.05.05.1", ["models/foo.ts"], {
      checksum: "abc123",
    });

    assertEquals(repo.getEntry("@scope/foo")?.version, "2026.05.05.1");
    assertEquals(repo.getEntry("@scope/foo")?.checksum, "abc123");

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk["@scope/foo"].version, "2026.05.05.1");
    assertEquals(onDisk["@scope/foo"].files, ["models/foo.ts"]);
  });
});

Deno.test("LockfileRepository.writeEntry: sorts files[] for deterministic output, leaving out bundle cache paths", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);

    const unsorted = [
      "models/z.ts",
      ".swamp/bundles/abc/x.js",
      "models/a.ts",
      ".claude/skills/my-skill",
      "models/_lib/b.ts",
    ];
    await repo.writeEntry("@scope/foo", "1.0.0", unsorted);

    const sorted = [
      ".claude/skills/my-skill",
      "models/_lib/b.ts",
      "models/a.ts",
      "models/z.ts",
    ];
    assertEquals(repo.getEntry("@scope/foo")?.files, sorted);

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk["@scope/foo"].files, sorted);
  });
});

Deno.test("LockfileRepository.writeEntry: omits empty/undefined optional fields", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);

    await repo.writeEntry("@scope/foo", "2026.05.05.1", []);

    const entry = repo.getEntry("@scope/foo")!;
    assertEquals(entry.version, "2026.05.05.1");
    assertEquals(entry.files, []);
    assertEquals(entry.checksum, undefined);
    assertEquals(entry.serverUrl, undefined);
    assertEquals(entry.include, undefined);
  });
});

Deno.test("LockfileRepository.writeEntry: re-reads disk under lock to avoid clobbering siblings", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");

    const repoA = await LockfileRepository.create(path);

    const sibling = await LockfileRepository.create(path);
    await sibling.writeEntry("@scope/sibling", "1.0.0", []);

    await repoA.writeEntry("@scope/a", "2.0.0", []);

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(Object.keys(onDisk).sort(), ["@scope/a", "@scope/sibling"]);
  });
});

Deno.test("LockfileRepository.removeEntry: deletes key and persists", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/foo", "1.0.0", []);
    await repo.writeEntry("@scope/bar", "2.0.0", []);

    await repo.removeEntry("@scope/foo");

    assertEquals(repo.getEntry("@scope/foo"), null);
    assertEquals(repo.getEntry("@scope/bar")?.version, "2.0.0");

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(Object.keys(onDisk), ["@scope/bar"]);
  });
});

Deno.test("LockfileRepository.removeEntry: creates parent dir (symmetric with writeEntry)", async () => {
  await withTempDir(async (dir) => {
    // Construct against a path whose parent dir does NOT exist yet.
    // removeEntry must create it before acquireLock — otherwise
    // Deno.open hits NotFound and propagates an unhelpful error.
    const path = join(dir, "nested", "subdir", "upstream_extensions.json");
    const repo = new LockfileRepository(path, {});

    await repo.removeEntry("@scope/never-existed");

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(Object.keys(onDisk).length, 0);
  });
});

Deno.test("LockfileRepository.removeEntry: missing key is a no-op", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/keep", "1.0.0", []);

    await repo.removeEntry("@scope/never-existed");

    assertEquals(repo.getEntry("@scope/keep")?.version, "1.0.0");
  });
});

Deno.test("LockfileRepository: getAllEntries returns a defensive deep copy", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/foo", "1.0.0", ["models/foo.ts"], {
      include: ["dep.ts"],
    });

    const map = repo.getAllEntries();

    delete map["@scope/foo"];
    assertNotEquals(repo.getEntry("@scope/foo"), null);

    // Nested array mutation must not affect the cache either —
    // deep copy guards against `entries["@x/y"].files!.push(...)`
    // patterns that a shallow copy would propagate.
    const fresh = repo.getAllEntries();
    fresh["@scope/foo"].files!.push("INJECTED");
    fresh["@scope/foo"].include!.push("INJECTED");
    assertEquals(repo.getEntry("@scope/foo")?.files, ["models/foo.ts"]);
    assertEquals(repo.getEntry("@scope/foo")?.include, ["dep.ts"]);
  });
});

Deno.test("LockfileRepository: concurrent writers all complete via acquireLock retry", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const N = 5;

    const writers = Array.from({ length: N }, (_, i) =>
      (async () => {
        const repo = await LockfileRepository.create(path);
        await repo.writeEntry(`@scope/ext${i}`, `${i}.0.0`, []);
      })());

    await Promise.all(writers);

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(Object.keys(onDisk).length, N);
    for (let i = 0; i < N; i++) {
      assertEquals(onDisk[`@scope/ext${i}`].version, `${i}.0.0`);
    }
  });
});

Deno.test("LockfileRepository: lock-acquisition exhaustion throws UserError (clean CLI message, not stack trace)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const lockPath = `${path}.lock`;

    await Deno.writeTextFile(lockPath, "");

    const repo = await LockfileRepository.create(path);
    const error = await assertRejects(
      () => repo.writeEntry("@scope/foo", "1.0.0", []),
      UserError,
      "Could not acquire lock on upstream_extensions.json",
    );
    // Top-level error_output renderer keys off `instanceof UserError` to
    // emit a clean message rather than a stack trace; this assertion
    // pins the contract.
    assertEquals(error instanceof UserError, true);

    await Deno.remove(lockPath);
  });
});

Deno.test("LockfileRepository: cleans up .lock file on success path", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);

    await repo.writeEntry("@scope/foo", "1.0.0", []);

    let lockExists = true;
    try {
      await Deno.stat(`${path}.lock`);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) lockExists = false;
      else throw error;
    }
    assertEquals(lockExists, false);
  });
});

Deno.test("LockfileRepository: in-memory constructor takes explicit cache (test seam)", () => {
  const repo = new LockfileRepository("/test/repo/upstream_extensions.json", {
    "@scope/preset": {
      version: "9.9.9",
      pulledAt: "2026-01-01T00:00:00.000Z",
    },
  });

  assertEquals(repo.getLockedVersion("@scope/preset"), "9.9.9");
  assertEquals(repo.getEntry("@scope/preset")?.version, "9.9.9");
});

Deno.test("LockfileRepository.getEntry: a name that is only an object property is no entry", () => {
  const repo = new LockfileRepository("/test/repo/upstream_extensions.json", {
    "@scope/preset": {
      version: "9.9.9",
      pulledAt: "2026-01-01T00:00:00.000Z",
    },
  });

  for (const name of ["constructor", "__proto__", "toString"]) {
    assertEquals(repo.getEntry(name), null, name);
    assertEquals(repo.getLockedVersion(name), null, name);
  }
});

Deno.test("LockfileRepository.refresh: observes an entry written by another instance", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repoA = await LockfileRepository.create(path);
    const repoB = await LockfileRepository.create(path);

    await repoB.writeEntry("@scope/new", "2026.01.01.1", ["models/new.ts"]);
    assertEquals(repoA.getEntry("@scope/new"), null);

    await repoA.refresh();
    assertEquals(repoA.getLockedVersion("@scope/new"), "2026.01.01.1");
    assertEquals(repoA.getEntry("@scope/new")?.files, ["models/new.ts"]);
  });
});

Deno.test("LockfileRepository.refresh: drops an entry another instance removed", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repoA = await LockfileRepository.create(path);
    await repoA.writeEntry("@scope/gone", "2026.01.01.1", ["models/gone.ts"]);
    const repoB = await LockfileRepository.create(path);

    await repoB.removeEntry("@scope/gone");
    assertNotEquals(repoA.getEntry("@scope/gone"), null);

    await repoA.refresh();
    assertEquals(repoA.getEntry("@scope/gone"), null);
  });
});

Deno.test("LockfileRepository.refresh: a missing lockfile yields an empty cache", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = new LockfileRepository(path, {
      "@scope/in-memory": {
        version: "2026.01.01.1",
        pulledAt: "2026-01-01T00:00:00.000Z",
        files: [],
      },
    });

    await repo.refresh();
    assertEquals(repo.getAllEntries(), {});
  });
});

Deno.test("LockfileRepository.restoreEntries: puts entries back verbatim and deletes null ones in one write (swamp-club#2724)", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    // Unsorted files, an empty include and a key this version does not
    // know: writeEntry would rebuild all three.
    const prior: UpstreamExtensionEntry & { futureField: string } = {
      version: "2026.01.01.1",
      pulledAt: "2026-01-01T00:00:00.000Z",
      files: ["b.ts", "a.ts"],
      include: [],
      channel: "beta",
      futureField: "kept",
    };
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/upgraded", "2026.02.01.1", ["c.ts"]);
    await repo.writeEntry("@scope/dep", "1.0.0", ["d.ts"]);
    await repo.writeEntry("@scope/other", "3.0.0", ["o.ts"]);
    const other = repo.getEntry("@scope/other");

    await repo.restoreEntries({
      "@scope/upgraded": prior,
      "@scope/dep": null,
    });

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk["@scope/upgraded"], prior);
    assertEquals("@scope/dep" in onDisk, false);
    assertEquals(onDisk["@scope/other"], other);
    assertEquals(repo.getEntry("@scope/upgraded"), prior);
    assertEquals(repo.getEntry("@scope/dep"), null);
  });
});

Deno.test("LockfileRepository.restoreEntries: re-reads disk under the lock and releases it", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const stale = await LockfileRepository.create(path);
    const sibling = await LockfileRepository.create(path);
    await sibling.writeEntry("@scope/sibling", "1.0.0", ["s.ts"]);

    await stale.restoreEntries({ "@scope/gone": null });

    const fresh = await LockfileRepository.create(path);
    assertEquals(fresh.getEntry("@scope/sibling")?.version, "1.0.0");
    await assertRejects(() => Deno.lstat(`${path}.lock`), Deno.errors.NotFound);
  });
});

Deno.test("LockfileRepository.replaceAll: writes exactly the given entries and updates the cache", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/old", "1.0.0", []);

    const entries = {
      "@scope/new": { version: "2.0.0", pulledAt: "2026-09-30T00:00:00.000Z" },
    };
    await repo.replaceAll(entries);

    assertEquals(await readUpstreamExtensions(path), entries);
    assertEquals(repo.getAllEntries(), entries);
  });
});

Deno.test("LockfileRepository: a managed lockfile locks a sibling .lock file that sync never carries (swamp-club#2838)", async () => {
  await withTempDir(async (dir) => {
    const repoDir = join(dir, "repo");
    const configBase = join(dir, "cache", "config");
    const path = join(configBase, "upstream_extensions.json");
    registerManagedConfig(repoDir, true, configBase);
    try {
      // a <lockfile>.lock another checkout uploaded is ignored and does not
      // block writes
      await Deno.mkdir(configBase, { recursive: true });
      await Deno.writeTextFile(`${path}.lock`, "");
      const repo = await LockfileRepository.create(path);
      await repo.writeEntry("@scope/foo", "1.0.0", []);
      assertEquals(repo.getEntry("@scope/foo")?.version, "1.0.0");
      await Deno.remove(`${path}.lock`);

      // Writes contend on the sibling `.lock`, a name datastore sync
      // excludes in both directions.
      const lockPath = lockfileAdvisoryLockPath(path);
      assertPathEquals(lockPath, join(configBase, ".lock"));
      await Deno.writeTextFile(lockPath, "");
      await assertRejects(
        () => repo.writeEntry("@scope/bar", "1.0.0", []),
        UserError,
        "Could not acquire lock on upstream_extensions.json",
      );
      await Deno.remove(lockPath);

      await repo.removeEntry("@scope/foo");
      const leftovers: string[] = [];
      for await (const entry of Deno.readDir(configBase)) {
        leftovers.push(entry.name);
      }
      assertEquals(leftovers, ["upstream_extensions.json"]);
    } finally {
      resetManagedConfigRegistry();
    }
  });
});

Deno.test("LockfileRepository: repos sharing a filesystem datastore's lockfile contend on one lock", async () => {
  await withTempDir(async (dir) => {
    const shared = join(dir, "shared-datastore", "config");
    const path = join(shared, "upstream_extensions.json");
    registerManagedConfig(join(dir, "repo-a"), true, shared);
    registerManagedConfig(join(dir, "repo-b"), true, shared);
    try {
      await Deno.mkdir(shared, { recursive: true });
      // repo-a holds the lock; repo-b's write must wait on the same file.
      await Deno.writeTextFile(lockfileAdvisoryLockPath(path), "");
      const repoB = await LockfileRepository.create(path);
      await assertRejects(
        () => repoB.writeEntry("@scope/b", "1.0.0", []),
        UserError,
        "Could not acquire lock on upstream_extensions.json",
      );
      await Deno.remove(lockfileAdvisoryLockPath(path));
    } finally {
      resetManagedConfigRegistry();
    }
  });
});

Deno.test("lockfileAdvisoryLockPath: a lockfile outside every managed config base keeps <lockfile>.lock", () => {
  const path = join(
    Deno.cwd(),
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  assertEquals(lockfileAdvisoryLockPath(path), `${path}.lock`);
});

Deno.test("lockAttemptOutcome: AlreadyExists is retried, then busy, on every OS", () => {
  const error = new Deno.errors.AlreadyExists("exists");
  for (const os of ["windows", "linux", "darwin"] as const) {
    assertEquals(lockAttemptOutcome(error, false, os), "retry");
    assertEquals(lockAttemptOutcome(error, true, os), "busy");
  }
});

Deno.test("lockAttemptOutcome: Windows retries PermissionDenied as a lock pending deletion, then rethrows it (swamp-club#3167)", () => {
  const error = new Deno.errors.PermissionDenied("denied");
  assertEquals(lockAttemptOutcome(error, false, "windows"), "retry");
  assertEquals(lockAttemptOutcome(error, true, "windows"), "rethrow");
});

Deno.test("lockAttemptOutcome: PermissionDenied is rethrown at once outside Windows", () => {
  const error = new Deno.errors.PermissionDenied("denied");
  for (const os of ["linux", "darwin"] as const) {
    assertEquals(lockAttemptOutcome(error, false, os), "rethrow");
    assertEquals(lockAttemptOutcome(error, true, os), "rethrow");
  }
});

Deno.test("lockAttemptOutcome: other errors are rethrown at once", () => {
  for (const error of [new Deno.errors.NotFound("gone"), new Error("boom")]) {
    assertEquals(lockAttemptOutcome(error, false, "windows"), "rethrow");
    assertEquals(lockAttemptOutcome(error, false, "linux"), "rethrow");
  }
});

Deno.test({
  name:
    "LockfileRepository.writeEntry: a lock path held by a directory reports a busy lock after the retries",
  // Which error Windows gives for create-new over a directory depends on how
  // Deno opens the file; the lockAttemptOutcome tests cover Windows anywhere.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "upstream_extensions.json");
      await Deno.mkdir(lockfileAdvisoryLockPath(path), { recursive: true });
      const repo = await LockfileRepository.create(path);
      await assertRejects(
        () => repo.writeEntry("@test/blocked", "1.0.0", ["f.ts"], {}),
        UserError,
        "Another operation may be in progress",
      );
    });
  },
});

Deno.test("LockfileRepository.writeEntry: records publishedChannel next to channel, and omits it when unknown", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/known", "2026.10.01.1", ["a.ts"], {
      publishedChannel: "beta",
    });
    await repo.writeEntry("@scope/unknown", "2026.10.01.1", ["b.ts"], {
      channel: "beta",
    });

    const onDisk = await readUpstreamExtensions(path);
    assertEquals(onDisk["@scope/known"].publishedChannel, "beta");
    assertEquals(onDisk["@scope/known"].channel, undefined);
    assertEquals("publishedChannel" in onDisk["@scope/unknown"], false);
    assertEquals(onDisk["@scope/unknown"].channel, "beta");
  });
});

/**
 * a lockfile entry as a Windows checkout writes it, sorted there: a backslash
 * sorts after "A", a slash before it
 */
const WINDOWS_ENTRY = {
  version: "1.0.0",
  pulledAt: "2026-01-01T00:00:00.000Z",
  files: [
    ".swamp\\bundles\\2f6574ec\\a.js",
    ".swamp\\pulled-extensions\\@w\\ext\\modelsA.ts",
    ".swamp\\pulled-extensions\\@w\\ext\\models\\a.ts",
  ],
};

Deno.test("LockfileRepository.writeEntry: writes backslash paths with forward slashes", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/foo", "1.0.0", ["models\\_lib\\b.ts"], {
      include: ["models\\_lib\\c.ts"],
    });
    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk["@scope/foo"].files, ["models/_lib/b.ts"]);
    assertEquals(onDisk["@scope/foo"].include, ["models/_lib/c.ts"]);
  });
});

Deno.test("LockfileRepository.writeEntry: rewrites other entries written on Windows", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(path, JSON.stringify({ "@w/ext": WINDOWS_ENTRY }));
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/foo", "1.0.0", ["models/foo.ts"]);
    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk["@w/ext"].files, [
      ".swamp/pulled-extensions/@w/ext/modelsA.ts",
      ".swamp/pulled-extensions/@w/ext/models/a.ts",
    ]);
  });
});

Deno.test("LockfileRepository.normalize: rewrites a lockfile written on Windows, sorted, once", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(path, JSON.stringify({ "@w/ext": WINDOWS_ENTRY }));
    const repo = await LockfileRepository.create(path);

    assertEquals(await repo.normalize(), true);
    const expected = {
      ...WINDOWS_ENTRY,
      files: [
        ".swamp/pulled-extensions/@w/ext/models/a.ts",
        ".swamp/pulled-extensions/@w/ext/modelsA.ts",
      ],
    };
    const normalized = await Deno.readTextFile(path);
    assertEquals(JSON.parse(normalized), { "@w/ext": expected });
    assertEquals(repo.getEntry("@w/ext"), expected);

    assertEquals(await repo.normalize(), false);
    assertEquals(await Deno.readTextFile(path), normalized);
  });
});

Deno.test("LockfileRepository.normalize: leaves a canonical lockfile's bytes alone", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    // Compact JSON: only path changes trigger a rewrite, not formatting.
    const written = JSON.stringify({
      "@scope/foo": { version: "1.0.0", files: ["models/foo.ts"] },
    });
    await Deno.writeTextFile(path, written);
    const repo = await LockfileRepository.create(path);
    assertEquals(await repo.normalize(), false);
    assertEquals(await Deno.readTextFile(path), written);
  });
});

Deno.test("LockfileRepository.normalize: refuses a lockfile with a repeated key and leaves its bytes alone", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    const written =
      '{\n  "@a/x": {"version": "1.0.0", "files": ["a\\\\b"]},\n' +
      '  "@a/x": {"version": "2.0.0", "files": ["c\\\\d"]}\n}\n';
    await Deno.writeTextFile(path, written);
    await assertRejects(() => repo.normalize(), SyntaxError, "more than once");
    assertEquals(await Deno.readTextFile(path), written);
  });
});

Deno.test("LockfileRepository.normalize: a missing lockfile creates nothing", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "models", "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    assertEquals(await repo.normalize(), false);
    assertEquals([...Deno.readDirSync(dir)], []);
  });
});

Deno.test("LockfileRepository.writeEntry: records dependencies when given, an empty list included", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "upstream_extensions.json");
    const repo = await LockfileRepository.create(path);
    await repo.writeEntry("@scope/a", "2026.01.01.1", [], {
      dependencies: ["@scope/b@2026.01.01.1"],
    });
    await repo.writeEntry("@scope/b", "2026.01.01.1", [], { dependencies: [] });
    await repo.writeEntry("@scope/c", "2026.01.01.1", []);

    const onDisk = JSON.parse(await Deno.readTextFile(path));
    assertEquals(onDisk["@scope/a"].dependencies, ["@scope/b@2026.01.01.1"]);
    assertEquals(onDisk["@scope/b"].dependencies, []);
    assertEquals("dependencies" in onDisk["@scope/c"], false);
  });
});
