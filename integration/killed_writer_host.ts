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

import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { assertEquals } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";

const HOST_NAME = os.hostname();

/**
 * keeps one host name for this test file and the child programs it kills. A
 * machine can be renamed while a test runs, and a dead process is judged only
 * by one that has the same host name
 */
function pinHostName(name: string): void {
  const pinnedHostName = () => name;
  os.hostname = pinnedHostName;
  Deno.hostname = pinnedHostName;
  syncBuiltinESMExports();
}

pinHostName(HOST_NAME);

/** the line of a child program that pins it too, before it opens the repo */
export function onThisHost(): string {
  return `{
  const { syncBuiltinESMExports } = await import("node:module");
  const { default: os } = await import("node:os");
  (${pinHostName})(${JSON.stringify(HOST_NAME)});
}`;
}

const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));

/** a module of this repo as a child program imports it */
export function src(path: string): string {
  return toFileUrl(join(REPO_ROOT, ...path.split("/"))).href;
}

async function readUntilReady(
  reader: ReadableStreamDefaultReader<string>,
): Promise<string> {
  let text = "";
  while (!/^READY [^\n]*\n/m.test(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += value;
  }
  return text;
}

/** kills the program once it has printed READY and a JSON value */
export async function runChildAndKill<T>(program: string): Promise<T> {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "-"],
    // deno.json at the repo root resolves the program's bare imports.
    cwd: REPO_ROOT,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    // Hang guard, not a timing assertion: a child that never reaches READY
    // is killed, so the test fails on its output instead of stalling CI.
    signal: AbortSignal.timeout(120_000),
  }).spawn();
  const stderr = new Response(child.stderr).text();
  const writer = child.stdin.getWriter();
  try {
    await writer.write(new TextEncoder().encode(program));
  } finally {
    await writer.close();
  }
  const stdout = child.stdout.pipeThrough(new TextDecoderStream())
    .getReader();
  const text = await readUntilReady(stdout);
  const line = text.split("\n").find((l) => l.startsWith("READY "));
  if (line === undefined) {
    await stdout.cancel();
    const status = await child.status;
    throw new Error(
      `child exited ${status.code} before READY:\n${text}\n${await stderr}`,
    );
  }
  child.kill("SIGKILL");
  await stdout.cancel();
  const status = await child.status;
  const stderrText = await stderr;
  assertEquals(
    status.signal,
    "SIGKILL",
    `the child was killed, not exited ${status.code}:\n${stderrText}`,
  );
  return JSON.parse(line.slice("READY ".length)) as T;
}
