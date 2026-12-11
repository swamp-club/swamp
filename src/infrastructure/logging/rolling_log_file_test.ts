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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { LOG_ROLL_BYTES, RollingLogFile } from "./rolling_log_file.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

const quiet = {
  droppedLine: (count: number) => `dropped ${count}`,
  onError: () => {},
};

async function linesOf(path: string): Promise<string[]> {
  return (await Deno.readTextFile(path)).split("\n").filter((l) => l !== "");
}

Deno.test("RollingLogFile: appends lines in order, creating the file on the first", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, quiet);
    log.append("one");
    log.append("two");
    await log.close();
    assertEquals(await linesOf(path), ["one", "two"]);
  });
});

Deno.test("RollingLogFile: nothing is created before the first line", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    await new RollingLogFile(path, quiet).close();
    assertEquals(await Array.fromAsync(Deno.readDir(dir)), []);
  });
});

Deno.test("RollingLogFile: rolls to .1 past the cap, keeping one previous file", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, { ...quiet, capBytes: 10 });
    log.append("aaaaaaaaaa");
    log.append("bbbbbbbbbb");
    log.append("cc");
    await log.close();
    assertEquals(await linesOf(`${path}.1`), ["bbbbbbbbbb"]);
    assertEquals(await linesOf(path), ["cc"]);
    const names = (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name)
      .sort();
    assertEquals(names, ["w.log", "w.log.1"]);
  });
});

Deno.test("RollingLogFile: a file already past the default cap is rolled when opened", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    await Deno.writeTextFile(path, "");
    await Deno.truncate(path, LOG_ROLL_BYTES + 1);
    const log = new RollingLogFile(path, quiet);
    log.append("fresh");
    await log.close();
    assertEquals((await Deno.stat(`${path}.1`)).size, LOG_ROLL_BYTES + 1);
    assertEquals(await linesOf(path), ["fresh"]);
  });
});

Deno.test("RollingLogFile: past the pending bound lines are dropped, and one line counts them once the queue drains", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, { ...quiet, maxPendingBytes: 8 });
    log.append("1234567"); // 8 bytes with its newline
    log.append("x");
    log.append("y");
    await log.close();
    assertEquals(await linesOf(path), ["1234567", "dropped 2"]);
  });
});

Deno.test("RollingLogFile: creates the file with the given mode", {
  ignore: Deno.build.os === "windows",
}, async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, { ...quiet, mode: 0o600 });
    log.append("secret");
    await log.close();
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
  });
});

Deno.test("RollingLogFile: appends after close are ignored", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, quiet);
    log.append("kept");
    await log.close();
    log.append("late");
    await log.close();
    assertEquals(await linesOf(path), ["kept"]);
  });
});

Deno.test("RollingLogFile: makes the folders that hold the file", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "a", "b", "w.log");
    const log = new RollingLogFile(path, quiet);
    log.append("deep");
    await log.close();
    assertEquals(await linesOf(path), ["deep"]);
  });
});

Deno.test("RollingLogFile: a failed open is reported once and later lines do not throw", async () => {
  await withTempDir(async (dir) => {
    const errors: unknown[] = [];
    // a file where its folder would be
    await Deno.writeTextFile(join(dir, "blocked"), "");
    const log = new RollingLogFile(join(dir, "blocked", "w.log"), {
      ...quiet,
      onError: (error) => errors.push(error),
    });
    log.append("a");
    log.append("b");
    await log.close();
    assertEquals(errors.length, 1);
  });
});

Deno.test("RollingLogFile: one line bigger than the pending bound is dropped and still counted", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, { ...quiet, maxPendingBytes: 8 });
    log.append("far too long for the bound");
    await log.close();
    assertEquals(await linesOf(path), ["dropped 1"]);
  });
});

Deno.test("RollingLogFile: after a failed open, lines are dropped until the retry delay passes, then it opens", async () => {
  await withTempDir(async (dir) => {
    let now = 0;
    let opens = 0;
    let blocked = true;
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, {
      ...quiet,
      openRetryMs: 1_000,
      now: () => now,
      beforeOpen: () => {
        opens++;
        return blocked
          ? Promise.reject(new Error("not yet"))
          : Promise.resolve();
      },
    });
    log.append("first");
    await log.flush();
    log.append("inside the delay");
    await log.flush();
    assertEquals(opens, 1);
    blocked = false;
    now = 1_000;
    log.append("after the delay");
    await log.close();
    assertEquals(opens, 2);
    assertEquals(await linesOf(path), ["after the delay", "dropped 2"]);
  });
});

Deno.test("RollingLogFile: waits for beforeOpen before it opens", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const gate = Promise.withResolvers<void>();
    const log = new RollingLogFile(path, {
      ...quiet,
      beforeOpen: () => gate.promise,
    });
    log.append("held");
    await Promise.resolve();
    assertEquals(await Deno.lstat(path).then(() => true, () => false), false);
    gate.resolve();
    await log.close();
    assertEquals(await linesOf(path), ["held"]);
  });
});

Deno.test("RollingLogFile: lines queued behind a failed open are counted, and the count survives a note that cannot be written yet", async () => {
  await withTempDir(async (dir) => {
    let now = 0;
    let blocked = true;
    const errors: unknown[] = [];
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, {
      ...quiet,
      openRetryMs: 1_000,
      now: () => now,
      onError: (error) => errors.push(error),
      beforeOpen: () =>
        blocked ? Promise.reject(new Error("not yet")) : Promise.resolve(),
    });
    log.append("a");
    log.append("b");
    log.append("c");
    await log.flush();
    assertEquals(errors.length, 1);
    blocked = false;
    now = 1_000;
    log.append("d");
    await log.close();
    assertEquals(await linesOf(path), ["d", "dropped 3"]);
  });
});

Deno.test("RollingLogFile: a batch that crosses the cap rolls after the line that crosses it, as line by line", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const log = new RollingLogFile(path, { ...quiet, capBytes: 10 });
    for (const line of ["1111", "2222", "3333", "4444", "5555"]) {
      log.append(line);
    }
    await log.close();
    assertEquals(await linesOf(`${path}.1`), ["1111", "2222", "3333"]);
    assertEquals(await linesOf(path), ["4444", "5555"]);
  });
});

Deno.test("RollingLogFile: lines appended while a write is under way follow it, in order", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "w.log");
    const gate = Promise.withResolvers<void>();
    const log = new RollingLogFile(path, {
      ...quiet,
      beforeOpen: () => gate.promise,
    });
    log.append("1");
    await Promise.resolve();
    for (const line of ["2", "3", "4"]) log.append(line);
    gate.resolve();
    log.append("5");
    await log.close();
    assertEquals(await linesOf(path), ["1", "2", "3", "4", "5"]);
  });
});
