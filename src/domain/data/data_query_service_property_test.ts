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
import { dirname, join } from "@std/path";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import fc from "fast-check";
import { computeLatestFlags, DataQueryService } from "./data_query_service.ts";
import type { DataRecord } from "./data_record.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import { ModelType } from "../models/model_type.ts";
import { Data } from "./data.ts";
import { createQuerySort, type QueryCursorPosition } from "./query_sort.ts";
import {
  type CatalogRow,
  CatalogStore,
} from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";

function makeRow(version: number, stepName: string): CatalogRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: "my-data",
    id: `id-${version}`,
    version,
    is_latest: 0,
    is_step_latest: 0,
    model_name: "ingest",
    spec_name: "result",
    data_type: "resource",
    content_type: "application/json",
    lifetime: "infinite",
    garbage_collection: "10",
    lifecycle: "active",
    owner_type: stepName === "" ? "model-method" : "workflow-step",
    streaming: 0,
    size: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: stepName,
    source: "",
  };
}

const arbStepNames = fc.array(fc.constantFrom("", "s1", "s2", "s3"), {
  minLength: 1,
  maxLength: 8,
});

const arbWritesInOrder = arbStepNames.chain((steps) =>
  fc.tuple(
    fc.constant(steps),
    fc.shuffledSubarray(steps.map((_, i) => i + 1), {
      minLength: steps.length,
      maxLength: steps.length,
    }),
  )
);

function flags(rows: CatalogRow[]): string[] {
  return rows
    .slice()
    .sort((a, b) => a.version - b.version)
    .map((r) => `${r.version}:${r.is_latest}:${r.is_step_latest}`);
}

Deno.test("property: computeLatestFlags keeps one latest per name and it is also a step latest", () => {
  fc.assert(
    fc.property(arbStepNames, (steps) => {
      const rows = steps.map((step, i) => makeRow(i + 1, step));
      computeLatestFlags(rows);

      const latest = rows.filter((r) => r.is_latest === 1);
      assertEquals(latest.length, 1);
      assertEquals(latest[0].version, steps.length);
      assertEquals(latest[0].is_step_latest, 1);

      const stepLatestByStep = new Map<string, number>();
      for (const row of rows.filter((r) => r.is_step_latest === 1)) {
        stepLatestByStep.set(
          row.step_name,
          (stepLatestByStep.get(row.step_name) ?? 0) + 1,
        );
      }
      for (const count of stepLatestByStep.values()) assert(count === 1);
    }),
  );
});

Deno.test("property: upsertNewVersion in any promotion order matches computeLatestFlags", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-property-" });
  try {
    fc.assert(
      fc.property(arbWritesInOrder, ([steps, order]) => {
        const store = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          for (const version of order) {
            store.upsertNewVersion(makeRow(version, steps[version - 1]));
          }
          const expected = steps.map((step, i) => makeRow(i + 1, step));
          computeLatestFlags(expected);
          assertEquals(flags([...store.iterate()]), flags(expected));
        } finally {
          store.close();
        }
      }),
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch {
      // Windows can report EBUSY before SQLite handles are released.
    }
  }
});

function pinnedSpecVersions(
  store: CatalogStore,
  dir: string,
  specName: string,
  latestPerStep: boolean,
): number[] {
  const service = new DataQueryService(
    store,
    new FileSystemUnifiedDataRepository(dir, undefined, store),
  );
  return (service.querySync(`specName == ${JSON.stringify(specName)}`, {
    select: "version",
    latestPerStep,
  }) as number[]).sort((a, b) => a - b);
}

function flaggedVersions(
  rows: CatalogRow[],
  flag: "is_latest" | "is_step_latest",
  specName: string,
): number[] {
  return rows
    .filter((r) => r[flag] === 1 && r.spec_name === specName)
    .map((r) => r.version)
    .sort((a, b) => a - b);
}

