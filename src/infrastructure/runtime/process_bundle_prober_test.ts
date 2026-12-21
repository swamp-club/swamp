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
import { probeHostCommandFor } from "./process_bundle_prober.ts";
import { helperTempDir } from "./helper_process_env.ts";
import { withMockedEnv } from "../persistence/path_test_helpers.ts";
import {
  BUNDLE_PROBE_HOST_MARKER,
  isBundleProbeHostInvocation,
} from "./bundle_probe_host.ts";

async function withTempDir(fn: (dir: string) => void): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-probe-command-" });
  try {
    fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Windows: EBUSY when V8 hasn't released the handle; the OS reclaims the temp dir
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

// the helper temp dir lands in the test's own dir, never the real temp dir
function commandIn(dir: string, execPath: string) {
  const parent = { TMPDIR: dir, TMP: dir, TEMP: dir };
  const helperDir = helperTempDir(parent, Deno.build.os, Deno.uid())!;
  const command = withMockedEnv(parent, () => probeHostCommandFor(execPath));
  return {
    command,
    helperEnv: { TMPDIR: helperDir, TMP: helperDir, TEMP: helperDir },
  };
}

Deno.test("probeHostCommandFor: the swamp binary starts itself with the host marker", async () => {
  await withTempDir((dir) => {
    for (const execPath of ["/usr/local/bin/swamp", "C:\\tools\\swamp.exe"]) {
      const { command, helperEnv } = commandIn(dir, execPath);
      assertEquals(command, {
        command: execPath,
        args: [BUNDLE_PROBE_HOST_MARKER],
        env: helperEnv,
      });
    }
  });
});

Deno.test("probeHostCommandFor: from source, deno runs the host entry", async () => {
  await withTempDir((dir) => {
    for (
      const execPath of [
        "/home/u/.deno/bin/deno",
        "C:\\Users\\u\\.deno\\bin\\deno.exe",
        "/opt/DENO",
      ]
    ) {
      const { command, helperEnv } = commandIn(dir, execPath);
      assertEquals(command.command, execPath);
      assertEquals(command.args.slice(0, 2), ["run", "-A"]);
      assertEquals(
        command.args[command.args.length - 1].endsWith("bundle_probe_host.ts"),
        true,
      );
      assertEquals(command.env, helperEnv);
    }
  });
});

Deno.test("probeHostCommandFor: a binary whose name only contains deno is not deno", async () => {
  await withTempDir((dir) => {
    assertEquals(commandIn(dir, "/usr/local/bin/denoise").command.args, [
      BUNDLE_PROBE_HOST_MARKER,
    ]);
  });
});

Deno.test("isBundleProbeHostInvocation: only the marker as the first argument starts a host", () => {
  assertEquals(isBundleProbeHostInvocation([BUNDLE_PROBE_HOST_MARKER]), true);
  assertEquals(isBundleProbeHostInvocation(["version"]), false);
  assertEquals(
    isBundleProbeHostInvocation(["model", BUNDLE_PROBE_HOST_MARKER]),
    false,
  );
  assertEquals(isBundleProbeHostInvocation([]), false);
});
