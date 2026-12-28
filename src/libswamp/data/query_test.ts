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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { collect } from "../testing.ts";
import { UserError } from "../../domain/errors.ts";
import { ResourceTooLargeToLoadError } from "../../domain/data/resource_load_guard.ts";
import { createLibSwampContext } from "../context.ts";
import {
  dataQuery,
  type DataQueryDeps,
  type DataQueryEvent,
  requireSingleResult,
} from "./query.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import {
  assertTypeChecks,
  type SpecNameFallback,
} from "../../domain/data/query_predicate.ts";
import { createQueryEnvironment } from "../../domain/data/data_query_service.ts";
import {
  decodeQueryCursor,
  encodeQueryCursor,
  MAX_QUERY_RESULTS,
  type QueryCursorPosition,
} from "../../domain/data/query_sort.ts";

function makeRecord(overrides: Partial<DataRecord> = {}): DataRecord {
  return {
    id: crypto.randomUUID(),
    name: "my-data",
    version: 1,
    isLatest: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    namespace: "",
    attributes: {},
    tags: { type: "resource" },
    modelName: "my-model",
    modelId: crypto.randomUUID(),
    modelType: "aws/s3-bucket",
    specName: "bucket",
    dataType: "resource",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    lifecycle: "active",
    ownerType: "model-method",
    streaming: false,
    size: 10,
    content: {},
    path: "",
    ownerRef: "",
    workflowRunId: "",
    workflowName: "",
    jobName: "",
    stepName: "",
    source: "",
    ...overrides,
  };
}

function completedOf(events: DataQueryEvent[]) {
  const last = events[events.length - 1];
  assertEquals(last.kind, "completed");
  return (last as Extract<DataQueryEvent, { kind: "completed" }>).data;
}

Deno.test("dataQuery: yields resolving, match per record, and completed for an unprojected query", async () => {
  const records = [makeRecord({ name: "a" }), makeRecord({ name: "b" })];
  const deps: DataQueryDeps = {
    query: () => Promise.resolve(records),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "data.name != ''" }),
  );

  assertEquals(events.length, 4);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1], { kind: "match", record: records[0] });
  assertEquals(events[2], { kind: "match", record: records[1] });

  const data = completedOf(events);
  assertEquals(data.predicate, "data.name != ''");
  assertEquals(data.select, undefined);
  assertEquals(data.results, records);
  assertEquals(data.projected, undefined);
  assertEquals(data.total, 2);
  assertEquals(data.limited, false);
});

Deno.test("dataQuery: forwards predicate, limit, and select to the repository query", async () => {
  const calls: Array<{
    predicate: string;
    options?: { limit?: number; select?: string };
  }> = [];
  const deps: DataQueryDeps = {
    query: (predicate, options) => {
      calls.push({ predicate, options });
      return Promise.resolve([]);
    },
  };

  await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "data.version > 1",
      select: "data.name",
      limit: 7,
    }),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].predicate, "data.version > 1");
  assertEquals(calls[0].options?.limit, 7);
  assertEquals(calls[0].options?.select, "data.name");
});

Deno.test("dataQuery: limited is true when result count reaches the limit", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([makeRecord(), makeRecord()]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      limit: 2,
    }),
  );

  const data = completedOf(events);
  assertEquals(data.total, 2);
  assertEquals(data.limited, true);
});

Deno.test("dataQuery: limited is false when results are fewer than the limit", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([makeRecord()]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      limit: 5,
    }),
  );

  const data = completedOf(events);
  assertEquals(data.total, 1);
  assertEquals(data.limited, false);
});

Deno.test("dataQuery: limited is false when no limit is supplied", async () => {
  const deps: DataQueryDeps = {
    query: (_predicate, options) => {
      assertEquals(options?.limit, undefined);
      return Promise.resolve([makeRecord(), makeRecord(), makeRecord()]);
    },
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "true" }),
  );

  const data = completedOf(events);
  assertEquals(data.total, 3);
  assertEquals(data.limited, false);
});

Deno.test("dataQuery: classifies scalar projection and yields projected_match per value", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve(["a", "b", "c"]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      select: "data.name",
    }),
  );

  assertEquals(events.length, 5);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1], { kind: "projected_match", value: "a" });
  assertEquals(events[2], { kind: "projected_match", value: "b" });
  assertEquals(events[3], { kind: "projected_match", value: "c" });

  const data = completedOf(events);
  assertEquals(data.select, "data.name");
  assertEquals(data.results, []);
  assertEquals(data.projected, { shape: "scalar", values: ["a", "b", "c"] });
  assertEquals(data.total, 3);
});

