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

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import fc from "fast-check";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { CONTENT_REF_TAG, Data } from "./data.ts";
import { ModelType } from "../models/model_type.ts";
import { SENSITIVE_FIELDS_TAG } from "../models/data_writer.ts";
import { outputLogStream } from "../models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  ContentRefError,
  contentRefKey,
  contentRefTags,
  digestStream,
  formatStoredLog,
  isContentRef,
  logicalSizeOf,
  parseContentRef,
  readRef,
  type ReferencedLog,
  resolvedSize,
  resolveLog,
  resolveLogSync,
  sameContentRef,
  serializeContentRef,
  storedLogHeader,
  storedLogStderr,
} from "./log_content_ref.ts";

const SHELL_TYPE = ModelType.create("command/shell");
const BEHAVIOR_NAME = "my-shell";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function shellData(name: string, tags: Record<string, string> = {}): Data {
  return Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource", specName: name, ...tags },
    ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
  });
}

interface WrittenRun {
  readonly repo: InMemoryUnifiedDataRepository;
  readonly modelId: string;
  readonly ref: ContentRef;
  readonly log: ReferencedLog;
  readonly expected: Uint8Array;
}

/** a result written as the shell writes it, and a log that references it */
async function writeReferencedRun(
  stdout: string,
  stderr: string,
  options: {
    repo?: InMemoryUnifiedDataRepository;
    modelId?: string;
    resultTags?: Record<string, string>;
    resultJson?: string;
  } = {},
): Promise<WrittenRun> {
  const repo = options.repo ??
    new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const modelId = options.modelId ?? crypto.randomUUID();
  const json = options.resultJson ?? JSON.stringify({
    exitCode: 0,
    executedAt: "2026-11-29T00:00:00.000Z",
    command: `printf '"stdout": "decoy"'`,
    durationMs: 3,
    stdout,
    stderr,
  });
  const prior = await repo.findByName(SHELL_TYPE, modelId, "result");
  const { version } = await repo.save(
    SHELL_TYPE,
    modelId,
    prior ?? shellData("result", options.resultTags),
    encoder.encode(json),
  );
  const result = await repo.findByName(SHELL_TYPE, modelId, "result", version);
  const expected = await new Response(outputLogStream(stdout, stderr)).bytes();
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
  return {
    repo,
    modelId,
    ref,
    expected,
    log: logFor(ref, stderr, modelId),
  };
}

function logFor(
  ref: ContentRef,
  stderr: string,
  modelId: string = ref.modelId,
  type: ModelType = SHELL_TYPE,
): ReferencedLog {
  return {
    type,
    modelId,
    tags: contentRefTags(ref),
    stored: formatStoredLog(ref, stderr, BEHAVIOR_NAME),
  };
}

async function resolvedBytes(
  run: { log: ReferencedLog; repo: InMemoryUnifiedDataRepository },
  maxSliceUnits?: number,
): Promise<Uint8Array> {
  const resolved = await resolveLog(run.log, run.repo, { maxSliceUnits });
  return await new Response(resolved.stream()).bytes();
}

const SAMPLE_REF: ContentRef = {
  kind: CONTENT_REF_KIND_SHELL_STDOUT,
  modelType: "command/shell",
  modelId: "0b6c1f1e-6a57-4b43-9d9b-3f6f0d1f4a10",
  dataId: "8a3b0c2e-1f4d-4e5a-9b6c-7d8e9f0a1b2c",
  name: "result",
  version: 7,
  sha256: "a".repeat(64),
  logicalSize: 1234,
  logicalSha256: "b".repeat(64),
};

Deno.test("formatStoredLog: the reference line, then the stderr section only when stderr is not empty", () => {
  const header =
    `[swamp:stdout-ref v1] stdout is stored once, in my-shell's data "result" version 7 (sha256 ${
      "a".repeat(64)
    }); read it with: swamp data get my-shell result --version 7`;
  assertEquals(storedLogHeader(SAMPLE_REF, BEHAVIOR_NAME), header);
  assertEquals(
    decoder.decode(formatStoredLog(SAMPLE_REF, "", BEHAVIOR_NAME)),
    header,
  );
  assertEquals(
    decoder.decode(formatStoredLog(SAMPLE_REF, "warn\n", BEHAVIOR_NAME)),
    `${header}\n[stderr]\nwarn\n`,
  );
});

