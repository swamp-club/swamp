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
  HOST_LOG_MODE,
  isHostLogRelayInvocation,
  type RelayedHost,
  relayHostLog,
} from "./host_log_relay.ts";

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

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return ReadableStream.from(chunks.map((chunk) => encoder.encode(chunk)));
}

function fakeHost(
  stdout: string[],
  stderr: string[],
  code: number,
): RelayedHost {
  return {
    stdout: streamOf(...stdout),
    stderr: streamOf(...stderr),
    status: Promise.resolve({ code }),
  };
}

Deno.test("isHostLogRelayInvocation: only the marker as the first argument", () => {
  assert(isHostLogRelayInvocation(["__swamp_host_log_relay"]));
  assertEquals(
    isHostLogRelayInvocation(["serve", "__swamp_host_log_relay"]),
    false,
  );
  assertEquals(isHostLogRelayInvocation([]), false);
});

Deno.test("relayHostLog: writes the host's stdout and stderr to the log, creating its folder, and returns the host's code", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "host", "logs", "host.log");
    const code = await relayHostLog({
      logPath,
      spawn: () => fakeHost(["listening\n"], ["port taken\n"], 3),
    });
    assertEquals(code, 3);
    const text = await Deno.readTextFile(logPath);
    assertStringIncludes(text, "listening\n");
    assertStringIncludes(text, "port taken\n");
  });
});

Deno.test("relayHostLog: appends to an existing log, as a second host started at once does", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "host.log");
    await Deno.writeTextFile(logPath, "winner\n");
    await relayHostLog({
      logPath,
      spawn: () => fakeHost([], ["another host holds the lock\n"], 1),
    });
    assertEquals(
      await Deno.readTextFile(logPath),
      "winner\nanother host holds the lock\n",
    );
  });
});

Deno.test("relayHostLog: rolls the log past its cap, keeping one previous file", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "host.log");
    await relayHostLog({
      logPath,
      capBytes: 8,
      spawn: () => fakeHost(["0123456789\n", "next\n"], [], 0),
    });
    assertEquals(await Deno.readTextFile(`${logPath}.1`), "0123456789\n");
    assertEquals(await Deno.readTextFile(logPath), "next\n");
  });
});

Deno.test({
  name: "relayHostLog: creates the log readable only by its user",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "host.log");
      await relayHostLog({ logPath, spawn: () => fakeHost(["x\n"], [], 0) });
      assertEquals((await Deno.stat(logPath)).mode! & 0o777, HOST_LOG_MODE);
    });
  },
});

Deno.test("relayHostLog: a host that cannot be started is noted in the log and fails", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "host.log");
    const code = await relayHostLog({
      logPath,
      spawn: () => {
        throw new Error("no such file");
      },
    });
    assertEquals(code, 1);
    assertStringIncludes(
      await Deno.readTextFile(logPath),
      "Could not start swamp serve host: no such file",
    );
  });
});
