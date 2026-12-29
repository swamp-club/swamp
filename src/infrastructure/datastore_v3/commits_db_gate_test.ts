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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  CommitsDbGate,
  commitsDbGatePath,
  openGatedDatabase,
} from "./commits_db_gate.ts";

// Windows has no POSIX modes, and root ignores them.
const modesIgnored = Deno.build.os === "windows" || Deno.uid() === 0;

async function withDir(
  fn: (dir: string) => void | Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-commits-db-gate-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.chmod(dir, 0o700);
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function seed(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE commits (seq INTEGER); INSERT INTO commits VALUES (7)",
    );
  } finally {
    db.close();
  }
}

function firstSeq(db: DatabaseSync): number {
  return (db.prepare("SELECT seq FROM commits").get() as { seq: number }).seq;
}

// a handle of its own: Windows cannot upgrade a handle's shared lock
function freeForExclusive(path: string): boolean {
  const probe = Deno.openSync(commitsDbGatePath(path), { read: true });
  try {
    const free = probe.tryLockSync(true);
    if (free) probe.unlockSync();
    return free;
  } finally {
    probe.close();
  }
}

function exists(path: string): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test({
  name:
    "CommitsDbGate.holdShared: a reader in a directory that refuses the gate file holds no gate, and the read still works",
  ignore: modesIgnored,
  fn: async () => {
    await withDir(async (dir) => {
      const path = join(dir, "commits.db");
      seed(path);
      await Deno.chmod(dir, 0o555);
      assertEquals(CommitsDbGate.holdShared(path, true), undefined);
      const connection = openGatedDatabase(path, { readOnly: true });
      try {
        assertEquals(connection.gate, undefined);
        assertEquals(firstSeq(connection.db), 7);
      } finally {
        connection.close();
      }
      assertEquals(exists(commitsDbGatePath(path)), false);
    });
  },
});

Deno.test({
  name:
    "openGatedDatabase: a read-write open in a directory that refuses the gate file throws",
  ignore: modesIgnored,
  fn: async () => {
    await withDir(async (dir) => {
      const path = join(dir, "commits.db");
      seed(path);
      await Deno.chmod(dir, 0o555);
      assertThrows(() => CommitsDbGate.holdShared(path, false));
      assertThrows(() => openGatedDatabase(path));
    });
  },
});

Deno.test({
  name:
    "CommitsDbGate.holdShared: a gate file it cannot write is opened read-only and still locked",
  ignore: modesIgnored,
  fn: async () => {
    await withDir(async (dir) => {
      const path = join(dir, "commits.db");
      seed(path);
      const gatePath = commitsDbGatePath(path);
      Deno.writeTextFileSync(gatePath, "");
      await Deno.chmod(gatePath, 0o444);
      const gate = CommitsDbGate.holdShared(path, false);
      assert(gate !== undefined);
      const other = Deno.openSync(gatePath, { read: true });
      try {
        assertEquals(other.tryLockSync(true), false);
        gate.release();
        assertEquals(other.tryLockSync(true), true);
      } finally {
        other.close();
        gate.release();
      }
    });
  },
});

Deno.test("openGatedDatabase: a connection that fails to open releases the gate it took", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "commits.db");
    await Deno.mkdir(path);
    assertThrows(() => openGatedDatabase(path));
    assertEquals(freeForExclusive(path), true);
  });
});

Deno.test("openGatedDatabase: a connection that fails to open releases a gate the caller passed in", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "commits.db");
    await Deno.mkdir(path);
    const held = CommitsDbGate.holdShared(path, false);
    assert(held !== undefined);
    try {
      assertThrows(() => openGatedDatabase(path, { heldGate: held }));
      assertEquals(held.released, true);
      assertEquals(freeForExclusive(path), true);
    } finally {
      held.release();
    }
  });
});

Deno.test("openGatedDatabase: a reader of a missing file fails and leaves no gate file behind", async () => {
  await withDir((dir) => {
    const path = join(dir, "commits.db");
    assertThrows(() => openGatedDatabase(path, { readOnly: true }));
    assertEquals(exists(commitsDbGatePath(path)), false);
  });
});

Deno.test("CommitsDbGate.tryExclusive: refused while another thread shares the gate, it holds the shared lock again", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "commits.db");
    const code = `
      let shared;
      self.onmessage = (event) => {
        const [command, gatePath] = event.data;
        if (command === "share") {
          shared = Deno.openSync(gatePath, { read: true, write: true, create: true });
          shared.lockSync(false);
          self.postMessage("held");
        } else {
          shared?.close();
          shared = undefined;
          const probe = Deno.openSync(gatePath, { read: true });
          const won = probe.tryLockSync(true);
          probe.close();
          self.postMessage(won ? "exclusive" : "refused");
        }
      };
    `;
    const url = URL.createObjectURL(
      new Blob([code], { type: "application/javascript" }),
    );
    const worker = new Worker(url, { type: "module" });
    const ask = (message: [string, string]) =>
      new Promise<string>((resolve) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.postMessage(message);
      });
    const gatePath = commitsDbGatePath(path);
    const gate = CommitsDbGate.holdShared(path, false);
    assert(gate !== undefined);
    try {
      assertEquals(await ask(["share", gatePath]), "held");
      assertEquals(gate.tryExclusive(), false);
      assertEquals(await ask(["try-exclusive", gatePath]), "refused");
      gate.release();
      assertEquals(await ask(["try-exclusive", gatePath]), "exclusive");
    } finally {
      gate.release();
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  });
});

Deno.test("openGatedDatabase: closing a connection twice is safe and releases its gate", async () => {
  await withDir((dir) => {
    const path = join(dir, "commits.db");
    seed(path);
    const connection = openGatedDatabase(path);
    connection.close();
    connection.close();
    assertEquals(connection.gate?.released, true);
    assertEquals(freeForExclusive(path), true);
  });
});

Deno.test("CommitsDbGate.release: releasing twice is safe", async () => {
  await withDir((dir) => {
    const gate = CommitsDbGate.holdShared(join(dir, "commits.db"), false);
    assert(gate !== undefined);
    gate.release();
    gate.release();
    assertEquals(gate.released, true);
  });
});
