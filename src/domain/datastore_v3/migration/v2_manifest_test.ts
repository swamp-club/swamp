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

import { assertEquals, assertThrows } from "@std/assert";
import fc from "fast-check";
import {
  classifyV2Path,
  classifyV2RootName,
  excludeOrphanRunSnapshots,
  V2_EXCLUSION_REASONS,
  V2_MOVED_KINDS,
  V2Manifest,
  type V2ManifestEntry,
  type V2MovedKind,
} from "./v2_manifest.ts";

const MODEL = "0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a11";
const FP = { size: 1, mtimeMs: 1, ctimeMs: 1, ino: 1 };

function kindOf(path: string): string {
  const c = classifyV2Path(path);
  return "moved" in c ? c.moved.kind : `excluded:${c.excluded.reason}`;
}

Deno.test("classifyV2Path: data versions, latest markers and floors under a type with slashes", () => {
  const base = `data/@swamp/aws/ec2/${MODEL}/vpc`;
  assertEquals(kindOf(`${base}/3/raw`), "data_raw");
  assertEquals(kindOf(`${base}/3/metadata.yaml`), "data_metadata");
  assertEquals(kindOf(`${base}/latest`), "data_latest");
  assertEquals(
    kindOf(`data/@swamp/aws/ec2/${MODEL}/vpc..version-floor`),
    "excluded:version_floor",
  );
  assertEquals(classifyV2Path(`${base}/3/raw`).data, {
    type: "@swamp/aws/ec2",
    modelId: MODEL,
    name: "vpc",
    version: 3,
  });
  assertEquals(kindOf(`${base}/03/raw`), "excluded:unrecognised");
  assertEquals(kindOf(`${base}/1x/raw`), "excluded:unrecognised");
  assertEquals(kindOf(`data/@swamp/aws/ec2/${MODEL}/.lock`), "excluded:lock");
});

Deno.test("classifyV2Path: what a migration never moves is excluded with its reason", () => {
  assertEquals(kindOf("data/_catalog.db"), "excluded:catalog");
  assertEquals(kindOf("data/_catalog.db-wal"), "excluded:catalog");
  assertEquals(kindOf(".catalog-writers/abc"), "excluded:catalog_writers");
  assertEquals(kindOf(".datastore.lock"), "excluded:lock");
  assertEquals(kindOf("workflow-run-claims/r1/.lock"), "excluded:lock");
  assertEquals(kindOf("logs/x.log"), "excluded:stream_directory");
  assertEquals(kindOf("audit/2026.jsonl"), "excluded:stream_directory");
  assertEquals(kindOf("secrets/k"), "excluded:always_local");
  assertEquals(kindOf("vault-bundles/b"), "excluded:always_local");
  assertEquals(
    kindOf(`data/t/${MODEL}/n/.0b6c4bb4.tmp`),
    "excluded:temp",
  );
  assertEquals(
    kindOf(`outputs/t/run/${MODEL}-2026-12-03T10-00-00-000Z.log`),
    "excluded:run_log",
  );
  assertEquals(kindOf("mystery/file"), "excluded:unrecognised");
});

Deno.test("classifyV2Path: outputs, runs, evaluated records, auto-definitions and the config tier", () => {
  assertEquals(
    kindOf(`outputs/@swamp/aws/ec2/run/${MODEL}-2026-12-03T10-00-00-000Z.yaml`),
    "output",
  );
  assertEquals(kindOf("workflow-runs/wf/workflow-run-r1.yaml"), "run_record");
  assertEquals(kindOf("workflow-runs/wf/starts/r1/abc.yaml"), "run_start");
  assertEquals(
    kindOf("workflows-evaluated/runs/r1/evaluated-workflow.yaml"),
    "run_snapshot",
  );
  assertEquals(
    kindOf("workflows-evaluated/workflow-deploy.yaml"),
    "workflow_evaluated",
  );
  assertEquals(
    kindOf("definitions-evaluated/@swamp/aws/ec2/vpc.yaml"),
    "definition_evaluated",
  );
  assertEquals(kindOf("auto-definitions/t/x.yaml"), "auto_definition");
  assertEquals(kindOf("config/models/t/vpc.yaml"), "config_definition");
  assertEquals(
    kindOf("config/workflows/workflow-deploy.yaml"),
    "config_workflow",
  );
  assertEquals(kindOf("config/vaults/local/v.yaml"), "config_vault");
  assertEquals(kindOf("config/upstream_extensions.json"), "lockfile");
});