Deno.test("property: on a name whose versions share one spec, a pinned spec reads the rows the latest flags mark", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-spec-latest-property-" });
  try {
    fc.assert(
      fc.property(arbWritesInOrder, ([steps, order]) => {
        const store = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          store.markPopulated();
          for (const version of order) {
            store.upsertNewVersion(makeRow(version, steps[version - 1]));
          }
          const rows = [...store.iterate()];
          assertEquals(
            pinnedSpecVersions(store, dir, "result", false),
            flaggedVersions(rows, "is_latest", "result"),
          );
          assertEquals(
            pinnedSpecVersions(store, dir, "result", true),
            flaggedVersions(rows, "is_step_latest", "result"),
          );
        } finally {
          store.close();
        }
      }),
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch {
      // Windows can report EBUSY before SQLite handles are released.
    }
  }
});

const SPECS = ["a", "b", "c"] as const;

const arbSpecWrites = fc.array(
  fc.record({
    step: fc.constantFrom("", "s1", "s2"),
    spec: fc.constantFrom(...SPECS),
    deleted: fc.oneof(
      { weight: 4, arbitrary: fc.constant(false) },
      { weight: 1, arbitrary: fc.constant(true) },
    ),
  }),
  { minLength: 1, maxLength: 10 },
);

Deno.test("property: a pinned spec reads the rows the latest flags would mark if each spec were its own name, less a marker a later spec replaced, and never fewer than they mark now", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-spec-latest-property-" });
  try {
    fc.assert(
      fc.property(arbSpecWrites, (writes) => {
        const store = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          store.markPopulated();
          const written = writes.map((write, i) => ({
            ...makeRow(i + 1, write.step),
            spec_name: write.spec,
            lifecycle: write.deleted ? "deleted" : "active",
          }));
          for (const row of written) store.upsertNewVersion({ ...row });
          const stored = [...store.iterate()];

          for (const spec of SPECS) {
            // a deletion marker ends the history of every spec of its name
            const alone = written
              .filter((r) => r.spec_name === spec || r.lifecycle === "deleted")
              .map((r) => ({ ...r }));
            computeLatestFlags(alone);
            // a marker a later write of another spec replaced ends, not matches
            const replacedMarker = (
              flag: "is_latest" | "is_step_latest",
              version: number,
            ) => {
              const row = stored.find((r) => r.version === version)!;
              return row.lifecycle === "deleted" && row[flag] !== 1;
            };
            const expected = (flag: "is_latest" | "is_step_latest") =>
              flaggedVersions(alone, flag, spec).filter((v) =>
                !replacedMarker(flag, v)
              );

            const latest = pinnedSpecVersions(store, dir, spec, false);
            const perStep = pinnedSpecVersions(store, dir, spec, true);
            assertEquals(latest, expected("is_latest"));
            assertEquals(perStep, expected("is_step_latest"));
            for (const v of flaggedVersions(stored, "is_latest", spec)) {
              assert(latest.includes(v), `latest lost v${v} of ${spec}`);
            }
            for (const v of flaggedVersions(stored, "is_step_latest", spec)) {
              assert(perStep.includes(v), `per step lost v${v} of ${spec}`);
            }
          }
        } finally {
          store.close();
        }
      }),
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch {
      // Windows can report EBUSY before SQLite handles are released.
    }
  }
});

const arbPromotionsAndRemovals = arbStepNames.chain((steps) =>
  fc.tuple(
    fc.constant(steps),
    fc.shuffledSubarray(
      steps.flatMap((_, i) => [
        { op: "promote" as const, version: i + 1 },
        { op: "remove" as const, version: i + 1 },
      ]),
      { minLength: 0, maxLength: steps.length * 2 },
    ),
  )
);

