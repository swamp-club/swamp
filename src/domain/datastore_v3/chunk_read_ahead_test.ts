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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { ChunkReadAhead, type ReadAheadPart } from "./chunk_read_ahead.ts";

const sha = (i: number) => i.toString(16).padStart(64, "0");

function partsOf(sizes: readonly number[]): ReadAheadPart[] {
  return sizes.map((size, i) => ({ sha256: sha(i), size }));
}

/** gets held open until released, counting the most in flight at once */
function gatedGets(sizes: Map<string, number>) {
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const waiting: (() => void)[] = [];
  return {
    get: async (_ns: string, sha256: string) => {
      calls++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => waiting.push(resolve));
      inFlight--;
      return new Uint8Array(sizes.get(sha256) ?? 0);
    },
    releaseAll() {
      for (const resolve of waiting.splice(0)) resolve();
    },
    get waiting() {
      return waiting.length;
    },
    get peak() {
      return peak;
    },
    get calls() {
      return calls;
    },
  };
}

async function drain(
  gate: { releaseAll(): void; readonly waiting: number },
  done: Promise<unknown>,
): Promise<void> {
  let finished = false;
  done.then(() => finished = true, () => finished = true);
  while (!finished) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    gate.releaseAll();
  }
}

Deno.test("ChunkReadAhead.fill: never more gets in flight than its concurrency, and more than one", async () => {
  const parts = partsOf(Array.from({ length: 40 }, () => 10));
  const gate = gatedGets(new Map(parts.map((p) => [p.sha256, p.size])));
  const readAhead = new ChunkReadAhead(gate.get, { concurrency: 4 });
  const filled = readAhead.fill("ns", parts, new AbortController().signal);
  await drain(gate, filled);
  const report = await filled;
  assertEquals(gate.peak, 4);
  assertEquals(report.fetched, 40);
  assertEquals(readAhead.heldBytes, 400);
});

Deno.test("ChunkReadAhead.fill: held and in-flight bytes stay within the budget, the rest left for reads on demand", async () => {
  const parts = partsOf(Array.from({ length: 20 }, () => 100));
  const gate = gatedGets(new Map(parts.map((p) => [p.sha256, p.size])));
  const readAhead = new ChunkReadAhead(gate.get, {
    concurrency: 8,
    budgetBytes: 550,
  });
  const filled = readAhead.fill("ns", parts, new AbortController().signal);
  await drain(gate, filled);
  const report = await filled;
  assertEquals(report.requested, 20);
  assertEquals(report.fetched, 5);
  assertEquals(gate.calls, 5);
  assert(readAhead.heldBytes <= 550);
});

Deno.test("ChunkReadAhead: a get answering a size other than the part's is not held and never counts against the budget", async () => {
  const parts = partsOf([10, 10]);
  const readAhead = new ChunkReadAhead(
    (_ns, sha256) =>
      Promise.resolve(new Uint8Array(sha256 === sha(0) ? 1_000_000 : 10)),
    { budgetBytes: 100 },
  );
  const report = await readAhead.fill(
    "ns",
    parts,
    new AbortController().signal,
  );
  assertEquals(report.failed, 1);
  assertEquals(report.fetched, 1);
  assertEquals(readAhead.take("ns", sha(0)), undefined);
  assertEquals(readAhead.heldBytes, 10);
});

Deno.test("ChunkReadAhead: an aborted fill starts no further gets", async () => {
  const parts = partsOf(Array.from({ length: 30 }, () => 10));
  const gate = gatedGets(new Map(parts.map((p) => [p.sha256, p.size])));
  const readAhead = new ChunkReadAhead(gate.get, { concurrency: 3 });
  const controller = new AbortController();
  const filled = readAhead.fill("ns", parts, controller.signal);
  // each worker starts its first get before fill returns
  assertEquals(gate.calls, 3);
  controller.abort();
  await drain(gate, filled);
  assertEquals(gate.calls, 3);
  assertEquals(readAhead.inFlight, 0);
});