Deno.test("dataQuery: classifies map projection with columns from the first non-null value", async () => {
  const deps: DataQueryDeps = {
    query: () =>
      Promise.resolve([
        null,
        { name: "a", version: 1 },
        { name: "b", version: 2 },
      ]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      select: "{name: data.name, version: data.version}",
    }),
  );

  const data = completedOf(events);
  assertEquals(data.projected, {
    shape: "map",
    columns: ["name", "version"],
    // Null projections (failed on a record) render as empty rows.
    rows: [{}, { name: "a", version: 1 }, { name: "b", version: 2 }],
  });
  assertEquals(data.total, 3);
});

Deno.test("dataQuery: classifies list projection from array values", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([["a", 1], ["b", 2]]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      select: "[data.name, data.version]",
    }),
  );

  const data = completedOf(events);
  assertEquals(data.projected, {
    shape: "list",
    rows: [["a", 1], ["b", 2]],
  });
});

Deno.test("dataQuery: all-null projection falls back to scalar shape", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([null, null]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      select: "data.missing",
    }),
  );

  const data = completedOf(events);
  assertEquals(data.projected, { shape: "scalar", values: [null, null] });
  assertEquals(data.total, 2);
});

Deno.test("dataQuery: empty projected results complete with scalar shape and no matches", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "false",
      select: "data.name",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });

  const data = completedOf(events);
  assertEquals(data.projected, { shape: "scalar", values: [] });
  assertEquals(data.total, 0);
  assertEquals(data.limited, false);
});

Deno.test("dataQuery: yields QUERY_FAILED error when the repository query throws", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.reject(new Error("predicate parse error")),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "!!!" }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "resolving" });
  assertEquals(events[1], {
    kind: "error",
    error: { code: "QUERY_FAILED", message: "predicate parse error" },
  });
});

Deno.test("dataQuery: a predicate that fails its type check is a QUERY_FAILED error naming the reason", async () => {
  const deps: DataQueryDeps = {
    query: (predicate) => {
      assertTypeChecks(createQueryEnvironment(), predicate, "query predicate");
      return Promise.resolve([]);
    },
  };
  for (
    const [predicate, reason] of [
      ['name != "" && nosuchfn() == 1', "'nosuchfn()'"],
      ["name == 5", "string == int"],
      ["1/0", "division by zero"],
    ]
  ) {
    const events = await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, { predicate }),
    );

    const last = events[events.length - 1];
    assertEquals(last.kind, "error", predicate);
    const { error } = last as Extract<DataQueryEvent, { kind: "error" }>;
    assertEquals(error.code, "QUERY_FAILED", predicate);
    assertStringIncludes(error.message, "Invalid query predicate");
    assertStringIncludes(error.message, reason);
  }
});

Deno.test("dataQuery: an unreadable record's error keeps its code (swamp-club#3617)", async () => {
  const deps: DataQueryDeps = {
    query: () =>
      Promise.reject(
        new UserError("record unreadable", "datastore_v3_record_unreadable"),
      ),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "true" }),
  );

  assertEquals(events[1], {
    kind: "error",
    error: {
      code: "datastore_v3_record_unreadable",
      message: "record unreadable",
    },
  });
});

Deno.test("dataQuery: a record the load guard refuses keeps the guard's code", async () => {
  const refusal = new ResourceTooLargeToLoadError(
    { modelType: "m", modelName: "m", dataName: "d", version: 1 },
    1_000_000_000,
  );
  const deps: DataQueryDeps = { query: () => Promise.reject(refusal) };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "true" }),
  );

  assertEquals(events[1], {
    kind: "error",
    error: { code: "resource_too_large_to_load", message: refusal.message },
  });
});

Deno.test("dataQuery: a record too large to load keeps its code", async () => {
  const deps: DataQueryDeps = {
    query: () =>
      Promise.reject(
        new UserError(
          "Data m/d version 1 is too big",
          "data_content_too_large",
        ),
      ),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "true" }),
  );

  assertEquals(events[1], {
    kind: "error",
    error: {
      code: "data_content_too_large",
      message: "Data m/d version 1 is too big",
    },
  });
});

Deno.test("dataQuery: stringifies non-Error throws in the error event", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.reject("catastrophe"),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, { predicate: "true" }),
  );

  const last = events[events.length - 1];
  assertEquals(last, {
    kind: "error",
    error: { code: "QUERY_FAILED", message: "catastrophe" },
  });
});