function entry(path: string, overrides: Partial<V2ManifestEntry> = {}) {
  const c = classifyV2Path(path);
  return {
    path,
    ...("moved" in c
      ? { moved: { kind: c.moved.kind, key: path } }
      : { excluded: c.excluded }),
    fingerprint: FP,
    ...overrides,
  } as V2ManifestEntry;
}

Deno.test("V2Manifest: counts every entry once, by kind and reason, and flags what refuses", () => {
  const m = V2Manifest.fromEntries([
    entry(`data/t/${MODEL}/n/1/raw`),
    entry(`data/t/${MODEL}/n/1/metadata.yaml`),
    entry("data/_catalog.db"),
    entry("mystery"),
  ]);
  const counts = m.counts();
  assertEquals(counts.moved.data_raw, 1);
  assertEquals(counts.moved.data_metadata, 1);
  assertEquals(counts.excluded.catalog, 1);
  assertEquals(counts.excluded.unrecognised, 1);
  assertEquals(
    Object.values(counts.moved).reduce((a, b) => a + b, 0) +
      Object.values(counts.excluded).reduce((a, b) => a + b, 0),
    m.size,
  );
  assertEquals(m.refusals().map((e) => e.path), ["mystery"]);
});

Deno.test("V2Manifest: refuses a duplicate path, an absolute or escaping path, and an entry both or neither moved and excluded", () => {
  assertThrows(() => V2Manifest.fromEntries([entry("a/b"), entry("a/b")]));
  assertThrows(() => V2Manifest.fromEntries([entry("/abs")]));
  assertThrows(() => V2Manifest.fromEntries([entry("a/../b")]));
  assertThrows(() =>
    V2Manifest.fromEntries([{ path: "x", fingerprint: FP } as V2ManifestEntry])
  );
});

const pathArb = fc.constantFrom(
  `data/t/${MODEL}/a/1/raw`,
  `data/t/${MODEL}/a/1/metadata.yaml`,
  `data/t/${MODEL}/a/2/raw`,
  `data/t/${MODEL}/a/latest`,
  "workflow-runs/wf/workflow-run-r1.yaml",
  "config/models/t/vpc.yaml",
  "logs/x",
);
const fpArb = fc.record({
  size: fc.nat(1000),
  mtimeMs: fc.nat(1000),
  ctimeMs: fc.nat(1000),
  ino: fc.nat(5),
});
const manifestArb = fc.uniqueArray(
  fc.tuple(pathArb, fpArb),
  { selector: ([p]) => p, maxLength: 7 },
).map((pairs) =>
  V2Manifest.fromEntries(pairs.map(([p, fp]) => entry(p, { fingerprint: fp })))
);

Deno.test("V2Manifest: round-trips through JSON and is unchanged by entry order", () => {
  fc.assert(
    fc.property(manifestArb, (m) => {
      const again = V2Manifest.fromJSON(JSON.parse(JSON.stringify(m)));
      assertEquals(again.entries(), m.entries());
      const reversed = V2Manifest.fromEntries([...m.entries()].reverse());
      assertEquals(reversed.entries(), m.entries());
    }),
  );
});

