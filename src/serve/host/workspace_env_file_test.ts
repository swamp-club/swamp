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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  cachedPrivacyCheck,
  MAX_WORKSPACE_ENV_BYTES,
  PRIVACY_CHECK_TTL_MS,
  readWorkspaceEnvFile,
  type WorkspaceEnvRead,
} from "./workspace_env_file.ts";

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

const PRIVATE = {
  checkPrivate: () => Promise.resolve({ ok: true } as const),
  os: "linux",
} as const;

async function writeEnvFile(folder: string, text: string): Promise<string> {
  await Deno.mkdir(join(folder, ".swamp"), { recursive: true });
  const path = join(folder, ".swamp", "serve.env");
  await Deno.writeTextFile(path, text);
  return path;
}

function refusal(read: WorkspaceEnvRead): string {
  if (read.kind !== "refused") {
    throw new Error(`expected a refusal, got ${read.kind}`);
  }
  return read.reason;
}

const noSymlinks = Deno.build.os === "windows";

Deno.test("readWorkspaceEnvFile: a workspace with no file, or no .swamp folder, has none", async () => {
  await withTempDir(async (folder) => {
    assertEquals(await readWorkspaceEnvFile(folder, PRIVATE), { kind: "none" });
    await Deno.mkdir(join(folder, ".swamp"));
    assertEquals(await readWorkspaceEnvFile(folder, PRIVATE), { kind: "none" });
  });
});

Deno.test("readWorkspaceEnvFile: reads a private regular file in the workspace's .swamp folder", async () => {
  await withTempDir(async (folder) => {
    await writeEnvFile(folder, "TZ=Asia/Tokyo\nAWS_PROFILE=team-a\n");
    const read = await readWorkspaceEnvFile(folder, PRIVATE);
    assert(read.kind === "found");
    assertEquals(read.env.entries(), {
      TZ: "Asia/Tokyo",
      AWS_PROFILE: "team-a",
    });
  });
});

Deno.test("readWorkspaceEnvFile: refuses a file the privacy check finds broadly readable", async () => {
  await withTempDir(async (folder) => {
    const path = await writeEnvFile(folder, "TOKEN=secret\n");
    const checked: string[] = [];
    const read = await readWorkspaceEnvFile(folder, {
      os: "linux",
      checkPrivate: (p) => {
        checked.push(p);
        return Promise.resolve({
          ok: false,
          reason: `'${p}' has insecure permissions (0o644). ` +
            `Expected permissions no wider than 0o600. ` +
            `Run 'chmod 600 ${p}' to fix.`,
        });
      },
    });
    assertEquals(checked, [path]);
    assertEquals(read, {
      kind: "refused",
      path,
      reason:
        "it has insecure permissions (0o644); let only its owner read it (chmod 600)",
    });
  });
});

Deno.test("readWorkspaceEnvFile: on Windows the refusal names the icacls fix, not chmod", async () => {
  await withTempDir(async (folder) => {
    const path = await writeEnvFile(folder, "TOKEN=secret\n");
    const read = await readWorkspaceEnvFile(folder, {
      os: "windows",
      user: "Docker",
      checkPrivate: (p) =>
        Promise.resolve({
          ok: false,
          reason:
            `'${p}' has insecure ACL: principal 'BUILTIN\\Users' has Read or higher access. Remove that ACE.`,
        }),
    });
    assertEquals(
      refusal(read),
      `it has insecure ACL: principal 'BUILTIN\\Users' has Read or higher access; let only its owner read it (icacls "${path}" /inheritance:r /grant:r "Docker:F")`,
    );
  });
});

Deno.test("readWorkspaceEnvFile: refuses a file that does not parse, naming the line and not the value", async () => {
  await withTempDir(async (folder) => {
    await writeEnvFile(folder, "OK=1\nTOKEN = hunter2\n");
    const reason = refusal(await readWorkspaceEnvFile(folder, PRIVATE));
    assertEquals(reason, "line 2 is not NAME=value");
  });
});

Deno.test("readWorkspaceEnvFile: refuses a directory where the file should be", async () => {
  await withTempDir(async (folder) => {
    await Deno.mkdir(join(folder, ".swamp", "serve.env"), { recursive: true });
    assertEquals(
      refusal(await readWorkspaceEnvFile(folder, PRIVATE)),
      "it is not a regular file",
    );
  });
});

Deno.test("readWorkspaceEnvFile: refuses a file over the size limit without reading it", async () => {
  await withTempDir(async (folder) => {
    await writeEnvFile(folder, `A=${"x".repeat(MAX_WORKSPACE_ENV_BYTES)}`);
    let checked = false;
    const read = await readWorkspaceEnvFile(folder, {
      os: "linux",
      checkPrivate: () => {
        checked = true;
        return Promise.resolve({ ok: true });
      },
    });
    assertStringIncludes(refusal(read), "larger than");
    assertEquals(checked, false);
  });
});

Deno.test({
  name: "readWorkspaceEnvFile: refuses a symbolic link in place of the file",
  ignore: noSymlinks,
  fn: async () => {
    await withTempDir(async (dir) => {
      const folder = join(dir, "team-a");
      await Deno.mkdir(join(folder, ".swamp"), { recursive: true });
      const elsewhere = join(dir, "elsewhere.env");
      await Deno.writeTextFile(elsewhere, "TOKEN=other-team\n");
      await Deno.symlink(elsewhere, join(folder, ".swamp", "serve.env"), {
        type: "file",
      });
      assertStringIncludes(
        refusal(await readWorkspaceEnvFile(folder, PRIVATE)),
        "symbolic link",
      );
    });
  },
});