Deno.test("dataQuery: single mode queries without a limit and completes on one match", async () => {
  const record = makeRecord({ name: "only" });
  const limits: Array<number | undefined> = [];
  const deps: DataQueryDeps = {
    query: (_predicate, options) => {
      limits.push(options?.limit);
      return Promise.resolve([record]);
    },
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: 'name == "only"',
      single: true,
    }),
  );

  assertEquals(limits, [undefined]);
  const data = completedOf(events);
  assertEquals(data.results, [record]);
  assertEquals(data.total, 1);
});

Deno.test("dataQuery: single mode yields QUERY_NO_MATCH when nothing matches", async () => {
  const deps: DataQueryDeps = { query: () => Promise.resolve([]) };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: 'name == "missing"',
      single: true,
    }),
  );

  assertEquals(events.length, 2);
  const last = events[1] as Extract<DataQueryEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "QUERY_NO_MATCH");
});

Deno.test("dataQuery: single mode yields QUERY_MULTIPLE_MATCHES without emitting matches", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([makeRecord(), makeRecord()]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: 'modelName == "my-model"',
      single: true,
    }),
  );

  assertEquals(events.map((e) => e.kind), ["resolving", "error"]);
  const last = events[1] as Extract<DataQueryEvent, { kind: "error" }>;
  assertEquals(last.error.code, "QUERY_MULTIPLE_MATCHES");
});

Deno.test("dataQuery: single mode completes with the one projected value", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([{ status: "ok" }]),
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      select: "attributes",
      single: true,
    }),
  );

  const data = completedOf(events);
  assertEquals(data.projected, {
    shape: "map",
    columns: ["status"],
    rows: [{ status: "ok" }],
  });
});

Deno.test("dataQuery: single mode with a limit yields validation_failed without querying", async () => {
  let queried = false;
  const deps: DataQueryDeps = {
    query: () => {
      queried = true;
      return Promise.resolve([]);
    },
  };

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      single: true,
      limit: 5,
    }),
  );

  assertEquals(queried, false);
  const last = events[events.length - 1] as Extract<
    DataQueryEvent,
    { kind: "error" }
  >;
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("requireSingleResult: accepts exactly one match", () => {
  assertEquals(requireSingleResult({ predicate: "true", total: 1 }), undefined);
});

Deno.test("requireSingleResult: names the predicate when nothing matched", () => {
  const error = requireSingleResult({ predicate: 'name == "x"', total: 0 });
  assertEquals(error?.code, "QUERY_NO_MATCH");
  assertStringIncludes(error?.message ?? "", '\n  name == "x"\n');
  assertStringIncludes(error?.message ?? "", "latest version");
});

Deno.test("requireSingleResult: rejects several matches", () => {
  const error = requireSingleResult({ predicate: 'name == "x"', total: 2 });
  assertEquals(error?.code, "QUERY_MULTIPLE_MATCHES");
  assertStringIncludes(error?.message ?? "", "More than one");
  assertStringIncludes(error?.message ?? "", '\n  name == "x"\n');
  assertStringIncludes(error?.message ?? "", "without --single");
});

Deno.test("requireSingleResult: treats a missing count as no match", () => {
  const error = requireSingleResult(
    { predicate: "true" } as unknown as { predicate: string; total: number },
  );
  assertEquals(error?.code, "QUERY_NO_MATCH");
});

function fallbackDeps(
  answers: Record<string, unknown[] | Error>,
  calls: Array<{ predicate: string; options?: unknown }> = [],
): DataQueryDeps {
  return {
    query: (predicate, options) => {
      calls.push({ predicate, options });
      const answer = answers[predicate] ?? [];
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer);
    },
    specNameFallback: (predicate) => FALLBACKS[predicate] ?? null,
  };
}

const FALLBACKS: Record<string, SpecNameFallback> = {
  'name == "classification"': {
    specNamePredicate: 'specName == "classification"',
    namePredicate: 'name == "classification"',
    droppedConjuncts: false,
  },
  'name == "result" && tags.env == "prod"': {
    specNamePredicate: 'specName == "result"',
    namePredicate: 'name == "result"',
    droppedConjuncts: true,
  },
};

