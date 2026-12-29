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

import { assertControlPlaneStoreConformance } from "@swamp-club/swamp-testing";
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { join } from "@std/path";
import { FileSystemControlPlaneStore } from "./fs_control_plane_store.ts";
import { PathTraversalError } from "./safe_path.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({
    prefix: "swamp-control-plane-store-test-",
  });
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

Deno.test("FileSystemControlPlaneStore: put and get round-trip", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);
    const data = encoder.encode('{"instance":"i-1","ts":1234}');

    await store.put("heartbeats/i-1", data);
    const result = await store.get("heartbeats/i-1");

    assertEquals(result !== null, true);
    assertEquals(decoder.decode(result!), '{"instance":"i-1","ts":1234}');
  });
});

Deno.test("FileSystemControlPlaneStore: get returns null for missing key", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    const result = await store.get("heartbeats/nonexistent");
    assertEquals(result, null);
  });
});

Deno.test("FileSystemControlPlaneStore: put overwrites existing key", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("heartbeats/i-1", encoder.encode("v1"));
    await store.put("heartbeats/i-1", encoder.encode("v2"));
    const result = await store.get("heartbeats/i-1");

    assertEquals(decoder.decode(result!), "v2");
  });
});

Deno.test("FileSystemControlPlaneStore: delete removes key", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("heartbeats/i-1", encoder.encode("data"));
    await store.delete("heartbeats/i-1");
    const result = await store.get("heartbeats/i-1");

    assertEquals(result, null);
  });
});

Deno.test("FileSystemControlPlaneStore: delete is idempotent", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.delete("heartbeats/nonexistent");
    await store.delete("heartbeats/nonexistent");
    const result = await store.get("heartbeats/nonexistent");

    assertEquals(result, null);
  });
});

Deno.test("FileSystemControlPlaneStore: list with prefix filtering", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("heartbeats/i-1", encoder.encode("h1"));
    await store.put("heartbeats/i-2", encoder.encode("h2"));
    await store.put("pending-runs/r-1", encoder.encode("p1"));

    const heartbeats = await store.list("heartbeats");
    assertEquals(heartbeats, ["heartbeats/i-1", "heartbeats/i-2"]);

    const pending = await store.list("pending-runs");
    assertEquals(pending, ["pending-runs/r-1"]);
  });
});

Deno.test("FileSystemControlPlaneStore: list returns empty for missing prefix", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    const result = await store.list("nonexistent");
    assertEquals(result, []);
  });
});

Deno.test("FileSystemControlPlaneStore: nested key paths", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("deep/nested/path/key", encoder.encode("deep-value"));
    const result = await store.get("deep/nested/path/key");

    assertEquals(decoder.decode(result!), "deep-value");

    const keys = await store.list("deep/nested");
    assertEquals(keys, ["deep/nested/path/key"]);
  });
});

Deno.test("FileSystemControlPlaneStore: list returns sorted keys", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("heartbeats/z-last", encoder.encode("z"));
    await store.put("heartbeats/a-first", encoder.encode("a"));
    await store.put("heartbeats/m-middle", encoder.encode("m"));

    const keys = await store.list("heartbeats");
    assertEquals(keys, [
      "heartbeats/a-first",
      "heartbeats/m-middle",
      "heartbeats/z-last",
    ]);
  });
});

Deno.test("FileSystemControlPlaneStore: put/get binary data", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);
    const binary = new Uint8Array([0, 1, 2, 255, 128, 64]);

    await store.put("binary/record", binary);
    const result = await store.get("binary/record");

    assertEquals(result, binary);
  });
});

Deno.test("FileSystemControlPlaneStore: delete then put same key", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("key", encoder.encode("v1"));
    await store.delete("key");
    await store.put("key", encoder.encode("v2"));

    const result = await store.get("key");
    assertEquals(decoder.decode(result!), "v2");
  });
});

Deno.test("FileSystemControlPlaneStore: list with empty prefix returns all keys", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("heartbeats/i-1", encoder.encode("h1"));
    await store.put("pending-runs/r-1", encoder.encode("p1"));

    const all = await store.list("");
    assertEquals(all, ["heartbeats/i-1", "pending-runs/r-1"]);
  });
});

Deno.test("FileSystemControlPlaneStore: putIfAbsent on new key returns true", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);
    const data = encoder.encode("claimed");

    const result = await store.putIfAbsent("locks/job-1", data);

    assertEquals(result, true);
    assertEquals(decoder.decode((await store.get("locks/job-1"))!), "claimed");
  });
});

Deno.test("FileSystemControlPlaneStore: putIfAbsent on existing key returns false and preserves data", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("locks/job-1", encoder.encode("first"));
    const result = await store.putIfAbsent(
      "locks/job-1",
      encoder.encode("second"),
    );

    assertEquals(result, false);
    assertEquals(decoder.decode((await store.get("locks/job-1"))!), "first");
  });
});

Deno.test("FileSystemControlPlaneStore: putIfAbsent after delete returns true", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("locks/job-1", encoder.encode("original"));
    await store.delete("locks/job-1");
    const result = await store.putIfAbsent(
      "locks/job-1",
      encoder.encode("reclaimed"),
    );

    assertEquals(result, true);
    assertEquals(
      decoder.decode((await store.get("locks/job-1"))!),
      "reclaimed",
    );
  });
});