Deno.test("property: removals interleaved with out-of-order promotions match computeLatestFlags over the surviving rows (swamp-club#2975)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-latest-property-" });
  try {
    fc.assert(
      fc.property(arbPromotionsAndRemovals, ([steps, ops]) => {
        const store = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          for (const [i, step] of steps.entries()) {
            store.upsert({ ...makeRow(i + 1, step), is_pending: 1 });
          }
          const removed = new Set<number>();
          const promoted = new Set<number>();
          const promote = (version: number) => {
            promoted.add(version);
            store.upsertNewVersion(makeRow(version, steps[version - 1]));
          };
          let batch: number[] = [];
          const flushRemovals = () => {
            if (batch.length === 1) {
              store.removeVersion(
                "",
                "test-model",
                "model-001",
                "my-data",
                batch[0],
                computeLatestFlags,
              );
            } else {
              store.bulkRemoveVersions(
                "",
                "test-model",
                "model-001",
                "my-data",
                batch,
                computeLatestFlags,
              );
            }
            batch = [];
          };
          for (const { op, version } of ops) {
            if (op === "remove") {
              removed.add(version);
              batch.push(version);
            } else {
              flushRemovals();
              if (!removed.has(version)) promote(version);
            }
          }
          flushRemovals();
          for (let version = 1; version <= steps.length; version++) {
            if (!removed.has(version) && !promoted.has(version)) {
              promote(version);
            }
          }
          const expected = steps
            .map((step, i) => makeRow(i + 1, step))
            .filter((r) => !removed.has(r.version));
          computeLatestFlags(expected);
          assertEquals(flags([...store.iterate()]), flags(expected));
        } finally {
          store.close();
        }
      }),
    );
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch {
      // Windows can report EBUSY before SQLite handles are released.
    }
  }
});

const NAMES = ["a", "b", "c", "d", "e", "f", "g", "h"];

function row(dataName: string): CatalogRow {
  return {
    namespace: "",
    type_normalized: "test-model",
    model_id: "model-001",
    data_name: dataName,
    id: `id-${dataName}`,
    version: 1,
    is_latest: 1,
    is_step_latest: 1,
    model_name: "ingest",
    spec_name: "",
    data_type: "resource",
    content_type: "text/plain",
    lifetime: "infinite",
    garbage_collection: "",
    lifecycle: "active",
    owner_type: "model-method",
    streaming: 0,
    size: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    tags: "{}",
    owner_ref: "",
    workflow_run_id: "",
    workflow_name: "",
    job_name: "",
    step_name: "",
    source: "",
  };
}

function expectedTarget(
  start: string,
  forwards: Map<string, string>,
  live: Set<string>,
): string | null {
  if (live.has(start)) return start;
  const seen = new Set([start]);
  let current = start;
  for (let hop = 1;; hop++) {
    const next = forwards.get(current);
    if (next === undefined || hop > 5 || seen.has(next)) return null;
    if (live.has(next)) return next;
    seen.add(next);
    current = next;
  }
}

function diskRepo(forwards: Map<string, string>): UnifiedDataRepository {
  const disk = {
    namespace: "",
    getLatestVersionSync: (_type: ModelType, _modelId: string, name: string) =>
      forwards.has(name) ? 2 : null,
    findByNameSync: (_type: ModelType, _modelId: string, name: string) =>
      forwards.has(name)
        ? { isRenamed: true, renamedTo: forwards.get(name) }
        : null,
  };
  return disk as unknown as UnifiedDataRepository;
}

