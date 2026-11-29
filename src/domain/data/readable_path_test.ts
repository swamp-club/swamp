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

import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { createHash } from "node:crypto";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { Data } from "./data.ts";
import { ModelType } from "../models/model_type.ts";
import { outputLogStream } from "../models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  ContentRefError,
  contentRefTags,
  digestStream,
  formatStoredLog,
} from "./log_content_ref.ts";
import type { ResolvedCopyKey, ResolvedCopyStore } from "./repositories.ts";
import {
  ensureReferencedResultLocal,
  materialiseReadablePath,
  type ReadablePathReader,
} from "./readable_path.ts";

const SHELL_TYPE = ModelType.create("command/shell");
const encoder = new TextEncoder();
const STORED_PATH = "/stored/raw";

function shellData(
  name: string,
  contentType: string,
  tags: Record<string, string> = {},
): Data {
  return Data.create({
    name,
    contentType,
    lifetime: "infinite",
    garbageCollection: 10,
    tags: {
      type: name === "log" ? "file" : "resource",
      specName: name,
      ...tags,
    },
    ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
  });
}

/** keeps copies in memory and counts what reaches it */
class MemoryCopyStore implements ResolvedCopyStore {
  readonly copies = new Map<string, Uint8Array>();
  readonly keys: ResolvedCopyKey[] = [];
  puts = 0;

  lookup(key: ResolvedCopyKey): Promise<string | null> {
    this.keys.push(key);
    const path = this.pathOf(key);
    return Promise.resolve(this.copies.has(path) ? path : null);
  }

  async put(
    key: ResolvedCopyKey,
    content: ReadableStream<Uint8Array>,
  ): Promise<string> {
    this.puts++;
    const path = this.pathOf(key);
    this.copies.set(path, await new Response(content).bytes());
    return path;
  }

  private pathOf(key: ResolvedCopyKey): string {
    return `/copies/${key.storedChecksum}-${key.resultSha256}`;
  }
}

interface WrittenRun {
  readonly repo: InMemoryUnifiedDataRepository;
  readonly modelId: string;
  readonly ref: ContentRef;
  readonly logVersion: number;
  readonly storedLog: Uint8Array;
  readonly expected: Uint8Array;
}