Deno.test("FileSystemControlPlaneStore: two rapid putIfAbsent calls — one wins", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    const [a, b] = await Promise.all([
      store.putIfAbsent("locks/race", encoder.encode("instance-a")),
      store.putIfAbsent("locks/race", encoder.encode("instance-b")),
    ]);

    assertEquals(
      [a, b].filter(Boolean).length,
      1,
      "exactly one call should succeed",
    );
    assertEquals(
      [a, b].filter((x) => !x).length,
      1,
      "exactly one call should fail",
    );

    const stored = decoder.decode((await store.get("locks/race"))!);
    const validPayloads = ["instance-a", "instance-b"];
    assertEquals(
      validPayloads.includes(stored),
      true,
      `stored data should match the winner's payload, got: ${stored}`,
    );
  });
});

Deno.test("FileSystemControlPlaneStore: delete cleans up empty parent directories", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("active-runs/instance-1/run-abc", encoder.encode("data"));
    await store.delete("active-runs/instance-1/run-abc");

    const controlDir = join(dir, "_control");
    const instanceDir = join(controlDir, "active-runs", "instance-1");
    const activeRunsDir = join(controlDir, "active-runs");

    const instanceExists = await Deno.stat(instanceDir).then(() => true).catch(
      () => false,
    );
    const activeRunsExists = await Deno.stat(activeRunsDir).then(() => true)
      .catch(() => false);

    assertEquals(instanceExists, false, "instance dir should be removed");
    assertEquals(activeRunsExists, false, "active-runs dir should be removed");
  });
});

Deno.test("FileSystemControlPlaneStore: delete preserves non-empty parent directories", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await store.put("active-runs/instance-1/run-a", encoder.encode("a"));
    await store.put("active-runs/instance-1/run-b", encoder.encode("b"));
    await store.delete("active-runs/instance-1/run-a");

    const remaining = await store.get("active-runs/instance-1/run-b");
    assertEquals(decoder.decode(remaining!), "b");
  });
});

Deno.test("FileSystemControlPlaneStore: rejects path traversal via ..", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await assertRejects(
      () => store.put("../../etc/passwd", encoder.encode("bad")),
      PathTraversalError,
    );
    await assertRejects(
      () => store.putIfAbsent!("../../etc/passwd", encoder.encode("bad")),
      PathTraversalError,
    );
    await assertRejects(
      () => store.get("../secret"),
      PathTraversalError,
    );
    await assertRejects(
      () => store.delete("heartbeats/../../outside"),
      PathTraversalError,
    );
    await assertRejects(
      () => store.list(".."),
      PathTraversalError,
    );
  });
});

Deno.test("FileSystemControlPlaneStore: rejects absolute path keys", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await assertRejects(
      () => store.put("/etc/passwd", encoder.encode("bad")),
      PathTraversalError,
    );
  });
});

Deno.test("FileSystemControlPlaneStore: rejects empty key", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);

    await assertRejects(
      () => store.put("", encoder.encode("bad")),
      PathTraversalError,
    );
  });
});

