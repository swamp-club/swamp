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
import {
  HELPER_PARENT_TEMP_ENV,
  helperProcessEnv,
  helperProcessEnvKeepingParentTemp,
  helperTempDir,
  parentTempEnv,
} from "./helper_process_env.ts";

async function withTempDir(
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-hpe-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Windows: EBUSY when V8 hasn't released the handle; the OS reclaims the temp dir
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const isWindows = Deno.build.os === "windows";

Deno.test("helperTempDir: Linux uses a per-user child of TMPDIR", () => {
  assertEquals(
    helperTempDir({ TMPDIR: "/var/tmp" }, "linux", 1000),
    "/var/tmp/swamp-helper-1000",
  );
});

Deno.test("helperTempDir: an unset or empty TMPDIR means /tmp", () => {
  assertEquals(helperTempDir({}, "linux", 1000), "/tmp/swamp-helper-1000");
  assertEquals(
    helperTempDir({ TMPDIR: "" }, "linux", 1000),
    "/tmp/swamp-helper-1000",
  );
});

Deno.test("helperTempDir: TMP and TEMP do not count on Unix", () => {
  assertEquals(
    helperTempDir({ TMP: "/elsewhere", TEMP: "/other" }, "darwin", 501),
    "/tmp/swamp-helper-501",
  );
});

Deno.test("helperTempDir: a macOS TMPDIR with a trailing slash", () => {
  assertEquals(
    helperTempDir({ TMPDIR: "/var/folders/ab/xyz/T/" }, "darwin", 501),
    "/var/folders/ab/xyz/T/swamp-helper-501",
  );
});

Deno.test("helperTempDir: without a uid the dir has no suffix", () => {
  assertEquals(
    helperTempDir({ TMPDIR: "/tmp" }, "linux", null),
    "/tmp/swamp-helper",
  );
});

Deno.test("helperTempDir: Windows reads TMP, then TEMP", () => {
  assertEquals(
    helperTempDir(
      { TMP: "C:\\Users\\a\\AppData\\Local\\Temp", TEMP: "D:\\t" },
      "windows",
      null,
    ),
    "C:\\Users\\a\\AppData\\Local\\Temp\\swamp-helper",
  );
  assertEquals(
    helperTempDir({ TEMP: "D:\\t" }, "windows", null),
    "D:\\t\\swamp-helper",
  );
});

Deno.test("helperTempDir: Windows with neither TMP nor TEMP is undefined", () => {
  assertEquals(
    helperTempDir(
      { TMPDIR: "/tmp", USERPROFILE: "C:\\Users\\a" },
      "windows",
      null,
    ),
    undefined,
  );
});

Deno.test("helperTempDir: a parent that is already the helper dir is not nested", () => {
  assertEquals(
    helperTempDir({ TMPDIR: "/tmp/swamp-helper-1000" }, "linux", 1000),
    "/tmp/swamp-helper-1000",
  );
  assertEquals(
    helperTempDir({ TMP: "C:\\t\\swamp-helper" }, "windows", null),
    "C:\\t\\swamp-helper",
  );
});

Deno.test("helperTempDir: a relative temp dir is undefined", () => {
  assertEquals(helperTempDir({ TMPDIR: "tmp" }, "linux", 1000), undefined);
  assertEquals(helperTempDir({ TMP: "tmp" }, "windows", null), undefined);
});

Deno.test("helperTempDir: on Windows the helper dir name matches in any case", () => {
  assertEquals(
    helperTempDir({ TMP: "C:\\t\\Swamp-Helper" }, "windows", null),
    "C:\\t\\Swamp-Helper",
  );
});

Deno.test("helperTempDir: a parent only named like a helper dir is still nested", () => {
  assertEquals(
    helperTempDir({ TMPDIR: "/tmp/swamp-helper-tests" }, "linux", 1000),
    "/tmp/swamp-helper-tests/swamp-helper-1000",
  );
});

function parentEnvFor(dir: string): Record<string, string> {
  return { TMPDIR: dir, TMP: dir, TEMP: dir };
}

Deno.test("helperProcessEnv: creates a private dir and points all three variables at it", async () => {
  await withTempDir((dir) => {
    const env = helperProcessEnv(
      { SWAMP_SENTINEL: "kept", TMPDIR: "overridden" },
      { parentEnv: parentEnvFor(dir) },
    );
    const expected = helperTempDir(
      parentEnvFor(dir),
      Deno.build.os,
      Deno.uid(),
    )!;
    assertEquals(env, {
      SWAMP_SENTINEL: "kept",
      TMPDIR: expected,
      TMP: expected,
      TEMP: expected,
    });
    const info = Deno.statSync(expected);
    assert(info.isDirectory);
    if (!isWindows) assertEquals(info.mode! & 0o777, 0o700);
  });
});

Deno.test("helperProcessEnv: an existing private dir is reused", async () => {
  await withTempDir((dir) => {
    const first = helperProcessEnv({}, { parentEnv: parentEnvFor(dir) });
    const second = helperProcessEnv({}, { parentEnv: parentEnvFor(dir) });
    assertEquals(second, first);
    assert(first.TMPDIR !== undefined);
  });
});

Deno.test("helperProcessEnv: env is unchanged when the helper dir is a file", async () => {
  await withTempDir((dir) => {
    const target = helperTempDir(parentEnvFor(dir), Deno.build.os, Deno.uid())!;
    Deno.writeTextFileSync(target, "");
    assertEquals(
      helperProcessEnv({ A: "1" }, { parentEnv: parentEnvFor(dir) }),
      { A: "1" },
    );
  });
});

Deno.test({
  name: "helperProcessEnv: env is unchanged when the helper dir is a symlink",
  ignore: isWindows,
  fn: async () => {
    await withTempDir((dir) => {
      const real = join(dir, "real");
      Deno.mkdirSync(real, { mode: 0o700 });
      const target = helperTempDir(parentEnvFor(dir), "linux", Deno.uid())!;
      Deno.symlinkSync(real, target, { type: "dir" });
      assertEquals(
        helperProcessEnv({ A: "1" }, { parentEnv: parentEnvFor(dir) }),
        { A: "1" },
      );
    });
  },
});

Deno.test({
  name:
    "helperProcessEnv: env is unchanged when the helper dir is open to group or others",
  ignore: isWindows,
  fn: async () => {
    await withTempDir((dir) => {
      const target = helperTempDir(parentEnvFor(dir), "linux", Deno.uid())!;
      Deno.mkdirSync(target);
      Deno.chmodSync(target, 0o755);
      assertEquals(
        helperProcessEnv({ A: "1" }, { parentEnv: parentEnvFor(dir) }),
        { A: "1" },
      );
    });
  },
});

Deno.test({
  name:
    "helperProcessEnv: env is unchanged when the helper dir belongs to another user",
  ignore: isWindows,
  fn: async () => {
    await withTempDir((dir) => {
      const otherUid = Deno.uid()! + 1;
      const target = helperTempDir(parentEnvFor(dir), "linux", otherUid)!;
      Deno.mkdirSync(target, { mode: 0o700 });
      assertEquals(
        helperProcessEnv({ A: "1" }, {
          parentEnv: parentEnvFor(dir),
          uid: otherUid,
        }),
        { A: "1" },
      );
    });
  },
});

Deno.test("helperProcessEnv: env is unchanged, and nothing is made, when the parent temp dir does not exist", async () => {
  await withTempDir((dir) => {
    const missing = join(dir, "missing");
    assertEquals(
      helperProcessEnv({ A: "1" }, { parentEnv: parentEnvFor(missing) }),
      { A: "1" },
    );
    assertEquals([...Deno.readDirSync(dir)], []);
  });
});

Deno.test("helperProcessEnv: env is unchanged when no temp dir resolves", () => {
  assertEquals(
    helperProcessEnv({ A: "1" }, { parentEnv: {}, os: "windows", uid: null }),
    { A: "1" },
  );
});

// the temp dir's helper dir is made unusable by putting a file where it goes
function blockTempDirHelper(dir: string): void {
  Deno.writeTextFileSync(
    helperTempDir(parentEnvFor(dir), Deno.build.os, Deno.uid())!,
    "",
  );
}

Deno.test("helperProcessEnv: an unusable temp-dir helper dir falls back to one under SWAMP_HOME", async () => {
  await withTempDir((dir) => {
    const temp = join(dir, "tmp");
    const home = join(dir, "home");
    Deno.mkdirSync(temp);
    Deno.mkdirSync(home);
    blockTempDirHelper(temp);
    const env = helperProcessEnv({ A: "1" }, {
      parentEnv: { ...parentEnvFor(temp), SWAMP_HOME: home },
    });
    const expected = helperTempDir(
      parentEnvFor(home),
      Deno.build.os,
      Deno.uid(),
    )!;
    assertEquals(env, {
      A: "1",
      TMPDIR: expected,
      TMP: expected,
      TEMP: expected,
    });
    assert(Deno.statSync(expected).isDirectory);
    if (!isWindows) assertEquals(Deno.statSync(expected).mode! & 0o777, 0o700);
  });
});

Deno.test({
  name:
    "helperProcessEnv: a relative temp dir falls back to one under HOME/.swamp",
  ignore: isWindows,
  fn: async () => {
    await withTempDir((dir) => {
      const dataDir = join(dir, ".swamp");
      Deno.mkdirSync(dataDir);
      const env = helperProcessEnv({}, {
        parentEnv: { TMPDIR: "relative/tmp", HOME: dir },
      });
      const expected = helperTempDir(
        parentEnvFor(dataDir),
        "linux",
        Deno.uid(),
      )!;
      assertEquals(env.TMPDIR, expected);
    });
  },
});

Deno.test("helperProcessEnv: env is unchanged when the data-dir helper dir is unusable too", async () => {
  await withTempDir((dir) => {
    const temp = join(dir, "tmp");
    const home = join(dir, "home");
    Deno.mkdirSync(temp);
    Deno.mkdirSync(home);
    blockTempDirHelper(temp);
    blockTempDirHelper(home);
    assertEquals(
      helperProcessEnv({ A: "1" }, {
        parentEnv: { ...parentEnvFor(temp), SWAMP_HOME: home },
      }),
      { A: "1" },
    );
  });
});

Deno.test("helperProcessEnvKeepingParentTemp: parentTempEnv gives the started swamp exactly the env's own temp variables", async () => {
  await withTempDir((dir) => {
    const envs: Record<string, string>[] = [
      { A: "1", TMPDIR: dir, TMP: dir, TEMP: dir },
      { A: "1", TMPDIR: dir },
    ];
    for (const env of envs) {
      const helper = helperProcessEnvKeepingParentTemp(env, {
        parentEnv: parentEnvFor(dir),
      });
      const expected = helperTempDir(
        parentEnvFor(dir),
        Deno.build.os,
        Deno.uid(),
      )!;
      assertEquals(helper.TMPDIR, expected);
      assert(helper[HELPER_PARENT_TEMP_ENV] !== undefined);
      assertEquals(parentTempEnv(helper), env);
    }
  });
});

Deno.test("helperProcessEnvKeepingParentTemp: saves nothing when the helper shares the env's temp dir", () => {
  const env = { A: "1", TMPDIR: "/somewhere" };
  const helper = helperProcessEnvKeepingParentTemp(env, {
    parentEnv: {},
    os: "windows",
    uid: null,
  });
  assertEquals(helper, env);
  assertEquals(parentTempEnv(helper), env);
});

Deno.test("parentTempEnv: an unreadable saved value leaves the helper's temp variables and drops the marker", () => {
  for (const saved of ["not json", "null", "[]"]) {
    assertEquals(
      parentTempEnv({
        A: "1",
        TMPDIR: "/helper",
        [HELPER_PARENT_TEMP_ENV]: saved,
      }),
      { A: "1", TMPDIR: "/helper" },
    );
  }
});