Deno.test("ChunkReadAhead: a release drops held chunks and those of gets still running", async () => {
  const parts = partsOf([10, 10, 10]);
  const gate = gatedGets(new Map(parts.map((p) => [p.sha256, p.size])));
  const readAhead = new ChunkReadAhead(gate.get, { concurrency: 3 });
  const filled = readAhead.fill("ns", parts, new AbortController().signal);
  assertEquals(gate.calls, 3);
  readAhead.release();
  await drain(gate, filled);
  assertEquals(readAhead.heldBytes, 0);
  for (const part of parts) {
    assertEquals(readAhead.take("ns", part.sha256), undefined);
  }
});

Deno.test("ChunkReadAhead: a missing chunk is held as null and taken once", async () => {
  const readAhead = new ChunkReadAhead((_ns, sha256) =>
    Promise.resolve(sha256 === sha(1) ? null : new Uint8Array(5))
  );
  const report = await readAhead.fill(
    "ns",
    partsOf([5, 5]),
    new AbortController().signal,
  );
  assertEquals(report.missing, 1);
  assertEquals(readAhead.take("ns", sha(1)), null);
  assertEquals(readAhead.take("ns", sha(1)), undefined);
  assertEquals(readAhead.take("other", sha(0)), undefined);
});

Deno.test("ChunkReadAhead: any fill keeps its bounds and every taken chunk holds its own bytes", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 64 }), {
        minLength: 0,
        maxLength: 60,
      }),
      fc.integer({ min: 1, max: 8 }),
      fc.integer({ min: 1, max: 1_000 }),
      async (sizes, concurrency, budgetBytes) => {
        const parts = partsOf(sizes);
        let inFlight = 0;
        let peak = 0;
        let peakBytes = 0;
        const readAhead = new ChunkReadAhead(async (_ns, sha256) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 0));
          inFlight--;
          const index = parseInt(sha256, 16);
          peakBytes = Math.max(peakBytes, readAhead.heldBytes + sizes[index]);
          return new Uint8Array(sizes[index]).fill(index % 251);
        }, { concurrency, budgetBytes });
        const report = await readAhead.fill(
          "ns",
          parts,
          new AbortController().signal,
        );
        assert(peak <= concurrency);
        assert(readAhead.heldBytes <= budgetBytes);
        assert(peakBytes <= budgetBytes);
        let taken = 0;
        for (const [i, part] of parts.entries()) {
          const bytes = readAhead.take("ns", part.sha256);
          if (bytes === undefined) continue;
          taken++;
          assertEquals(bytes, new Uint8Array(part.size).fill(i % 251));
        }
        assertEquals(taken, report.fetched);
        assertEquals(readAhead.heldBytes, 0);
      },
    ),
    { numRuns: 100 },
  );
});

Deno.test("ChunkReadAhead.fill: a failed get stops the fill, so a refusing storage costs at most one get per worker", async () => {
  let gets = 0;
  const readAhead = new ChunkReadAhead(() => {
    gets++;
    return Promise.reject(new Error("storage unreachable"));
  }, { concurrency: 4 });
  const report = await readAhead.fill(
    "ns",
    partsOf(Array.from({ length: 100 }, () => 10)),
    new AbortController().signal,
  );
  assert(gets <= 4, `gets ${gets}`);
  assertEquals(report.failed, gets);
  assertEquals(report.fetched, 0);
});

Deno.test("ChunkReadAhead.fill: a chunk the storage lacks is an answer, not a failure, and the fill goes on", async () => {
  const readAhead = new ChunkReadAhead(
    (_ns, sha256) =>
      Promise.resolve(sha256 === sha(0) ? null : new Uint8Array(10)),
    { concurrency: 1 },
  );
  const report = await readAhead.fill(
    "ns",
    partsOf(Array.from({ length: 5 }, () => 10)),
    new AbortController().signal,
  );
  assertEquals(report.missing, 1);
  assertEquals(report.fetched, 4);
});