Deno.test("FileSystemControlPlaneStore: meets the control-plane store contract, across handles on one directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-cp-conformance-" });
  try {
    await assertControlPlaneStoreConformance(
      () => new FileSystemControlPlaneStore(dir),
      { concurrency: 16 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("FileSystemControlPlaneStore: putIfAbsent leaves no staging file behind, whether it wins or loses", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-cp-staging-" });
  try {
    const store = new FileSystemControlPlaneStore(dir);
    const data = new TextEncoder().encode("record");

    assertEquals(await store.putIfAbsent("claims/job", data), true);
    assertEquals(await store.putIfAbsent("claims/job", data), false);

    const names: string[] = [];
    for await (const entry of Deno.readDir(join(dir, "_control", "claims"))) {
      names.push(entry.name);
    }
    assertEquals(names, ["job"]);
    assertEquals(await store.list("claims/"), ["claims/job"]);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("FileSystemControlPlaneStore: put survives a delete removing the emptied parent between mkdir and write", async () => {
  await withTempDir(async (dir) => {
    const parent = join(dir, "_control", "pending-runs");
    let armed = false;
    let raced = false;
    const store: FileSystemControlPlaneStore = new FileSystemControlPlaneStore(
      dir,
      async (path, options) => {
        await Deno.mkdir(path, options);
        if (armed && !raced && path === parent) {
          raced = true;
          await store.delete("pending-runs/old");
        }
      },
    );
    await store.put("pending-runs/old", encoder.encode("old"));
    armed = true;

    await store.put("pending-runs/new", encoder.encode("new"));

    assertEquals(raced, true);
    assertEquals(decoder.decode((await store.get("pending-runs/new"))!), "new");
    assertEquals(await store.list("pending-runs/"), ["pending-runs/new"]);
  });
});

Deno.test("FileSystemControlPlaneStore: putIfAbsent survives a delete removing the emptied parent and leaves no staging file", async () => {
  await withTempDir(async (dir) => {
    const parent = join(dir, "_control", "claims");
    let armed = false;
    let raced = false;
    const store: FileSystemControlPlaneStore = new FileSystemControlPlaneStore(
      dir,
      async (path, options) => {
        await Deno.mkdir(path, options);
        if (armed && !raced && path === parent) {
          raced = true;
          await store.delete("claims/old");
        }
      },
    );
    await store.put("claims/old", encoder.encode("old"));
    armed = true;

    assertEquals(
      await store.putIfAbsent("claims/new", encoder.encode("new")),
      true,
    );

    assertEquals(raced, true);
    assertEquals(decoder.decode((await store.get("claims/new"))!), "new");
    const names: string[] = [];
    for await (const entry of Deno.readDir(parent)) names.push(entry.name);
    assertEquals(names, ["new"]);
  });
});

Deno.test("FileSystemControlPlaneStore: put of a nested key survives the mkdir itself losing an intermediate level", async () => {
  await withTempDir(async (dir) => {
    let failed = false;
    const store = new FileSystemControlPlaneStore(
      dir,
      async (path, options) => {
        if (!failed) {
          failed = true;
          throw new Deno.errors.NotFound(`mkdir ${path}`);
        }
        await Deno.mkdir(path, options);
      },
    );

    await store.put("active-runs/inst/run", encoder.encode("run"));

    assertEquals(failed, true);
    assertEquals(
      decoder.decode((await store.get("active-runs/inst/run"))!),
      "run",
    );
  });
});

Deno.test("FileSystemControlPlaneStore: put rejects with NotFound once a parent that keeps vanishing exhausts its attempts", async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const store = new FileSystemControlPlaneStore(
      dir,
      async (path, options) => {
        calls++;
        await Deno.mkdir(path, options);
        await Deno.remove(path);
      },
    );

    await assertRejects(
      () => store.put("pending-runs/new", encoder.encode("new")),
      Deno.errors.NotFound,
    );

    assertEquals(calls > 1, true);
    assertEquals(await store.get("pending-runs/new"), null);
  });
});

const PARENT_GONE_ERRORS: Record<string, () => Error> = {
  EINVAL: () =>
    Object.assign(new TypeError("Invalid argument (os error 22)"), {
      code: "EINVAL",
    }),
  EEXIST: () => new Deno.errors.AlreadyExists("File exists (os error 17)"),
};

for (const [code, makeError] of Object.entries(PARENT_GONE_ERRORS)) {
  for (const operation of ["put", "putIfAbsent"] as const) {
    Deno.test(`FileSystemControlPlaneStore: ${operation} tries again when the vanishing parent gives ${code}`, async () => {
      await withTempDir(async (dir) => {
        let calls = 0;
        const store = new FileSystemControlPlaneStore(
          dir,
          async (path, options) => {
            if (++calls === 1) throw makeError();
            await Deno.mkdir(path, options);
          },
        );

        await store[operation]("claims/new", encoder.encode("new"));

        assertEquals(calls, 2);
        assertEquals(decoder.decode((await store.get("claims/new"))!), "new");
        const names: string[] = [];
        for await (
          const entry of Deno.readDir(join(dir, "_control", "claims"))
        ) {
          names.push(entry.name);
        }
        assertEquals(names, ["new"]);
      });
    });
  }

  Deno.test(`FileSystemControlPlaneStore: put gives up on a persistent ${code} with the original error`, async () => {
    await withTempDir(async (dir) => {
      const failure = makeError();
      let calls = 0;
      const store = new FileSystemControlPlaneStore(dir, () => {
        calls++;
        return Promise.reject(failure);
      });

      const thrown = await assertRejects(() =>
        store.put("pending-runs/new", encoder.encode("new"))
      );

      assertStrictEquals(thrown, failure);
      assertEquals(calls, 5);
    });
  });
}

Deno.test("FileSystemControlPlaneStore: put does not try again for an unrelated error", async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const store = new FileSystemControlPlaneStore(dir, () => {
      calls++;
      return Promise.reject(new Deno.errors.PermissionDenied("denied"));
    });

    await assertRejects(
      () => store.put("pending-runs/new", encoder.encode("new")),
      Deno.errors.PermissionDenied,
    );

    assertEquals(calls, 1);
  });
});

Deno.test("FileSystemControlPlaneStore: list keeps every other record when a directory it walks is removed meanwhile", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemControlPlaneStore(dir);
    const kept = Array.from({ length: 20 }, (_, i) => `items/kept-${i}/1`);
    for (const key of kept) await store.put(key, encoder.encode("kept"));
    const gone = Array.from({ length: 200 }, (_, i) => `items/gone-${i}/1`);
    for (const key of gone) await store.put(key, encoder.encode("gone"));

    const removing = Promise.all(gone.map((key) => store.delete(key)));
    const listings = await Promise.all(
      Array.from({ length: 50 }, () => store.list("items/")),
    );
    await removing;

    for (const listed of listings) {
      assertEquals(
        listed.filter((key) => key.startsWith("items/kept-")),
        [...kept].sort(),
      );
    }
  });
});