Deno.test("DataQueryService rename forwards: a read by any name matches what the repository read returns", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-forward-prop-" });
  let run = 0;
  try {
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...NAMES), fc.constantFrom(...NAMES)),
        fc.subarray(NAMES),
        fc.constantFrom(...NAMES),
        fc.boolean(),
        (forwardRecord, liveNames, start, catalogKnowsAll) => {
          const catalog = new CatalogStore(join(dir, `catalog-${run++}.db`));
          try {
            catalog.markPopulated();
            const forwards = new Map(Object.entries(forwardRecord));
            const live = new Set(liveNames.filter((n) => !forwards.has(n)));
            for (const name of live) catalog.upsert(row(name));
            // The catalog may miss forwards beyond the first hop (a missed
            // write-through); the markers on disk still decide the chain.
            for (const [from, to] of forwards) {
              if (!catalogKnowsAll && from !== start) continue;
              catalog.recordRename({
                namespace: "",
                type_normalized: "test-model",
                model_id: "model-001",
                data_name: from,
                renamed_to: to,
              });
            }
            const service = new DataQueryService(catalog, diskRepo(forwards));

            const results = service.querySync(
              `name == ${JSON.stringify(start)}`,
            ) as DataRecord[];
            const expected = expectedTarget(start, forwards, live);
            assertEquals(
              results.map((r) => r.name),
              expected === null ? [] : [expected],
            );
          } finally {
            catalog.close();
          }
        },
      ),
      { numRuns: 200 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

const RESOURCE_NAMES = ["a", "b", "c"] as const;

const arbResourceOps = fc.array(
  fc.record({
    kind: fc.constantFrom("save", "delete", "rename", "crash"),
    name: fc.constantFrom(...RESOURCE_NAMES),
  }),
  { maxLength: 12 },
);

function catalogRows(catalog: CatalogStore): string[] {
  return [...catalog.iterate()]
    .map((r) => `${r.data_name}@${r.version}:${r.is_latest}${r.is_step_latest}`)
    .sort();
}

Deno.test("property: a catalog rebuilt from disk matches the write-through catalog across saves, deletion markers, re-creates, renames and crashed saves (swamp-club#3698, swamp-club#4134)", async () => {
  const type = ModelType.create("test/model");
  await fc.assert(
    fc.asyncProperty(arbResourceOps, async (ops) => {
      const dir = Deno.makeTempDirSync({ prefix: "swamp-rebuild-prop-" });
      const live = new CatalogStore(join(dir, "live.db"));
      const rebuilt = new CatalogStore(join(dir, "rebuilt.db"));
      try {
        live.markPopulated();
        const repo = new FileSystemUnifiedDataRepository(dir, undefined, live);
        const modelId = crypto.randomUUID();
        // a renamed-away or crashed name is never written again: re-saving
        // would bring back its old versions, or leave the crashed version below
        // the marker, on a rebuild
        const state = new Map<string, "active" | "deleted" | "retired">();
        const renamed: string[] = [];
        for (const [i, { kind, name }] of ops.entries()) {
          const current = state.get(name);
          if (kind === "save" && current !== "retired") {
            await repo.save(
              type,
              modelId,
              Data.create({
                name,
                contentType: "application/json",
                lifetime: "infinite",
                garbageCollection: 100,
                tags: { type: "resource", modelName: "m" },
                ownerDefinition: { ownerType: "model-method", ownerRef: "t" },
              }),
              new TextEncoder().encode(JSON.stringify({ i })),
            );
            state.set(name, "active");
          } else if (kind === "delete" && current === "active") {
            const latest = await repo.findByName(type, modelId, name);
            await repo.save(
              type,
              modelId,
              latest!.withDeletionMarker({ version: latest!.version + 1 }),
              new TextEncoder().encode(JSON.stringify({ deletedAt: i })),
            );
            state.set(name, "deleted");
          } else if (kind === "rename" && current === "active") {
            const target = `${name}-r${i}`;
            await repo.rename(type, modelId, name, target);
            state.set(name, "retired");
            state.set(target, "active");
            renamed.push(name);
          } else if (kind === "crash" && current === "active") {
            // a save that died after metadata.yaml, before raw and the marker:
            // the next version holds only renumbered metadata
            const latest = await repo.findByName(type, modelId, name);
            const metadata = parseYaml(
              Deno.readTextFileSync(
                repo.getMetadataPath(type, modelId, name, latest!.version),
              ),
            ) as Record<string, unknown>;
            const crashedPath = repo.getMetadataPath(
              type,
              modelId,
              name,
              latest!.version + 1,
            );
            Deno.mkdirSync(dirname(crashedPath), { recursive: true });
            Deno.writeTextFileSync(
              crashedPath,
              stringifyYaml({ ...metadata, version: latest!.version + 1 }),
            );
            state.set(name, "retired");
          }
        }

        const service = new DataQueryService(
          rebuilt,
          new FileSystemUnifiedDataRepository(dir, undefined, rebuilt),
        );
        await service.query("true");

        assertEquals(catalogRows(rebuilt), catalogRows(live));
        for (const name of renamed) {
          assertEquals(
            rebuilt.findRenameTarget("", type.normalized, modelId, name),
            live.findRenameTarget("", type.normalized, modelId, name),
          );
        }
      } finally {
        live.close();
        rebuilt.close();
        Deno.removeSync(dir, { recursive: true });
      }
    }),
    { numRuns: 40 },
  );
});

Deno.test("property: keyset pages of a sorted query concatenate to the whole sorted match set, with no repeats (swamp-club#4177)", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-sort-prop-" });
  using _cleanup = {
    [Symbol.dispose]() {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          startedAt: fc.option(fc.constantFrom("a", "b", "c", "d"), {
            nil: undefined,
          }),
          model: fc.constantFrom("m1", "m2"),
          hidden: fc.boolean(),
        }),
        { maxLength: 25 },
      ),
      fc.integer({ min: 1, max: 6 }),
      fc.constantFrom("asc" as const, "desc" as const),
      async (items, limit, direction) => {
        const catalog = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          catalog.markPopulated();
          items.forEach((item, i) => {
            catalog.upsert({
              ...makeRow(1, ""),
              is_latest: 1,
              is_step_latest: 1,
              model_id: item.model,
              model_name: item.hidden ? "hidden" : "ingest",
              data_name: `d${i}`,
              id: crypto.randomUUID(),
              tags: JSON.stringify(
                item.startedAt ? { startedAt: item.startedAt } : {},
              ),
            });
          });
          const service = new DataQueryService(
            catalog,
            new FileSystemUnifiedDataRepository(dir, undefined, catalog),
          );
          const sort = createQuerySort("tags.startedAt", direction);
          const include = (record: DataRecord) =>
            Promise.resolve(record.modelName !== "hidden");
          const whole = (await service.queryPage("true", {
            select: "modelId + '/' + name",
            sort,
            include,
          })).results as string[];

          const paged: string[] = [];
          let after: QueryCursorPosition | undefined;
          for (let pages = 0; pages <= items.length + 1; pages++) {
            const page = await service.queryPage("true", {
              select: "modelId + '/' + name",
              sort,
              include,
              limit,
              after,
            });
            paged.push(...page.results as string[]);
            if (page.results.length < limit) break;
            after = page.last;
          }
          assertEquals(paged, whole);
          assertEquals(new Set(paged).size, paged.length);
          assertEquals(
            paged.length,
            items.filter((item) => !item.hidden).length,
          );
        } finally {
          catalog.close();
        }
      },
    ),
    { numRuns: 60 },
  );
});

