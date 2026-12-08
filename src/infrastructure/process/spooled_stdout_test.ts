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

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  DECODE_TOO_LONG_MESSAGE,
  STDOUT_SPOOL_PREFIX,
  StdoutSpoolWriter,
  unlinksWhileOpen,
} from "./spooled_stdout.ts";
import {
  isLongTextSource,
  readLongText,
} from "../../domain/models/long_text_source.ts";
import { StreamingJson } from "../../domain/models/streaming_json.ts";

async function withSpoolDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-spooled-stdout-" });
  try {
    await fn(join(root, "spool"));
  } finally {
    await Deno.remove(root, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function entries(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) names.push(entry.name);
  return names;
}

const posixHost = { ignore: Deno.build.os === "windows" };

Deno.test("unlinksWhileOpen: only Windows keeps the file until it is closed", () => {
  assertEquals(unlinksWhileOpen("linux"), true);
  assertEquals(unlinksWhileOpen("darwin"), true);
  assertEquals(unlinksWhileOpen("windows"), false);
});

Deno.test({
  name:
    "StdoutSpoolWriter: on POSIX the spool is unlinked as soon as it is open, in an owner-only directory, so a crash leaves nothing",
  ...posixHost,
  fn: async () => {
    await withSpoolDir(async (dir) => {
      const writer = await StdoutSpoolWriter.create({ dir, os: "linux" });
      await writer.write(new TextEncoder().encode("held on disk\n"));
      assertEquals(await entries(dir), []);
      assertEquals((await Deno.stat(dir)).mode! & 0o777, 0o700);
      const spool = await writer.finish();
      assertEquals(readLongText(spool), "held on disk");
      await spool[Symbol.asyncDispose]();
    });
  },
});

Deno.test({
  name:
    "StdoutSpoolWriter: the Windows branch keeps an owner-only file until disposed, then removes it",
  ...posixHost,
  fn: async () => {
    await withSpoolDir(async (dir) => {
      const writer = await StdoutSpoolWriter.create({ dir, os: "windows" });
      await writer.write(new TextEncoder().encode("abc"));
      const [name] = await entries(dir);
      assert(name.startsWith(STDOUT_SPOOL_PREFIX));
      assertEquals((await Deno.stat(join(dir, name))).mode! & 0o777, 0o600);
      const spool = await writer.finish();
      assertEquals(await entries(dir), [name]);
      await spool[Symbol.asyncDispose]();
      await spool[Symbol.asyncDispose]();
      assertEquals(await entries(dir), []);
    });
  },
});

Deno.test("StdoutSpoolWriter: the Windows branch removes a spool a crash left behind, and keeps a fresh one", async () => {
  await withSpoolDir(async (dir) => {
    await Deno.mkdir(dir, { recursive: true });
    const stale = join(dir, `${STDOUT_SPOOL_PREFIX}stale`);
    const fresh = join(dir, `${STDOUT_SPOOL_PREFIX}fresh`);
    await Deno.writeTextFile(stale, "left by a crash");
    await Deno.writeTextFile(fresh, "another step's");
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await Deno.utime(stale, hourAgo, hourAgo);
    const writer = await StdoutSpoolWriter.create({ dir, os: "windows" });
    const names = await entries(dir);
    assert(!names.includes(`${STDOUT_SPOOL_PREFIX}stale`));
    assert(names.includes(`${STDOUT_SPOOL_PREFIX}fresh`));
    await writer.discard();
    await Deno.remove(fresh);
    assertEquals(await entries(dir), []);
  });
});

Deno.test("StdoutSpoolWriter: past the string limit finish throws what the whole decode throws and removes the file", async () => {
  await withSpoolDir(async (dir) => {
    const writer = await StdoutSpoolWriter.create({
      dir,
      os: "windows",
      maxUnits: 8,
    });
    await writer.write(new TextEncoder().encode("12345678"));
    await writer.write(new TextEncoder().encode("9"));
    await writer.write(new TextEncoder().encode("never written"));
    await assertRejects(
      () => writer.finish(),
      TypeError,
      DECODE_TOO_LONG_MESSAGE,
    );
    assertEquals(await entries(dir), []);
  });
});

Deno.test("SpooledStdout: a stringify outside swamp's walk throws a clear error, the walk never calls its toJSON, and a removed spool refuses to read", async () => {
  await withSpoolDir(async (dir) => {
    const writer = await StdoutSpoolWriter.create({ dir });
    await writer.write(new TextEncoder().encode('quote " and é\n'));
    const spool = await writer.finish();
    assert(isLongTextSource(spool));
    assertThrows(
      () => JSON.stringify({ stdout: spool }),
      Error,
      "read it into a string first",
    );
    const json = StreamingJson.resolve({ stdout: spool, after: 1 });
    const bytes = await new Response(ReadableStream.from(json.chunks()))
      .bytes();
    const expected = new TextEncoder().encode(
      JSON.stringify({ stdout: 'quote " and é', after: 1 }),
    );
    assertEquals(bytes, expected);
    assertEquals(json.byteLength(), expected.length);
    await spool[Symbol.asyncDispose]();
    assertThrows(() => [...spool.textSlices(4)], Error, "already removed");
  });
});

Deno.test("SpooledStdout: an LF before a cut-off sequence is dropped from the decoded text as today, while the file keeps every byte", async () => {
  await withSpoolDir(async (dir) => {
    const writer = await StdoutSpoolWriter.create({ dir, os: "windows" });
    const bytes = Uint8Array.of(0x61, 0x0a, 0xe2, 0x82);
    await writer.write(bytes);
    const today = new TextDecoder().decode(bytes, { stream: true });
    const [name] = await entries(dir);
    assertEquals(await Deno.readFile(join(dir, name)), bytes);
    const spool = await writer.finish();
    assertEquals(today, "a\n");
    assertEquals(readLongText(spool), "a");
    assertEquals(spool.units, 1);
    assertEquals(spool.byteLength, 4);
    await spool[Symbol.asyncDispose]();
  });
});

Deno.test("StdoutSpoolWriter: a BOM starting a later write is counted and read back, as one decode of the output keeps it", async () => {
  await withSpoolDir(async (dir) => {
    const writer = await StdoutSpoolWriter.create({ dir });
    const writes = [[0x61], [0xef, 0xbb, 0xbf, 0x62, 0x63]];
    for (const bytes of writes) await writer.write(Uint8Array.from(bytes));
    const spool = await writer.finish();
    try {
      const expected = new TextDecoder().decode(Uint8Array.from(writes.flat()));
      assertEquals(expected, "a\ufeffbc");
      assertEquals(spool.units, expected.length);
      assertEquals(readLongText(spool), expected);
      assertEquals([...spool.textSlices(2)].join(""), expected);
    } finally {
      await spool[Symbol.asyncDispose]();
    }
  });
});

Deno.test("SpooledStdout: a BOM on a read boundary of the spool file is kept", async () => {
  await withSpoolDir(async (dir) => {
    const writer = await StdoutSpoolWriter.create({ dir });
    const bytes = new Uint8Array(64 * 1024 + 4).fill(0x61);
    bytes.set([0xef, 0xbb, 0xbf], 64 * 1024);
    await writer.write(bytes);
    const spool = await writer.finish();
    try {
      const expected = new TextDecoder().decode(bytes);
      assertEquals(expected.charCodeAt(64 * 1024), 0xfeff);
      assertEquals(spool.units, expected.length);
      assertEquals([...spool.textSlices(1000)].join(""), expected);
    } finally {
      await spool[Symbol.asyncDispose]();
    }
  });
});