Deno.test("formatStoredLog: the first line is not a log section marker and needs no other line", () => {
  const stored = decoder.decode(
    formatStoredLog(SAMPLE_REF, "e", BEHAVIOR_NAME),
  );
  const first = stored.split("\n")[0];
  assert(first.startsWith("[swamp:"));
  assert(!/^\[(stdout|stderr)\]\s*$/.test(first));
});

Deno.test("storedLogHeader: quotes names for the shell and refuses one that would break the line", () => {
  const ref = { ...SAMPLE_REF, name: "it's out" };
  assertStringIncludes(
    storedLogHeader(ref, "my shell"),
    `swamp data get 'my shell' 'it'\\''s out' --version 7`,
  );
  const error = assertThrows(
    () => storedLogHeader({ ...SAMPLE_REF, name: "a\nb" }, BEHAVIOR_NAME),
    ContentRefError,
  );
  assertEquals(error.reason, "malformed");
  assertThrows(() => storedLogHeader(SAMPLE_REF, "a\u2028b"), ContentRefError);
});

Deno.test("storedLogStderr: returns the stderr bytes and refuses a stored log that is not a reference", () => {
  assertEquals(
    storedLogStderr(formatStoredLog(SAMPLE_REF, "", BEHAVIOR_NAME)).length,
    0,
  );
  assertEquals(
    decoder.decode(
      storedLogStderr(
        formatStoredLog(SAMPLE_REF, "é\n[stderr]\nx", BEHAVIOR_NAME),
      ),
    ),
    "é\n[stderr]\nx",
  );
  for (
    const text of [
      "[stdout]\nx",
      "[swamp:stdout-ref v1] x\nmore",
      "[swamp:stdout-ref v1] x\n[stderr]\n",
    ]
  ) {
    const error = assertThrows(
      () => storedLogStderr(encoder.encode(text)),
      ContentRefError,
    );
    assertEquals(error.reason, "malformed");
  }
});

Deno.test("contentRefTags: the reference round-trips through its reserved tag", () => {
  const tags = contentRefTags(SAMPLE_REF);
  assertEquals(Object.keys(tags), [CONTENT_REF_TAG]);
  assertEquals(CONTENT_REF_TAG, "_swamp.contentRef");
  assert(isContentRef(tags));
  assertEquals(readRef(tags), SAMPLE_REF);
  assertEquals(readRef({ other: "x" }), undefined);
  assertEquals(isContentRef({ other: "x" }), false);
  assertEquals(resolvedSize(SAMPLE_REF), 1234);
});

Deno.test("contentRefTags: any valid reference round-trips", () => {
  const hex = fc.stringMatching(/^[0-9a-f]{64}$/);
  const name = fc.string({ minLength: 1, maxLength: 40 });
  fc.assert(
    fc.property(
      fc.record({
        kind: fc.constant<typeof CONTENT_REF_KIND_SHELL_STDOUT>(
          CONTENT_REF_KIND_SHELL_STDOUT,
        ),
        modelType: name,
        modelId: name,
        dataId: name,
        name,
        version: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
        sha256: hex,
        logicalSize: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        logicalSha256: hex,
      }),
      (ref) => {
        assertEquals(readRef(contentRefTags(ref)), ref);
        assertEquals(parseContentRef(serializeContentRef(ref)), ref);
      },
    ),
  );
});

Deno.test("parseContentRef: refuses anything but a whole, well-formed reference", () => {
  const valid = JSON.parse(serializeContentRef(SAMPLE_REF));
  const bad: unknown[] = [
    { ...valid, extra: 1 },
    { ...valid, kind: "other" },
    { ...valid, sha256: "A".repeat(64) },
    { ...valid, sha256: "a".repeat(63) },
    { ...valid, logicalSha256: undefined },
    { ...valid, version: 0 },
    { ...valid, version: 1.5 },
    { ...valid, logicalSize: -1 },
    { ...valid, modelId: "" },
    { ...valid, dataId: 5 },
    [valid],
    null,
  ];
  for (const value of bad) {
    const error = assertThrows(
      () => parseContentRef(JSON.stringify(value)),
      ContentRefError,
    );
    assertEquals(error.reason, "malformed");
  }
  assertThrows(() => parseContentRef("{not json"), ContentRefError);
  assertThrows(
    () => parseContentRef(" ".repeat(9000) + JSON.stringify(valid)),
    ContentRefError,
  );
  assertThrows(
    () => readRef({ [CONTENT_REF_TAG]: "{}" }),
    ContentRefError,
  );
});

