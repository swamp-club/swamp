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
  MAX_WORKSPACE_ENV_BYTES,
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
          reason: `'${p}' has insecure permissions (0o644).`,
        });
      },
    });
    assertEquals(checked, [path]);
    assertEquals(read, {
      kind: "refused",
      path,
      reason: `'${path}' has insecure permissions (0o644)`,
    });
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