Deno.test("property: run, job, step, history name and version pushdown returns the rows CEL evaluation does (swamp-club#5547)", () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-run-prop-" });
  using _cleanup = {
    [Symbol.dispose]() {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
  const arbRunValue = fc.constantFrom("", "r1", "r2");
  const arbConjunct = fc.oneof(
    arbRunValue.map((v) => `workflowRunId == ${JSON.stringify(v)}`),
    fc.constantFrom("", "j1", "j2").map((v) =>
      `jobName == ${JSON.stringify(v)}`
    ),
    fc.constantFrom("", "s1", "s2").map((v) =>
      `stepName == ${JSON.stringify(v)}`
    ),
    fc.constantFrom("log", "out", "none").map((v) =>
      `name == ${JSON.stringify(v)}`
    ),
    fc.integer({ min: 0, max: 4 }).map((v) => `version == ${v}`),
    fc.constant("isLatest == false"),
  );
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          run: arbRunValue,
          job: fc.constantFrom("", "j1", "j2"),
          step: fc.constantFrom("", "s1", "s2"),
          name: fc.constantFrom("log", "out"),
          version: fc.integer({ min: 1, max: 4 }),
          latest: fc.boolean(),
        }),
        { maxLength: 20 },
      ),
      fc.array(arbConjunct, { minLength: 1, maxLength: 4 }),
      (rows, conjuncts) => {
        const catalog = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          catalog.markPopulated();
          rows.forEach((row, i) => {
            catalog.upsert({
              ...makeRow(row.version, row.step),
              is_latest: row.latest ? 1 : 0,
              is_step_latest: row.latest ? 1 : 0,
              model_id: `m${i}`,
              data_name: row.name,
              id: crypto.randomUUID(),
              workflow_run_id: row.run,
              job_name: row.job,
            });
          });
          const service = new DataQueryService(
            catalog,
            new FileSystemUnifiedDataRepository(dir, undefined, catalog),
          );
          const keys = (predicate: string) =>
            (service.querySync(predicate, { select: "modelId" }) as string[])
              .sort();
          const pushed = conjuncts.join(" && ");
          // `|| false` keeps each conjunct out of the pushdown
          const unpushed = conjuncts.map((c) => `(${c} || false)`).join(" && ");
          assertEquals(keys(pushed), keys(unpushed), pushed);
        } finally {
          catalog.close();
        }
      },
    ),
  );
});

