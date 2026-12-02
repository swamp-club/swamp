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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  ByteReader,
  JOIN_SNAPSHOT_FORMAT,
  JOIN_SNAPSHOT_PARTS,
  JoinManifestError,
  joinManifestMismatch,
  OWN_JOIN_SCHEMAS,
  parseJoinManifest,
  readJoinFiles,
  writeJoinFiles,
} from "./join_snapshot.ts";
import {
  JOIN_INSTALL_POLICY,
  ReadModelState,
  userTables,
} from "./read_model_state.ts";
import { READER_FEATURES } from "./serve_datastore_client.ts";
import type { JoinFileEntry } from "./sqlite_read_model.ts";

const SHA = "a".repeat(64);

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    format: JOIN_SNAPSHOT_FORMAT,
    artifact: "0123456789abcdef0123456789abcdef",
    namespace: "",
    features: [...READER_FEATURES],
    schemas: { ...OWN_JOIN_SCHEMAS },
    position: {
      feedCursor: 12,
      basePoint: 9,
      heads: [{ namespace: "", partition: "model--x--1", seq: 3 }],
      anchor: { namespace: "", partition: "model--x--1", seq: 3, txnId: "t" },
      logId: "log",
    },
    fingerprint: "abc123",
    parts: Object.fromEntries(
      JOIN_SNAPSHOT_PARTS.map((part) => [part, { sha256: SHA, size: 10 }]),
    ),
    ...overrides,
  };
}

async function roundTrip(
  entries: readonly JoinFileEntry[],
  maxFileBytes = 1024,
): Promise<JoinFileEntry[]> {
  const framed = new TransformStream<Uint8Array, Uint8Array>();
  const writer = framed.writable.getWriter();
  const written = (async () => {
    await writeJoinFiles(
      (async function* () {
        yield* entries;
      })(),
      writer,
    );
    await writer.close();
  })();
  const read: JoinFileEntry[] = [];
  try {
    for await (const entry of readJoinFiles(framed.readable, maxFileBytes)) {
      read.push(entry);
    }
  } finally {
    // a refused read cancels the stream under the writer
    await written.catch(() => {});
  }
  return read;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

Deno.test("readJoinFiles: reads back what writeJoinFiles wrote, namespaces and bytes alike", async () => {
  const entries: JoinFileEntry[] = [
    {
      namespace: "",
      key: "data/a/1/x/1/metadata.yaml",
      bytes: new Uint8Array([1, 2, 3]),
    },
    { namespace: "team-ns", key: "outputs/o.yaml", bytes: new Uint8Array(0) },
    {
      namespace: "ünï",
      key: "workflow-runs/r.yaml",
      bytes: new Uint8Array([255, 0]),
    },
  ];
  assertEquals(await roundTrip(entries), entries);
});

Deno.test("readJoinFiles: refuses a missing header, a cut entry and an entry over the bound", async () => {
  const read = async (stream: ReadableStream<Uint8Array>, max = 1024) => {
    for await (const _ of readJoinFiles(stream, max)) { /* drain */ }
  };
  await assertRejects(() => read(streamOf(new TextEncoder().encode("nope"))));
  const one: JoinFileEntry[] = [
    { namespace: "", key: "data/k", bytes: new Uint8Array(100) },
  ];
  await assertRejects(() => roundTrip(one, 10));
  const framed = new TransformStream<Uint8Array, Uint8Array>();
  const writer = framed.writable.getWriter();
  const chunks: Uint8Array[] = [];
  const collect = (async () => {
    for await (const chunk of framed.readable) chunks.push(chunk);
  })();
  await writeJoinFiles(
    (async function* () {
      yield* one;
    })(),
    writer,
  );
  await writer.close();
  await collect;
  const whole = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  await assertRejects(() =>
    read(streamOf(whole.subarray(0, whole.length - 5)))
  );
});

Deno.test("parseJoinManifest: takes a well-formed manifest and refuses what serve must not send", () => {
  assertEquals(parseJoinManifest(manifest()).position.feedCursor, 12);
  assertThrows(
    () => parseJoinManifest(manifest({ format: 2 })),
    JoinManifestError,
  );
  assertThrows(
    () => parseJoinManifest(manifest({ artifact: "../x" })),
    JoinManifestError,
  );
  const parts = manifest().parts as Record<string, unknown>;
  assertThrows(
    () =>
      parseJoinManifest(
        manifest({ parts: { ...parts, files: { sha256: "x", size: 1 } } }),
      ),
    JoinManifestError,
  );
  assertThrows(
    () =>
      parseJoinManifest(
        manifest({ position: { feedCursor: -1, basePoint: 0, heads: [] } }),
      ),
    JoinManifestError,
  );
});

Deno.test("joinManifestMismatch: refuses another namespace, other features or schemas, and no fingerprint", () => {
  const ok = parseJoinManifest(manifest());
  assertEquals(joinManifestMismatch(ok, ""), undefined);
  assertEquals(typeof joinManifestMismatch(ok, "other"), "string");
  assertEquals(
    typeof joinManifestMismatch(
      parseJoinManifest(manifest({ features: ["lease-ops"] })),
      "",
    ),
    "string",
  );
  assertEquals(
    typeof joinManifestMismatch(
      parseJoinManifest(
        manifest({
          schemas: {
            ...OWN_JOIN_SCHEMAS,
            readModel: OWN_JOIN_SCHEMAS.readModel + 1,
          },
        }),
      ),
      "",
    ),
    "string",
  );
  const { fingerprint: _, ...without } = manifest();
  assertEquals(
    typeof joinManifestMismatch(parseJoinManifest(without), ""),
    "string",
  );
});

Deno.test("JOIN_INSTALL_POLICY: names every table of the read model's state", async () => {
  // node:sqlite refuses a path through a symlink, as macOS temp dirs are
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-policy-" }),
  );
  try {
    const path = join(dir, "state.db");
    ReadModelState.open(path).close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const unruled = userTables(db).filter((table) =>
        JOIN_INSTALL_POLICY[table] === undefined
      );
      assertEquals(unruled, []);
    } finally {
      db.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

function chunked(bytes: Uint8Array, size: number, empties = false) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) {
        if (empties) controller.enqueue(new Uint8Array(0));
        controller.enqueue(bytes.subarray(at, at + size));
      }
      controller.close();
    },
  });
}

Deno.test("ByteReader: a 64 MiB entry in 4 KiB chunks is copied once, byte for byte", async () => {
  const size = 64 * 1024 * 1024;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 4093) bytes[i] = i % 251;
  let copied = 0;
  const reader = new ByteReader(chunked(bytes, 4096), (n) => copied += n);
  const out = await reader.need(size);
  assertEquals(copied, size);
  assertEquals(out.length, size);
  assertEquals(out[size - 1], bytes[size - 1]);
  assertEquals(out[4093 * 7], bytes[4093 * 7]);
  assertEquals(await reader.take(1), undefined);
});

Deno.test("ByteReader: empty chunks, a take of nothing, a clean end and an end mid-entry", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const reader = new ByteReader(chunked(bytes, 2, true));
  assertEquals(await reader.take(0), new Uint8Array(0));
  assertEquals(await reader.need(3), new Uint8Array([1, 2, 3]));
  assertEquals(await reader.need(2), new Uint8Array([4, 5]));
  assertEquals(await reader.take(4), undefined, "a clean end");
  const short = new ByteReader(chunked(bytes, 2));
  await assertRejects(() => short.need(6), Error, "ends mid-entry");
  const cancelled = new ByteReader(chunked(bytes, 1));
  await cancelled.need(1);
  await cancelled.cancel();
});
