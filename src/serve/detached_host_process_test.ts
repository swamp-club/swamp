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
import { relayEnv } from "./detached_host_process.ts";
import {
  helperTempDir,
  parentTempEnv,
} from "../infrastructure/runtime/helper_process_env.ts";

Deno.test("relayEnv: the relay runs in a helper temp dir, and the host it starts gets its own env back", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-relay-env-" });
  try {
    const hostEnv = { SWAMP_HOME: "/h", TMPDIR: dir, TMP: dir, TEMP: dir };
    const relay = relayEnv(hostEnv);
    const helperDir = helperTempDir(hostEnv, Deno.build.os, Deno.uid())!;
    assertEquals(
      [relay.TMPDIR, relay.TMP, relay.TEMP],
      [helperDir, helperDir, helperDir],
    );
    assertEquals(parentTempEnv(relay), hostEnv);
  } finally {
    if (Deno.build.os === "windows") {
      // Windows: EBUSY when V8 hasn't released the handle; the OS reclaims the temp dir
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
