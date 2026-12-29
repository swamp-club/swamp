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

import { assert } from "@std/assert";
import { join } from "@std/path";

const ROOT = join(import.meta.dirname!, "..");

const PROXY_NAMES = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_USE_ENV_PROXY",
]);

/** with the caller's own proxy, since the fixture's cannot download anything */
async function cacheFixture(fixture: string): Promise<void> {
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["cache", "--node-modules-dir=manual", fixture],
    cwd: ROOT,
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(success, new TextDecoder().decode(stderr).slice(-4_000));
}

/**
 * the RESULT line of a fixture run in a process of its own, given a temp dir:
 * Deno reads the proxy variables itself, so withMockedEnv cannot set them
 */
export async function runUnderProxy<T>(
  fixture: string,
  proxyPort: number,
): Promise<T> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(Deno.env.toObject())) {
    const upper = name.toUpperCase();
    if (!PROXY_NAMES.has(upper) && !upper.startsWith("SWAMP_")) {
      env[name] = value;
    }
  }
  const proxy = `http://127.0.0.1:${proxyPort}`;
  for (const name of ["HTTP_PROXY", "ALL_PROXY"]) {
    env[name] = proxy;
    // Windows reads names in any case, so one entry is both
    if (Deno.build.os !== "windows") env[name.toLowerCase()] = proxy;
  }
  env.NODE_USE_ENV_PROXY = "1";
  env.SWAMP_NO_TELEMETRY = "1";
  // it would ask the proxy
  env.DENO_NO_UPDATE_CHECK = "1";

  await cacheFixture(fixture);
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-host-proxy-" }),
  );
  try {
    const { stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--no-check",
        "--node-modules-dir=manual",
        "--unstable-bundle",
        fixture,
        dir,
      ],
      cwd: ROOT,
      clearEnv: true,
      env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(90_000),
    }).output();
    const decoder = new TextDecoder();
    const line = decoder.decode(stdout).split("\n")
      .find((text) => text.startsWith("RESULT:"));
    assert(line !== undefined, decoder.decode(stderr).slice(-4_000));
    return JSON.parse(line.slice("RESULT:".length));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}