Deno.test("dataQuery: empty result whose spec-name fallback matches carries a hint", async () => {
  const calls: Array<{ predicate: string; options?: unknown }> = [];
  const include = (_record: DataRecord) => Promise.resolve(true);
  const deps = fallbackDeps(
    { 'specName == "classification"': [makeRecord()] },
    calls,
  );

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "classification"',
        include,
      }),
    ),
  );

  assertEquals(data.total, 0);
  assertEquals(data.specNameHint, {
    suggestedPredicate: 'specName == "classification"',
    otherFiltersDropped: false,
  });
  // The probe reads at most one record, through the caller's include filter.
  assertEquals(calls[1], {
    predicate: 'specName == "classification"',
    options: { limit: 1, include },
  });
});

Deno.test("dataQuery: projected empty result also carries the hint", async () => {
  const deps = fallbackDeps({ 'specName == "classification"': ["x"] });

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "classification"',
        select: "name",
      }),
    ),
  );

  assertEquals(
    data.specNameHint?.suggestedPredicate,
    'specName == "classification"',
  );
});

Deno.test("dataQuery: no hint when the fallback matches nothing", async () => {
  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), fallbackDeps({}), {
        predicate: 'name == "classification"',
      }),
    ),
  );

  assertEquals("specNameHint" in data, false);
});

Deno.test("dataQuery: no probe when the query matched", async () => {
  const calls: Array<{ predicate: string; options?: unknown }> = [];
  const deps = fallbackDeps(
    { 'name == "classification"': [makeRecord()] },
    calls,
  );

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "classification"',
      }),
    ),
  );

  assertEquals(calls.length, 1);
  assertEquals(data.specNameHint, undefined);
});

Deno.test("dataQuery: a failed probe omits the hint without failing the query", async () => {
  const deps = fallbackDeps({
    'specName == "classification"': new Error("catalog unavailable"),
  });

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: 'name == "classification"',
    }),
  );

  const data = completedOf(events);
  assertEquals(data.total, 0);
  assertEquals(data.specNameHint, undefined);
});

Deno.test("dataQuery: no hint when a dropped condition, not the name, excluded the data", async () => {
  // Data named "result" (spec "result") exists, but not with tags.env prod.
  const deps = fallbackDeps({
    'name == "result"': [makeRecord({ name: "result" })],
    'specName == "result"': [makeRecord({ name: "result" })],
  });

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "result" && tags.env == "prod"',
      }),
    ),
  );

  assertEquals(data.specNameHint, undefined);
});

Deno.test("dataQuery: a hint after dropped conditions says they were not carried over", async () => {
  const calls: Array<{ predicate: string; options?: unknown }> = [];
  const deps = fallbackDeps(
    { 'specName == "result"': [makeRecord({ name: "result-main" })] },
    calls,
  );

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "result" && tags.env == "prod"',
      }),
    ),
  );

  assertEquals(data.specNameHint, {
    suggestedPredicate: 'specName == "result"',
    otherFiltersDropped: true,
  });
  assertEquals(calls.map((c) => c.predicate), [
    'name == "result" && tags.env == "prod"',
    'name == "result"',
    'specName == "result"',
  ]);
});

Deno.test("dataQuery: no probe with a zero limit", async () => {
  const calls: Array<{ predicate: string; options?: unknown }> = [];
  const deps = fallbackDeps(
    { 'specName == "classification"': [makeRecord()] },
    calls,
  );

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "classification"',
        limit: 0,
      }),
    ),
  );

  assertEquals(calls.length, 1);
  assertEquals(data.specNameHint, undefined);
});

Deno.test("dataQuery: a throwing spec-name fallback omits the hint without failing the query", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([]),
    specNameFallback: () => {
      throw new Error("parser unavailable");
    },
  };

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "classification"',
      }),
    ),
  );

  assertEquals(data.total, 0);
  assertEquals(data.specNameHint, undefined);
});

Deno.test("dataQuery: single mode carries the spec-name hint into the no-match error", async () => {
  const deps = fallbackDeps({ 'specName == "classification"': [makeRecord()] });

  const events = await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: 'name == "classification"',
      single: true,
    }),
  );

  const last = events.at(-1) as Extract<DataQueryEvent, { kind: "error" }>;
  assertEquals(last.error.code, "QUERY_NO_MATCH");
  assertStringIncludes(
    last.error.message,
    "data with that spec name exists. Match it with:\n" +
      '  specName == "classification"',
  );
});

Deno.test("requireSingleResult: notes dropped conditions in the spec-name hint", () => {
  const error = requireSingleResult({
    predicate: 'name == "x" && size > 1',
    total: 0,
    specNameHint: {
      suggestedPredicate: 'specName == "x"',
      otherFiltersDropped: true,
    },
  });
  assertStringIncludes(error?.message ?? "", '  specName == "x"');
  assertStringIncludes(
    error?.message ?? "",
    "(some conditions from your query were not carried over)",
  );
});