Deno.test("contentRefKey: identity is behavior, result data id and sha256; name, version and sizes are hints", () => {
  const moved = { ...SAMPLE_REF, name: "renamed", version: 99, logicalSize: 1 };
  assert(sameContentRef(SAMPLE_REF, moved));
  assertEquals(contentRefKey(SAMPLE_REF), contentRefKey(moved));
  for (
    const other of [
      { ...SAMPLE_REF, sha256: "c".repeat(64) },
      { ...SAMPLE_REF, dataId: "other" },
      { ...SAMPLE_REF, modelId: "other" },
      { ...SAMPLE_REF, modelType: "other/type" },
    ]
  ) {
    assertEquals(sameContentRef(SAMPLE_REF, other), false);
  }
});

Deno.test("logicalSizeOf: the reference's size for a referenced log, the stored size otherwise", () => {
  assertEquals(
    logicalSizeOf({ size: 10, tags: contentRefTags(SAMPLE_REF) }),
    1234,
  );
  assertEquals(logicalSizeOf({ size: 10, tags: {} }), 10);
  assertEquals(
    logicalSizeOf({ size: 10, tags: { [CONTENT_REF_TAG]: "x" } }),
    10,
  );
});

const text = fc.string({
  unit: fc.oneof(
    fc.fullUnicode(),
    fc.char16bits(),
    fc.constantFrom('"', "\\", "\n", "\u0000", "[stderr]"),
  ),
});

Deno.test("resolveLog: the resolved log equals the log outputLogStream writes, for any stdout and stderr", async () => {
  await fc.assert(
    fc.asyncProperty(
      text,
      text,
      fc.integer({ min: 1, max: 30 }),
      fc.integer({ min: 2, max: 9 }),
      async (stdout, stderr, times, maxSliceUnits) => {
        const run = await writeReferencedRun(stdout.repeat(times), stderr);
        const bytes = await resolvedBytes(run, maxSliceUnits);
        assertEquals(bytes, run.expected);
        assertEquals(bytes.length, (await resolveLog(run.log, run.repo)).size);
        assertEquals(resolveLogSync(run.log, run.repo), run.expected);
      },
    ),
    { numRuns: 200 },
  );
});

Deno.test("resolveLog: a large output resolves byte for byte through a bounded slice", async () => {
  const run = await writeReferencedRun("out 😀 é\n".repeat(100_000), "err\n");
  assertEquals(await resolvedBytes(run, 4096), run.expected);
});

Deno.test("resolveLog: finds the result by sha256 when the version hint has drifted", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  const modelId = crypto.randomUUID();
  const first = await writeReferencedRun("first\n", "", { repo, modelId });
  const second = await writeReferencedRun("second\n", "", { repo, modelId });
  const drifted = { ...first.ref, version: second.ref.version };
  assertEquals(
    await resolvedBytes({ repo, log: logFor(drifted, "") }),
    first.expected,
  );
  const unknownHint = { ...second.ref, version: 999 };
  assertEquals(
    resolveLogSync(logFor(unknownHint, ""), repo),
    second.expected,
  );
});

Deno.test("resolveLog: a removed result is refused as no longer stored", async () => {
  const run = await writeReferencedRun("out", "err");
  await run.repo.delete(SHELL_TYPE, run.modelId, "result", run.ref.version);
  const error = await assertRejects(
    () => resolveLog(run.log, run.repo),
    ContentRefError,
  );
  assertEquals(error.reason, "missing");
  assertEquals(
    error.message,
    "the log's stdout is stored in result v1, which is no longer stored",
  );
  assertThrows(() => resolveLogSync(run.log, run.repo), ContentRefError);
});

