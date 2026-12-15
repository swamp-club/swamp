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
import {
  readHostLaunchEnv,
  removeHostLaunchEnv,
  writeHostLaunchEnv,
} from "./host_launch_env_file.ts";
import { hostLaunchEnvFile } from "./host_layout.ts";

const passes = { checkPrivate: () => Promise.resolve({ ok: true } as const) };

async function withStateDir(fn: (stateDir: string) => Promise<void>) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-launch-env-" }),
  );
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

Deno.test("readHostLaunchEnv: reads back what the host wrote, and none once it is removed", async () => {
  await withStateDir(async (stateDir) => {
    const env: Record<string, string> = {
      PATH: "/usr/bin",
      SWAMP_SIGNIN_TOKEN: "proof",
    };
    await writeHostLaunchEnv(stateDir, env);
    const read = await readHostLaunchEnv(stateDir, passes);
    assertEquals(read.kind, "found");
    if (read.kind === "found") assertEquals({ ...read.env }, env);
    await removeHostLaunchEnv(stateDir);
    assertEquals((await readHostLaunchEnv(stateDir, passes)).kind, "none");
  });
});

Deno.test("readHostLaunchEnv: refuses a file others can read, one that is not a JSON object of strings, and a link", async () => {
  await withStateDir(async (stateDir) => {
    await writeHostLaunchEnv(stateDir, { PATH: "/usr/bin" });
    const broad = await readHostLaunchEnv(stateDir, {
      checkPrivate: () =>
        Promise.resolve({
          ok: false,
          reason: "others can read it",
          fixCommand: "chmod 600",
        }),
    });
    assertEquals(broad.kind, "refused");
    await Deno.writeTextFile(hostLaunchEnvFile(stateDir), '{"PATH": 1}');
    assertEquals((await readHostLaunchEnv(stateDir, passes)).kind, "refused");
    if (Deno.build.os !== "windows") {
      const target = join(stateDir, "elsewhere.json");
      await Deno.writeTextFile(target, "{}");
      await Deno.remove(hostLaunchEnvFile(stateDir));
      await Deno.symlink(target, hostLaunchEnvFile(stateDir), {
        type: "file",
      });
      assertEquals(
        (await readHostLaunchEnv(stateDir, passes)).kind,
        "refused",
      );
    }
  });
});
