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

import { assertEquals } from "@std/assert";
import { Workflow } from "../../domain/workflows/workflow.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import { fixtureWorkflow } from "./retention_fixture_test_helpers.ts";
import {
  effectiveRunRetentionOf,
  loadRunRetentionOverrides,
} from "./run_overrides.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function withOverride(name: string, garbageCollection: string): Workflow {
  return Workflow.fromData({
    ...fixtureWorkflow(name).toData(),
    garbageCollection,
  });
}

function repoOf(
  owned: Workflow[],
  extension: Workflow[],
): WorkflowRepository {
  return {
    findAll: () => Promise.resolve([...owned, ...extension]),
    scanOwned: () => Promise.resolve({ workflows: owned, unreadable: [] }),
    findOwnedByName: (name: string) =>
      Promise.resolve(owned.find((w) => w.name === name) ?? null),
  } as unknown as WorkflowRepository;
}

Deno.test("loadRunRetentionOverrides: reads the repository's own workflows, never an extension's", async () => {
  const own = withOverride("own", "14d");
  const pulled = withOverride("pulled", "1m");
  const overrides = await loadRunRetentionOverrides(repoOf([own], [pulled]));
  assertEquals(overrides.retentionMs(own.id), 14 * DAY_MS);
  assertEquals(overrides.retentionMs(pulled.id), undefined);
});

Deno.test("loadRunRetentionOverrides: no repository means no overrides", async () => {
  assertEquals((await loadRunRetentionOverrides(undefined)).isEmpty, true);
});

Deno.test("effectiveRunRetentionOf: a pulled extension's own value is not applied", async () => {
  const policy = RetentionPolicy.fromConfig({ workflowRuns: "30d" });
  const own = withOverride("own", "14d");
  const pulled = withOverride("pulled", "1m");
  const repo = repoOf([own], [pulled]);
  assertEquals(
    (await effectiveRunRetentionOf(repo, own, policy)).source,
    "workflow",
  );
  const inherited = await effectiveRunRetentionOf(repo, pulled, policy);
  assertEquals(inherited.source, "repo");
  assertEquals(inherited.duration, "30d");
});

Deno.test("loadRunRetentionOverrides: holds the runs of an unreadable definition whose ID its text names", async () => {
  const own = withOverride("own", "14d");
  const heldId = crypto.randomUUID();
  const overrides = await loadRunRetentionOverrides({
    findAll: () => Promise.resolve([own]),
    scanOwned: () =>
      Promise.resolve({
        workflows: [own],
        unreadable: [{ path: "workflows/workflow-broken.yaml", id: heldId }],
      }),
  } as unknown as WorkflowRepository);
  assertEquals(overrides.incomplete, false);
  assertEquals(overrides.cutoffFor(heldId, Date.now(), 30 * DAY_MS), undefined);
  assertEquals(overrides.isEmpty, false);
});

Deno.test("loadRunRetentionOverrides: an unreadable definition naming no ID leaves the overrides incomplete", async () => {
  const overrides = await loadRunRetentionOverrides({
    findAll: () => Promise.resolve([]),
    scanOwned: () =>
      Promise.resolve({
        workflows: [],
        unreadable: [{ path: "workflows/workflow-garbled.yaml" }],
      }),
  } as unknown as WorkflowRepository);
  assertEquals(overrides.incomplete, true);
  assertEquals(overrides.declaresAny, false);
});

Deno.test("loadRunRetentionOverrides: a copy sharing an override's ID with no value of its own inherits the repo value", async () => {
  const own = withOverride("own", "7d");
  const copy = Workflow.fromData({
    ...own.toData(),
    name: "own-copy",
    garbageCollection: undefined,
  });
  const overrides = await loadRunRetentionOverrides(repoOf([own, copy], []));
  const now = 100 * DAY_MS;
  assertEquals(
    overrides.cutoffFor(own.id, now, 30 * DAY_MS)?.getTime(),
    70 * DAY_MS,
  );
});