Deno.test("property: an async query that yields after every row returns what querySync does", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-query-yield-prop-" });
  using _cleanup = {
    [Symbol.dispose]() {
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
  const arbConjunct = fc.oneof(
    fc.constantFrom("", "r1", "r2").map((v) =>
      `workflowRunId == ${JSON.stringify(v)}`
    ),
    fc.constantFrom("log", "out").map((v) => `name == ${JSON.stringify(v)}`),
    fc.integer({ min: 0, max: 4 }).map((v) => `version >= ${v}`),
    fc.constantFrom("j1", "j2").map((v) =>
      `(jobName == ${JSON.stringify(v)} || stepName == "s1")`
    ),
    fc.constant("isLatest == false"),
  );
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          run: fc.constantFrom("", "r1", "r2"),
          job: fc.constantFrom("", "j1", "j2"),
          step: fc.constantFrom("", "s1", "s2"),
          name: fc.constantFrom("log", "out"),
          version: fc.integer({ min: 1, max: 4 }),
          latest: fc.boolean(),
        }),
        { maxLength: 20 },
      ),
      fc.array(arbConjunct, { minLength: 1, maxLength: 3 }),
      fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
      async (rows, conjuncts, limit) => {
        const catalog = new CatalogStore(
          join(dir, `${crypto.randomUUID()}.db`),
        );
        try {
          catalog.markPopulated();
          rows.forEach((row, i) => {
            catalog.upsert({
              ...makeRow(row.version, row.step),
              is_latest: row.latest ? 1 : 0,
              is_step_latest: row.latest ? 1 : 0,
              model_id: `m${i}`,
              data_name: row.name,
              id: crypto.randomUUID(),
              workflow_run_id: row.run,
              job_name: row.job,
            });
          });
          const service = new DataQueryService(
            catalog,
            new FileSystemUnifiedDataRepository(dir, undefined, catalog),
            { matchSliceMs: 0 },
          );
          const predicate = conjuncts.join(" && ");
          const options = { select: "modelId", limit };
          assertEquals(
            await service.query(predicate, options),
            service.querySync(predicate, options),
            predicate,
          );
          assertEquals(catalog.snapshotConnections.open, 0);
        } finally {
          catalog.close();
        }
      },
    ),
    { numRuns: 60 },
  );
});