async function writeReferencedRun(
  stdout: string,
  stderr: string,
): Promise<WrittenRun> {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const modelId = crypto.randomUUID();
  const { version } = await repo.save(
    SHELL_TYPE,
    modelId,
    shellData("result", "application/json"),
    encoder.encode(JSON.stringify({ exitCode: 0, stdout, stderr })),
  );
  const result = await repo.findByName(SHELL_TYPE, modelId, "result", version);
  const logical = await digestStream(outputLogStream(stdout, stderr));
  const ref: ContentRef = {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: SHELL_TYPE.normalized,
    modelId,
    dataId: result!.id,
    name: "result",
    version,
    sha256: result!.checksum!,
    logicalSize: logical.size,
    logicalSha256: logical.sha256,
  };
  const storedLog = formatStoredLog(ref, stderr, "my-shell");
  const log = await repo.save(
    SHELL_TYPE,
    modelId,
    shellData("log", "text/plain", contentRefTags(ref)),
    storedLog,
  );
  return {
    repo,
    modelId,
    ref,
    logVersion: log.version,
    storedLog,
    expected: await new Response(outputLogStream(stdout, stderr)).bytes(),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

Deno.test("materialiseReadablePath: content without a reference keeps its stored path", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const modelId = crypto.randomUUID();
  const { version } = await repo.save(
    SHELL_TYPE,
    modelId,
    shellData("log", "text/plain"),
    encoder.encode("[stdout]\nsmall"),
  );
  const store = new MemoryCopyStore();
  assertEquals(
    await materialiseReadablePath(
      repo,
      store,
      SHELL_TYPE,
      modelId,
      "log",
      version,
      STORED_PATH,
    ),
    STORED_PATH,
  );
  assertEquals(store.puts, 0);
});

Deno.test("materialiseReadablePath: a referenced log's path holds the log as it was written before references", async () => {
  const run = await writeReferencedRun("x".repeat(70_000), "a warning");
  const store = new MemoryCopyStore();
  const path = await materialiseReadablePath(
    run.repo,
    store,
    SHELL_TYPE,
    run.modelId,
    "log",
    run.logVersion,
    STORED_PATH,
  );
  assertNotEquals(path, STORED_PATH);
  assertEquals(store.copies.get(path), run.expected);
  assertEquals(
    await run.repo.getStoredContent(
      SHELL_TYPE,
      run.modelId,
      "log",
      run.logVersion,
    ),
    run.storedLog,
  );
});

Deno.test("materialiseReadablePath: a second read reuses the copy, keyed by the stored checksum and the result's sha256", async () => {
  const run = await writeReferencedRun("out", "");
  const store = new MemoryCopyStore();
  const read = () =>
    materialiseReadablePath(
      run.repo,
      store,
      SHELL_TYPE,
      run.modelId,
      "log",
      run.logVersion,
      STORED_PATH,
    );
  const first = await read();
  assertEquals(await read(), first);
  assertEquals(store.puts, 1);
  assertEquals(store.keys[0], {
    storedChecksum: sha256(run.storedLog),
    resultSha256: run.ref.sha256,
  });
});

Deno.test("materialiseReadablePath: with no catalog checksum the key uses the stored bytes' digest", async () => {
  const run = await writeReferencedRun("out", "err");
  const reader: ReadablePathReader = {
    findByName: async (...args) => {
      const data = await run.repo.findByName(...args);
      if (data === null || data.name !== "log") return data;
      return Data.fromData({ ...data.toData(), checksum: undefined });
    },
    listVersions: (...args) => run.repo.listVersions(...args),
    streamStored: (...args) => run.repo.streamStored(...args),
    getStoredContent: (...args) => run.repo.getStoredContent(...args),
    ensureContentLocal: (t, m, n, v) => run.repo.ensureContentLocal(t, m, n, v),
  };
  const store = new MemoryCopyStore();
  const path = await materialiseReadablePath(
    reader,
    store,
    SHELL_TYPE,
    run.modelId,
    "log",
    run.logVersion,
    STORED_PATH,
  );
  assertEquals(store.keys[0].storedChecksum, sha256(run.storedLog));
  assertEquals(store.copies.get(path), run.expected);
});

Deno.test("materialiseReadablePath: a log whose result is gone is refused, with nothing written to the store", async () => {
  const run = await writeReferencedRun("out", "");
  await run.repo.delete(SHELL_TYPE, run.modelId, "result", run.ref.version);
  const store = new MemoryCopyStore();
  const error = await assertRejects(
    () =>
      materialiseReadablePath(
        run.repo,
        store,
        SHELL_TYPE,
        run.modelId,
        "log",
        run.logVersion,
        STORED_PATH,
      ),
    ContentRefError,
  );
  assertEquals(error.reason, "missing");
  assertEquals(store.puts, 0);
});

Deno.test("ensureReferencedResultLocal: ensures the result version the log references, and nothing for a log without one", async () => {
  const run = await writeReferencedRun("out", "");
  const ensured: Array<[string, number | undefined]> = [];
  const reader: ReadablePathReader = {
    findByName: (...args) => run.repo.findByName(...args),
    listVersions: (...args) => run.repo.listVersions(...args),
    streamStored: (...args) => run.repo.streamStored(...args),
    getStoredContent: (...args) => run.repo.getStoredContent(...args),
    ensureContentLocal: (_type, _modelId, name, version) => {
      ensured.push([name, version]);
      return Promise.resolve("current");
    },
  };
  const log = await run.repo.findByName(
    SHELL_TYPE,
    run.modelId,
    "log",
    run.logVersion,
  );
  await ensureReferencedResultLocal(reader, SHELL_TYPE, run.modelId, log!);
  assertEquals(ensured, [["result", run.ref.version]]);

  ensured.length = 0;
  await ensureReferencedResultLocal(reader, SHELL_TYPE, run.modelId, {
    name: "log",
    version: run.logVersion,
    tags: {},
  });
  assertEquals(ensured, []);
});

Deno.test("ensureReferencedResultLocal: an orphaned log is left for its reader to report", async () => {
  const run = await writeReferencedRun("out", "");
  await run.repo.delete(SHELL_TYPE, run.modelId, "result", run.ref.version);
  const log = await run.repo.findByName(
    SHELL_TYPE,
    run.modelId,
    "log",
    run.logVersion,
  );
  await ensureReferencedResultLocal(run.repo, SHELL_TYPE, run.modelId, log!);
});