Deno.test("requireSingleResult: no hint text without a hint", () => {
  const error = requireSingleResult({ predicate: 'name == "x"', total: 0 });
  assertEquals(error?.message.includes("spec name"), false);
});

function errorOf(events: DataQueryEvent[]) {
  const last = events[events.length - 1];
  assertEquals(last.kind, "error");
  return (last as Extract<DataQueryEvent, { kind: "error" }>).error;
}

const lastRow: QueryCursorPosition = {
  key: "2026-10-30",
  id: ["", "t", "m", "b", 1],
};

Deno.test("dataQuery: a sorted page that fills its limit returns a cursor for the next (swamp-club#4177)", async () => {
  const calls: Parameters<NonNullable<DataQueryDeps["queryPage"]>>[1][] = [];
  const deps: DataQueryDeps = {
    query: () => Promise.reject(new Error("unsorted path")),
    queryPage: (_pred, opts) => {
      calls.push(opts);
      return Promise.resolve({
        results: [makeRecord({ name: "a" }), makeRecord({ name: "b" })],
        last: lastRow,
      });
    },
  };
  const sort = { field: "tags.startedAt", direction: "desc" };

  const first = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: "true",
        limit: 2,
        sort,
      }),
    ),
  );
  assertEquals(first.limited, true);
  const cursor = first.nextCursor!;
  assertEquals(
    decodeQueryCursor(cursor, { field: "tags.startedAt", direction: "desc" }),
    lastRow,
  );

  const second = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: "true",
        limit: 3,
        sort,
        cursor,
      }),
    ),
  );
  assertEquals(second.limited, false);
  assertEquals(second.nextCursor, undefined);
  assertEquals(calls[1].after, lastRow);
  assertEquals(calls[1].sort, { field: "tags.startedAt", direction: "desc" });
});

Deno.test("dataQuery: a sorted query with no limit is capped at MAX_QUERY_RESULTS (swamp-club#4177)", async () => {
  let limit: number | undefined;
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([]),
    queryPage: (_pred, opts) => {
      limit = opts.limit;
      return Promise.resolve({ results: [] });
    },
  };
  await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), deps, {
      predicate: "true",
      sort: { field: "createdAt", direction: "asc" },
    }),
  );
  assertEquals(limit, MAX_QUERY_RESULTS);
});

Deno.test("dataQuery: a projected sorted page carries the cursor too (swamp-club#4177)", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([]),
    queryPage: () => Promise.resolve({ results: ["a"], last: lastRow }),
  };
  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: "true",
        select: "name",
        limit: 1,
        sort: { field: "createdAt", direction: "desc" },
      }),
    ),
  );
  assertEquals(data.projected, { shape: "scalar", values: ["a"] });
  assertEquals(typeof data.nextCursor, "string");
});

Deno.test("dataQuery: refuses a cursor without a sort, a sort with single, a bad sort or cursor (swamp-club#4177)", async () => {
  const deps: DataQueryDeps = {
    query: () => Promise.resolve([]),
    queryPage: () => Promise.resolve({ results: [] }),
  };
  const sort = { field: "createdAt", direction: "desc" };
  const cases: [Parameters<typeof dataQuery>[2], string][] = [
    [{ predicate: "true", cursor: "abc" }, "needs the sort"],
    [{ predicate: "true", single: true, sort }, "single-result"],
    [
      { predicate: "true", sort: { field: "name", direction: "asc" } },
      "sort by",
    ],
    [{ predicate: "true", sort, cursor: "!!" }, "Invalid query cursor"],
    [
      {
        predicate: "true",
        sort,
        cursor: encodeQueryCursor(
          { field: "createdAt", direction: "asc" },
          lastRow,
        ),
      },
      "sorted by createdAt:asc",
    ],
  ];
  for (const [input, message] of cases) {
    const error = errorOf(
      await collect<DataQueryEvent>(
        dataQuery(createLibSwampContext(), deps, input),
      ),
    );
    assertEquals(error.code, "validation_failed");
    assertStringIncludes(error.message, message);
  }
  const unsupported = errorOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), { query: deps.query }, {
        predicate: "true",
        sort,
      }),
    ),
  );
  assertStringIncludes(unsupported.message, "not supported here");
});

