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

import "../src/domain/models/models.ts";
import { parseArgs } from "@std/cli/parse-args";
import { copy, ensureDir, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { Data } from "../src/domain/data/data.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelResolver } from "../src/domain/expressions/model_resolver.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RunSensitiveValues } from "../src/domain/secrets/mod.ts";
import { CelEvaluator } from "../src/infrastructure/cel/cel_evaluator.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";

const args = parseArgs(Deno.args, {
  string: ["specs", "instances", "kib", "latency-ms", "runs"],
  default: {
    specs: "4",
    instances: "50",
    kib: "64",
    "latency-ms": "5",
    runs: "3",
  },
});
function count(flag: string, min: number): number {
  const value = Number(args[flag as keyof typeof args]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`--${flag} must be an integer of at least ${min}`);
  }
  return value;
}
const SPECS = count("specs", 1);
const INSTANCES = count("instances", 1);
const KIB = count("kib", 0);
// stands in for an object store round trip per downloaded file
const LATENCY_MS = count("latency-ms", 0);
const RUNS = count("runs", 1);

await initializeLogging({ logLevel: "error" });

const modelType = ModelType.create("bench/read-set");
const owner = { ownerType: "manual" as const, ownerRef: "bench" };
const dir = await Deno.makeTempDir({ prefix: "swamp-read-set-bench-" });

const writerDir = join(dir, "writer");
const writerData = join(writerDir, ".swamp", "data");
const big = Definition.create({ name: "big" });

async function seed(): Promise<void> {
  await ensureDir(writerDir);
  await new YamlDefinitionRepository(writerDir).save(modelType, big);
  const writerCatalog = new CatalogStore(join(dir, "writer-catalog.db"));
  try {
    const writer = new FileSystemUnifiedDataRepository(
      writerDir,
      undefined,
      writerCatalog,
    );
    const filler = "x".repeat(KIB * 1024);
    for (let s = 0; s < SPECS; s++) {
      for (let i = 0; i < INSTANCES; i++) {
        await writer.save(
          modelType,
          big.id,
          Data.create({
            name: `spec${s}-inst${i}`,
            contentType: "application/json",
            lifetime: "infinite",
            garbageCollection: 10,
            tags: { type: "resource", specName: `spec${s}`, modelName: "big" },
            ownerDefinition: owner,
          }),
          new TextEncoder().encode(JSON.stringify({ i, filler })),
        );
      }
    }
  } finally {
    writerCatalog.close();
  }
}

interface Sample {
  files: number;
  bytes: number;
  ms: number;
}

async function measure(cel: string): Promise<Sample> {
  const readerDir = join(dir, `reader-${crypto.randomUUID()}`);
  const readerData = join(readerDir, ".swamp", "data");
  await ensureDir(readerDir);
  await new YamlDefinitionRepository(readerDir).save(modelType, big);
  // a metadata-only pull, as a lazy datastore leaves the reader
  for await (const entry of walk(writerData, { includeDirs: false })) {
    if (entry.name === "raw") continue;
    const target = join(readerData, relative(writerData, entry.path));
    await ensureDir(dirname(target));
    await copy(entry.path, target, { overwrite: true });
  }
  const sample: Sample = { files: 0, bytes: 0, ms: 0 };
  const hook = async (absPath: string): Promise<boolean> => {
    const source = join(writerData, relative(readerData, absPath));
    try {
      await copy(source, absPath, { overwrite: true });
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
    if (LATENCY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    }
    sample.files++;
    sample.bytes += (await Deno.stat(absPath)).size;
    return true;
  };
  const catalog = new CatalogStore(join(readerDir, "catalog.db"));
  try {
    const reader = new FileSystemUnifiedDataRepository(
      readerDir,
      undefined,
      catalog,
      undefined,
      hook,
    );
    const resolver = new ModelResolver(new YamlDefinitionRepository(readerDir), {
      repoDir: readerDir,
      dataRepo: reader,
      dataQueryService: new DataQueryService(catalog, reader, {
        filterStaleRows: false,
      }),
    });
    const started = performance.now();
    const ctx = await resolver.buildContext(new RunSensitiveValues());
    await new CelEvaluator().evaluateAsync(
      cel,
      ctx as unknown as Record<string, unknown>,
    );
    sample.ms = performance.now() - started;
  } finally {
    catalog.close();
    await Deno.remove(readerDir, { recursive: true });
  }
  return sample;
}

const CASES: [string, string][] = [
  ["one instance", 'model.big.resource.spec0["spec0-inst0"].attributes.i'],
  ["one spec", "model.big.resource.spec0.size()"],
  ["whole map", "model.big.resource.size()"],
];

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

try {
  await seed();
  console.log(
    `${SPECS} specs x ${INSTANCES} instances x ${KIB} KiB, ` +
      `${LATENCY_MS} ms per download, median of ${RUNS} runs`,
  );
  console.log(
    "case".padEnd(14) + "files".padStart(8) + "MiB".padStart(10) +
      "ms".padStart(10),
  );
  for (const [label, cel] of CASES) {
    const samples: Sample[] = [];
    for (let r = 0; r < RUNS; r++) samples.push(await measure(cel));
    console.log(
      label.padEnd(14) +
        String(median(samples.map((s) => s.files))).padStart(8) +
        (median(samples.map((s) => s.bytes)) / 1024 / 1024).toFixed(2)
          .padStart(10) +
        median(samples.map((s) => s.ms)).toFixed(0).padStart(10),
    );
  }
} finally {
  await Deno.remove(dir, { recursive: true });
}