Deno.test("V2Manifest.delta: a manifest has no delta with itself, and every path differing between two lands in exactly one bucket", () => {
  fc.assert(
    fc.property(manifestArb, manifestArb, (a, b) => {
      const self = a.delta(a);
      assertEquals([self.added, self.changed, self.removed], [[], [], []]);
      const d = a.delta(b);
      const all = [...d.added, ...d.changed, ...d.removed];
      assertEquals(new Set(all).size, all.length);
      for (const path of d.added) assertEquals(a.get(path), undefined);
      for (const path of d.removed) assertEquals(b.get(path), undefined);
      for (const e of b.entries()) {
        const before = a.get(e.path);
        if (
          before !== undefined &&
          JSON.stringify(before.fingerprint) !== JSON.stringify(e.fingerprint)
        ) {
          assertEquals(d.changed.includes(e.path), true);
        }
      }
    }),
  );
});

Deno.test("V2Manifest: every kind and reason is countable", () => {
  const counts = V2Manifest.fromEntries([]).counts();
  assertEquals(Object.keys(counts.moved).sort(), [...V2_MOVED_KINDS].sort());
  assertEquals(
    Object.keys(counts.excluded).sort(),
    [...V2_EXCLUSION_REASONS].sort(),
  );
});

Deno.test("classifyV2RootName: names a production store holds are walked or left in place, never refused", () => {
  const walked = ["data", "outputs"];
  const cases: Record<string, string> = {
    "_output_summaries": "catalog",
    ".swamp-health-check-6d7669b7-1099-438a-a722-8bc26d5dc25c": "temp",
    "retention-last-attempt.json": "always_local",
    "serve.pid": "always_local",
    "serve.pid.json": "always_local",
    "datastore-bundles": "always_local",
  };
  for (const [name, reason] of Object.entries(cases)) {
    const entry = classifyV2RootName(name, walked);
    assertEquals(
      entry?.kind === "excluded" ? entry.reason : entry?.kind,
      reason,
      name,
    );
  }
  for (const name of ["workflow-run-claims", "server-token-locks"]) {
    assertEquals(classifyV2RootName(name, walked)?.kind, "walked", name);
  }
  const claim = classifyV2Path("workflow-run-claims/r1/.lock");
  assertEquals("excluded" in claim ? claim.excluded.reason : undefined, "lock");
  assertEquals(classifyV2RootName("constructor", walked), undefined);
  assertEquals(classifyV2RootName("something-new", walked), undefined);
});

Deno.test("classifyV2Path: a control-plane key the carry rule keeps behind, a dead serve's active runs or a datastore's own records, is left in place; tokens and approvals move", () => {
  for (
    const path of [
      "_control/active-runs/run-1",
      "_control/writer/lease",
      "_control/replica/identity",
      "_control/datastore-format",
    ]
  ) {
    assertEquals("excluded" in classifyV2Path(path), true, path);
  }
  for (
    const path of [
      "_control/token-secrets/encryption-key",
      "_control/approvals/run-1.json",
      "_control/waits/w-1",
    ]
  ) {
    assertEquals("moved" in classifyV2Path(path), true, path);
  }
});

Deno.test("excludeOrphanRunSnapshots: a run snapshot no run record names is excluded with its run id; one whose run recorded moves", () => {
  const fp = { size: 1, mtimeMs: 0 };
  const entry = (path: string, kind: V2MovedKind): V2ManifestEntry => ({
    path,
    moved: { kind, partition: "p", key: path },
    fingerprint: fp,
    sha256: "a".repeat(64),
  });
  const [recorded, orphan, record] = excludeOrphanRunSnapshots([
    entry(
      "workflows-evaluated/runs/run-1/evaluated-workflow.yaml",
      "run_snapshot",
    ),
    entry(
      "workflows-evaluated/runs/run-2/evaluated-workflow.yaml",
      "run_snapshot",
    ),
    entry("workflow-runs/wf/workflow-run-run-1.yaml", "run_record"),
  ]);
  assertEquals(recorded.moved?.kind, "run_snapshot");
  assertEquals(record.moved?.kind, "run_record");
  assertEquals(orphan.moved, undefined);
  assertEquals(orphan.excluded?.reason, "orphan_run_snapshot");
  assertEquals(orphan.excluded?.detail?.includes("run-2"), true);
});
