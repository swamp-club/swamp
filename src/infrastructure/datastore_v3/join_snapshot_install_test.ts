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

import { assert, assertEquals, assertFalse } from "@std/assert";
import { join, SEPARATOR } from "@std/path";
import { createHash } from "node:crypto";
import {
  JOIN_INSTALL_MARKER,
  joinFromSnapshot,
  type JoinSnapshotPorts,
} from "./join_snapshot_install.ts";
import {
  JOIN_SNAPSHOT_FORMAT,
  JOIN_SNAPSHOT_PARTS,
  OWN_JOIN_SCHEMAS,
} from "./join_snapshot.ts";
import { READER_FEATURES } from "./serve_datastore_client.ts";
import { V3WriterBusyError } from "./v3_writer_lock.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";

// a gzip of nothing: every part decompresses, and none is read
const EMPTY_GZIP = new Uint8Array([
  0x1f,
  0x8b,
  0x08,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x03,
  0x03,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
]);

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    format: JOIN_SNAPSHOT_FORMAT,
    artifact: "0123456789abcdef0123456789abcdef",
    namespace: "",
    features: [...READER_FEATURES],
    schemas: { ...OWN_JOIN_SCHEMAS },
    position: { feedCursor: 3, basePoint: 2, heads: [] },
    fingerprint: "abc",
    parts: Object.fromEntries(
      JOIN_SNAPSHOT_PARTS.map((part) => [
        part,
        { sha256: sha(EMPTY_GZIP), size: EMPTY_GZIP.length },
      ]),
    ),
    ...overrides,
  };
}

interface Fakes {
  readonly calls: string[];
  fresh: boolean;
  /** fresh until the lock is taken: another process joined meanwhile */
  racedAfterLock: boolean;
  manifest: unknown;
  partBytes: Uint8Array;
  installJoinFails: boolean;
  installCopyFails: boolean;
  refusal: string | undefined;
  /** every lock the join asks for fails as busy */
  lockBusy: boolean;
  leaseLost: boolean;
  /** runs as the lock is taken: another process finishing meanwhile */
  onLock?: () => Promise<void>;
}

async function withPorts(
  fn: (ports: JoinSnapshotPorts, fakes: Fakes, copyDir: string) => Promise<
    void
  >,
): Promise<void> {
  const copyDir = await Deno.makeTempDir({ prefix: "swamp-join-ports-" });
  let locked = false;
  const fakes: Fakes = {
    calls: [],
    fresh: true,
    racedAfterLock: false,
    manifest: manifest(),
    partBytes: EMPTY_GZIP,
    installJoinFails: false,
    installCopyFails: false,
    refusal: undefined,
    lockBusy: false,
    leaseLost: false,
  };
  const ports: JoinSnapshotPorts = {
    client: {
      joinSnapshot: () => Promise.resolve(fakes.manifest),
      downloadJoinSnapshotPart: async (_artifact, _part, _size, path) => {
        await Deno.writeFile(path, fakes.partBytes);
        return { sha256: sha(fakes.partBytes), size: fakes.partBytes.length };
      },
    },
    copyDir,
    namespace: "",
    commitStore: {
      installJoinCopy: () => {
        fakes.calls.push("installJoinCopy");
        return fakes.installCopyFails
          ? Promise.reject(new Error("copy refused"))
          : Promise.resolve("rows" as const);
      },
      lastCursor: () => 0,
      compactionPoint: () => Promise.resolve(0),
    },
    state: {
      basePoint: () => 0,
      feedCursor: () => 0,
      hasReadFeed: () => !(fakes.fresh && !(locked && fakes.racedAfterLock)),
      joinRefusal: () => fakes.refusal,
      recordJoinInstalled: () => {
        fakes.calls.push("recordJoinInstalled");
      },
    },
    readModel: {
      isFresh: () => true,
      markReplayPending: () => {
        fakes.calls.push("markReplayPending");
      },
      installJoin: () => {
        fakes.calls.push("installJoin");
        return fakes.installJoinFails
          ? Promise.reject(new Error("install refused"))
          : Promise.resolve({ files: 2 });
      },
    },
    outboxEmpty: () => Promise.resolve(true),
    lockCopy: async () => {
      if (fakes.lockBusy) {
        throw new V3WriterBusyError(
          copyDir,
          new LockTimeoutError("copy", null, 0),
        );
      }
      await fakes.onLock?.();
      locked = true;
      return () => {
        locked = false;
        return Promise.resolve();
      };
    },
    leaseCurrent: () => !fakes.leaseLost,
  };
  try {
    await fn(ports, fakes, copyDir);
  } finally {
    await Deno.remove(copyDir, { recursive: true }).catch(() => {});
  }
}

const signal = () => new AbortController().signal;

async function leftovers(copyDir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(copyDir)) names.push(entry.name);
  return names;
}

Deno.test("joinFromSnapshot: installs the read model, then the copy, then its position", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    const outcome = await joinFromSnapshot(ports, signal());
    assertEquals(outcome, { installed: true, files: 2 });
    assertEquals(fakes.calls, [
      "installJoin",
      "installJoinCopy",
      "recordJoinInstalled",
    ]);
    assertEquals(await leftovers(copyDir), []);
  });
});

Deno.test("joinFromSnapshot: a copy that is not fresh never asks serve", async () => {
  await withPorts(async (ports, fakes) => {
    fakes.fresh = false;
    let asked = false;
    const outcome = await joinFromSnapshot({
      ...ports,
      client: {
        ...ports.client,
        joinSnapshot: () => {
          asked = true;
          return Promise.resolve(undefined);
        },
      },
    }, signal());
    assertFalse(outcome.installed);
    assertFalse(asked);
  });
});