Deno.test("dataQuery: an empty page after a cursor offers no spec-name hint (swamp-club#4177)", async () => {
  let probes = 0;
  const deps: DataQueryDeps = {
    query: () => {
      probes++;
      return Promise.resolve([makeRecord()]);
    },
    queryPage: () => Promise.resolve({ results: [] }),
    specNameFallback: (): SpecNameFallback => ({
      namePredicate: 'name == "x"',
      specNamePredicate: 'specName == "x"',
      droppedConjuncts: false,
    }),
  };
  const sort = { field: "createdAt", direction: "desc" as const };
  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "x"',
        sort,
        cursor: encodeQueryCursor(sort, lastRow),
      }),
    ),
  );
  assertEquals(data.specNameHint, undefined);
  assertEquals(probes, 0);
});

Deno.test("dataQuery: passes the --limit remedy on both the paged and unpaged reads, not on the spec-name probe", async () => {
  const queried: { remedy: string | undefined; limit: number | undefined }[] =
    [];
  const paged: (string | undefined)[] = [];
  const query: DataQueryDeps["query"] = (_pred, opts) => {
    queried.push({ remedy: opts?.pageRemedy, limit: opts?.limit });
    return Promise.resolve([]);
  };
  const specNameFallback = () =>
    ({ predicate: "true", specName: "x" }) as never;

  await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), { query, specNameFallback }, {
      predicate: "true",
    }),
  );
  await collect<DataQueryEvent>(
    dataQuery(createLibSwampContext(), {
      query,
      queryPage: (_pred, opts) => {
        paged.push(opts.pageRemedy);
        return Promise.resolve({ results: [makeRecord({ name: "a" })] });
      },
      specNameFallback,
    }, {
      predicate: "true",
      limit: 5,
      sort: { field: "tags.startedAt", direction: "desc" },
    }),
  );

  assertStringIncludes(queried[0].remedy ?? "", "smaller limit (--limit");
  assertEquals(paged.length, 1);
  assertStringIncludes(paged[0] ?? "", "smaller limit (--limit");
  for (const probe of queried.slice(1)) {
    assertEquals(probe.remedy, undefined);
  }
});

Deno.test("dataQuery: an unsorted query reads through queryPage and reports its spec collisions as one warning", async () => {
  const records = [
    makeRecord({ name: "run-1", specName: "run", modelName: "workers-a" }),
    makeRecord({ name: "run-1", specName: "host", modelName: "workers-b" }),
  ];
  const deps: DataQueryDeps = {
    query: () => Promise.reject(new Error("query should not be called")),
    queryPage: (_pred, opts) => {
      assertEquals(opts.sort, undefined);
      return Promise.resolve({
        results: records,
        specCollisions: [{
          name: "run-1",
          specs: [
            { specName: "host", modelNames: ["workers-b"] },
            { specName: "run", modelNames: ["workers-a"] },
          ],
        }],
      });
    },
  };

  const data = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, {
        predicate: 'name == "run-1"',
      }),
    ),
  );

  assertEquals(data.results, records);
  assertEquals(data.warnings?.length, 1);
  assertStringIncludes(data.warnings![0], '"run-1" has specs "host"');
  assertStringIncludes(data.warnings![0], 'specName == "host"');
});

Deno.test("dataQuery: a projected query carries the warning too, and none without collisions", async () => {
  const collision = {
    name: "run-1",
    specs: [
      { specName: "host", modelNames: ["b"] },
      { specName: "run", modelNames: ["a"] },
    ],
  };
  const projected = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), {
        query: () => Promise.resolve([]),
        queryPage: () =>
          Promise.resolve({
            results: ["x", "y"],
            specCollisions: [collision],
          }),
      }, { predicate: 'name == "run-1"', select: "attributes.status" }),
    ),
  );
  assertEquals(projected.projected?.shape, "scalar");
  assertEquals(projected.warnings?.length, 1);

  const clean = completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), {
        query: () => Promise.resolve([]),
        queryPage: () => Promise.resolve({ results: [makeRecord()] }),
      }, { predicate: 'name == "my-data"' }),
    ),
  );
  assertEquals("warnings" in clean, false);
});

Deno.test("dataQuery: an empty workflow run query executes once", async () => {
  const calls: string[] = [];
  const predicate = 'workflowRunId == "old"';
  const deps: DataQueryDeps = {
    query: (expr) => {
      calls.push(expr);
      return Promise.resolve([]);
    },
  };
  completedOf(
    await collect<DataQueryEvent>(
      dataQuery(createLibSwampContext(), deps, { predicate }),
    ),
  );
  assertEquals(calls, [predicate]);
});