Deno.test({
  name:
    "readWorkspaceEnvFile: refuses a file reached through a linked .swamp folder outside the workspace",
  ignore: noSymlinks,
  fn: async () => {
    await withTempDir(async (dir) => {
      const other = join(dir, "team-b");
      await writeEnvFile(other, "TOKEN=team-b-secret\n");
      const folder = join(dir, "team-a");
      await Deno.mkdir(folder);
      await Deno.symlink(join(other, ".swamp"), join(folder, ".swamp"), {
        type: "dir",
      });
      const reason = refusal(await readWorkspaceEnvFile(folder, PRIVATE));
      assertStringIncludes(reason, "outside the workspace's folder");
      assertEquals(reason.includes("team-b-secret"), false);
    });
  },
});

Deno.test({
  name:
    "readWorkspaceEnvFile: a workspace folder reached through a link reads its own file",
  ignore: noSymlinks,
  fn: async () => {
    await withTempDir(async (dir) => {
      const real = join(dir, "real");
      await writeEnvFile(real, "TZ=UTC\n");
      const linked = join(dir, "linked");
      await Deno.symlink(real, linked, { type: "dir" });
      const read = await readWorkspaceEnvFile(linked, PRIVATE);
      assert(read.kind === "found");
      assertEquals(read.env.entries(), { TZ: "UTC" });
    });
  },
});

async function withEnvFile(
  fn: (path: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (folder) => {
    await fn(await writeEnvFile(folder, "A=1\n"));
  });
}

Deno.test("cachedPrivacyCheck: a passed check is kept while the file and the minute hold", async () => {
  await withEnvFile(async (path) => {
    let calls = 0;
    let now = 1_000;
    const check = cachedPrivacyCheck(() => {
      calls++;
      return Promise.resolve({ ok: true });
    }, () => now);
    assertEquals(await check(path), { ok: true });
    now += PRIVACY_CHECK_TTL_MS - 1;
    assertEquals(await check(path), { ok: true });
    assertEquals(calls, 1);
    now += 1;
    assertEquals(await check(path), { ok: true });
    assertEquals(calls, 2);
  });
});

Deno.test("cachedPrivacyCheck: a changed file is checked again", async () => {
  await withEnvFile(async (path) => {
    let calls = 0;
    const check = cachedPrivacyCheck(() => {
      calls++;
      return Promise.resolve({ ok: true });
    }, () => 0);
    await check(path);
    await Deno.writeTextFile(path, "A=1\nB=2\n");
    await check(path);
    assertEquals(calls, 2);
  });
});

Deno.test("cachedPrivacyCheck: a refusal is never kept, so a fixed file passes at once", async () => {
  await withEnvFile(async (path) => {
    let open = true;
    let calls = 0;
    const check = cachedPrivacyCheck(() => {
      calls++;
      return Promise.resolve(
        open ? { ok: false, reason: "broad" } : { ok: true },
      );
    }, () => 0);
    assertEquals((await check(path)).ok, false);
    assertEquals((await check(path)).ok, false);
    open = false;
    assertEquals((await check(path)).ok, true);
    assertEquals(calls, 3);
  });
});

Deno.test("readWorkspaceEnvFile: a path with a period and a space in it keeps the whole reason", async () => {
  await withTempDir(async (dir) => {
    const folder = join(dir, "acme. inc");
    const path = await writeEnvFile(folder, "TOKEN=secret\n");
    const read = await readWorkspaceEnvFile(folder, {
      os: "linux",
      checkPrivate: (p) =>
        Promise.resolve({
          ok: false,
          reason: `'${p}' has insecure permissions (0o644). ` +
            `Run 'chmod 600 ${p}' to fix.`,
        }),
    });
    assertEquals(read, {
      kind: "refused",
      path,
      reason:
        "it has insecure permissions (0o644); let only its owner read it (chmod 600)",
    });
  });
});

Deno.test("readWorkspaceEnvFile: a file exactly at the limit is read, one byte over is refused", async () => {
  await withTempDir(async (folder) => {
    const line = "A=";
    await writeEnvFile(
      folder,
      line + "x".repeat(MAX_WORKSPACE_ENV_BYTES - line.length),
    );
    const read = await readWorkspaceEnvFile(folder, PRIVATE);
    assert(read.kind === "found");
    assertEquals(read.env.entries().A.length, MAX_WORKSPACE_ENV_BYTES - 2);
  });
});

Deno.test("cachedPrivacyCheck: a removed file is forgotten, so one written again is checked", async () => {
  await withEnvFile(async (path) => {
    let calls = 0;
    const check = cachedPrivacyCheck(() => {
      calls++;
      return Promise.resolve({ ok: true });
    }, () => 0);
    await check(path);
    const text = await Deno.readTextFile(path);
    const stat = await Deno.stat(path);
    await Deno.remove(path);
    let threw = false;
    await check(path).catch(() => {
      threw = true;
    });
    assert(threw);
    await Deno.writeTextFile(path, text);
    await Deno.utime(path, stat.atime ?? new Date(), stat.mtime ?? new Date());
    await check(path);
    assertEquals(calls, 2);
  });
});