Deno.test("resolveLog: a result whose bytes differ from the reference's sha256 is refused", async () => {
  const run = await writeReferencedRun("out", "");
  const other = { ...run.ref, sha256: "0".repeat(64) };
  const error = await assertRejects(
    () => resolveLog(logFor(other, ""), run.repo),
    ContentRefError,
  );
  assertEquals(error.reason, "mismatched");
  assertStringIncludes(error.message, "no longer stored");
  const syncError = assertThrows(
    () => resolveLogSync(logFor(other, ""), run.repo),
    ContentRefError,
  );
  assertEquals(syncError.reason, "mismatched");
});

Deno.test("resolveLog: a result with another data id under the name is not the referenced one", async () => {
  const run = await writeReferencedRun("out", "");
  const other = { ...run.ref, dataId: crypto.randomUUID() };
  const error = await assertRejects(
    () => resolveLog(logFor(other, ""), run.repo),
    ContentRefError,
  );
  assertEquals(error.reason, "missing");
});

Deno.test("resolveLog: a reference to another behavior's data is refused before any read", async () => {
  const run = await writeReferencedRun("out", "");
  const otherModel = crypto.randomUUID();
  await run.repo.save(
    SHELL_TYPE,
    otherModel,
    shellData("result"),
    encoder.encode(JSON.stringify({ stdout: "other" })),
  );
  for (
    const log of [
      logFor(run.ref, "", otherModel),
      logFor(run.ref, "", run.modelId, ModelType.create("command/other")),
    ]
  ) {
    const error = await assertRejects(
      () => resolveLog(log, run.repo),
      ContentRefError,
    );
    assertEquals(error.reason, "cross-model");
    assertEquals(
      assertThrows(() => resolveLogSync(log, run.repo), ContentRefError)
        .reason,
      "cross-model",
    );
  }
});

Deno.test("resolveLog: a result carrying the sensitive-fields tag is refused", async () => {
  const run = await writeReferencedRun("out", "", {
    resultTags: { [SENSITIVE_FIELDS_TAG]: "*" },
  });
  const error = await assertRejects(
    () => resolveLog(run.log, run.repo),
    ContentRefError,
  );
  assertEquals(error.reason, "sensitive");
  assertThrows(() => resolveLogSync(run.log, run.repo), ContentRefError);
});

Deno.test("resolveLog: bytes that do not match the recorded digest fail the stream at its end", async () => {
  const run = await writeReferencedRun("out", "err");
  const wrong = { ...run.ref, logicalSha256: "f".repeat(64) };
  const resolved = await resolveLog(logFor(wrong, "err"), run.repo);
  const error = await assertRejects(
    () => new Response(resolved.stream()).bytes(),
    ContentRefError,
  );
  assertEquals(error.reason, "corrupt");
  assertThrows(
    () => resolveLogSync(logFor(wrong, "err"), run.repo),
    ContentRefError,
  );
});

Deno.test("resolveLog: a result without a string stdout is corrupt", async () => {
  for (
    const resultJson of ['{"stdout":5}', '{"stderr":"x"}', '{"stdout":"x"']
  ) {
    const run = await writeReferencedRun("x", "", { resultJson });
    const resolved = await resolveLog(run.log, run.repo);
    const error = await assertRejects(
      () => new Response(resolved.stream()).bytes(),
      ContentRefError,
    );
    assertEquals(error.reason, "corrupt");
    assertEquals(
      assertThrows(() => resolveLogSync(run.log, run.repo), ContentRefError)
        .reason,
      "corrupt",
    );
  }
});

Deno.test("resolveLog: a log without a reference, or with a stored body that is not one, is malformed", async () => {
  const run = await writeReferencedRun("out", "");
  for (
    const log of [
      { ...run.log, tags: {} },
      { ...run.log, stored: encoder.encode("[stdout]\nout") },
    ]
  ) {
    const error = await assertRejects(
      () => resolveLog(log, run.repo),
      ContentRefError,
    );
    assertEquals(error.reason, "malformed");
  }
  assertNotEquals(run.log.stored.length, 0);
});