Deno.test("joinFromSnapshot: no snapshot, another schema or a part that does not match its manifest loads the base", async () => {
  for (
    const change of [
      (f: Fakes) => {
        f.manifest = undefined;
      },
      (f: Fakes) => {
        f.manifest = manifest({
          schemas: {
            ...OWN_JOIN_SCHEMAS,
            commits: OWN_JOIN_SCHEMAS.commits + 1,
          },
        });
      },
      (f: Fakes) => {
        f.partBytes = new Uint8Array([1, 2, 3]);
      },
    ]
  ) {
    await withPorts(async (ports, fakes, copyDir) => {
      change(fakes);
      const outcome = await joinFromSnapshot(ports, signal());
      assertFalse(outcome.installed);
      assertEquals(fakes.calls, []);
      assertEquals(await leftovers(copyDir), []);
    });
  }
});

Deno.test("joinFromSnapshot: a copy another process joined while this one downloaded is left alone", async () => {
  await withPorts(async (ports, fakes) => {
    fakes.racedAfterLock = true;
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, []);
  });
});

Deno.test("joinFromSnapshot: a failed install marks a replay, never installs the copy, and leaves no marker", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    fakes.installJoinFails = true;
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, ["installJoin", "markReplayPending"]);
    assertEquals(await leftovers(copyDir), []);
  });
  await withPorts(async (ports, fakes, copyDir) => {
    fakes.installCopyFails = true;
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, [
      "installJoin",
      "installJoinCopy",
      "markReplayPending",
    ]);
    assertEquals(await leftovers(copyDir), []);
  });
});

Deno.test("joinFromSnapshot: a marker left by a crash marks a replay before anything else", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    await Deno.writeTextFile(join(copyDir, JOIN_INSTALL_MARKER), "{}");
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, ["markReplayPending"]);
    assert(!(await leftovers(copyDir)).includes(JOIN_INSTALL_MARKER));
  });
});

Deno.test("joinFromSnapshot: a snapshot of another log is refused before anything is replaced, and leaves no marker", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    fakes.refusal = "the join snapshot follows log b, the copy follows log a";
    const outcome = await joinFromSnapshot(ports, signal());
    assertEquals(outcome, { installed: false, reason: fakes.refusal });
    assertEquals(fakes.calls, []);
    assertEquals(await leftovers(copyDir), []);
  });
});

Deno.test("joinFromSnapshot: a marker another process is installing behind is waited out under the lease, never taken for a crash", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    const marker = join(copyDir, JOIN_INSTALL_MARKER);
    await Deno.writeTextFile(marker, "{}");
    // the other process finishes while this one waits on the lease
    fakes.onLock = async () => {
      fakes.onLock = undefined;
      await Deno.remove(marker);
      fakes.fresh = false;
    };
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, [], "no replay, no install");
  });
});

Deno.test("joinFromSnapshot: a marker seen while the lease stays busy marks a replay and is left for its holder", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    const marker = join(copyDir, JOIN_INSTALL_MARKER);
    await Deno.writeTextFile(marker, "{}");
    fakes.lockBusy = true;
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, ["markReplayPending"]);
    assert((await leftovers(copyDir)).includes(JOIN_INSTALL_MARKER));
  });
});

Deno.test("joinFromSnapshot: a copy another writer holds past the wait loads the base quietly, with no replay", async () => {
  await withPorts(async (ports, fakes) => {
    fakes.lockBusy = true;
    const outcome = await joinFromSnapshot(ports, signal());
    assertEquals(outcome, { installed: false, reason: "the copy is busy" });
    assertEquals(fakes.calls, []);
  });
});

Deno.test("joinFromSnapshot: a lease lost mid-install never installs the copy, and marks a replay", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    fakes.leaseLost = true;
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assertEquals(fakes.calls, ["installJoin", "markReplayPending"]);
    assertEquals(await leftovers(copyDir), []);
  });
});

Deno.test("joinFromSnapshot: two joins of one copy in one process, spelt apart, install once", async () => {
  await withPorts(async (ports, fakes, copyDir) => {
    const [a, b] = await Promise.all([
      joinFromSnapshot(ports, signal()),
      joinFromSnapshot(
        { ...ports, copyDir: `${copyDir}${SEPARATOR}.` },
        signal(),
      ),
    ]);
    assertEquals(a, b);
    assertEquals(
      fakes.calls.filter((call) => call === "installJoin").length,
      1,
    );
  });
});

Deno.test("joinFromSnapshot: a part that expands far past what was sent is refused before anything is installed", async () => {
  const bomb = await new Response(
    new Blob([new Uint8Array(1024 * 1024)]).stream().pipeThrough(
      new CompressionStream("gzip"),
    ),
  ).bytes();
  await withPorts(async (ports, fakes, copyDir) => {
    fakes.partBytes = bomb;
    fakes.manifest = manifest({
      parts: Object.fromEntries(
        JOIN_SNAPSHOT_PARTS.map((part) => [
          part,
          { sha256: sha(bomb), size: bomb.length },
        ]),
      ),
    });
    const outcome = await joinFromSnapshot(ports, signal());
    assertFalse(outcome.installed);
    assert(
      !outcome.installed && outcome.reason.includes("expands past"),
      JSON.stringify(outcome),
    );
    assertEquals(fakes.calls, []);
    assertEquals(await leftovers(copyDir), []);
  });
});
