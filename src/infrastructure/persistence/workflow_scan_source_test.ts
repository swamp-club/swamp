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
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  MAX_WORKFLOW_ALIAS_NODES,
} from "./definition_scan_source.ts";
import { WorkflowScanSource } from "./workflow_scan_source.ts";
import type { WorkspaceWorkflows } from "../../domain/workflows/workspace_workflow_source.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.realPath(await Deno.makeTempDir());
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function makeRepo(dir: string, marker = "swampVersion: '1'\n") {
  await write(join(dir, ".swamp.yaml"), marker);
}

function workflowYaml(
  name: string,
  task =
    "type: model_method\n          modelIdOrName: db\n          methodName: get",
  extra = "",
): string {
  return `id: ${crypto.randomUUID()}
name: ${name}
version: 1
${extra}jobs:
  - name: main
    steps:
      - name: s
        task:
          ${task}
`;
}

function writeWorkflow(repo: string, name: string, text = workflowYaml(name)) {
  return write(join(repo, "workflows", `workflow-${name}.yaml`), text);
}

function scan(
  folder: string,
  overrides: Partial<DefinitionScanLimits> = {},
  signal?: AbortSignal,
): Promise<WorkspaceWorkflows> {
  return new WorkflowScanSource({
    ...DEFAULT_DEFINITION_SCAN_LIMITS,
    ...overrides,
  }).summaries({ name: "infra", folder }, signal);
}

function scanned(result: WorkspaceWorkflows) {
  assert(result.kind === "scanned", `expected scanned, got ${result.kind}`);
  return result;
}

function names(result: WorkspaceWorkflows): string[] {
  return scanned(result).summaries.map((s) => s.name);
}

Deno.test("WorkflowScanSource: a workflow becomes a summary of its workspace, with its references", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(
      dir,
      "deploy",
      workflowYaml(
        "deploy",
        "type: model_method\n          modelType: '@swamp/aws/s3'\n          modelName: b\n          methodName: sync",
        "description: ship it\ntags:\n  tier: web\n",
      ),
    );
    const result = scanned(await scan(dir));
    assertEquals(result.workspace, { name: "infra", folder: dir });
    assertEquals(result.brokenFiles, 0);
    const [summary] = result.summaries;
    assertEquals(summary.name, "deploy");
    assertEquals(summary.description, "ship it");
    assertEquals(summary.tags, { tier: "web" });
    assertEquals(summary.workspace, { name: "infra", folder: dir });
    assertEquals(summary.references.types, ["@swamp/aws/s3"]);
    assertEquals(summary.jobCount, 1);
    assertEquals(summary.stepCount, 1);
  });
});

Deno.test("WorkflowScanSource: lists only top-level workflow-*.yaml files, as the repository does", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(dir, "b");
    await writeWorkflow(dir, "a");
    await write(join(dir, "workflows", "other.yaml"), workflowYaml("other"));
    await write(
      join(dir, "workflows", "nested", "workflow-n.yaml"),
      workflowYaml("n"),
    );
    await write(join(dir, "models", "t", "a.yaml"), "not a workflow\n");
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["a", "b"]);
    assertEquals(result.brokenFiles, 0);
  });
});

Deno.test("WorkflowScanSource: a workflow link is passed over, never read, inside or leaving the workspace", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await makeRepo(repo);
    await writeWorkflow(repo, "a");
    await write(join(dir, "outside.yaml"), workflowYaml("outside"));
    await Deno.symlink(
      join(dir, "outside.yaml"),
      join(repo, "workflows", "workflow-out.yaml"),
      { type: "file" },
    );
    await Deno.symlink(
      join(repo, "workflows", "workflow-a.yaml"),
      join(repo, "workflows", "workflow-in.yaml"),
      { type: "file" },
    );
    const result = scanned(await scan(repo));
    assertEquals(names(result), ["a"]);
    assertEquals(result.brokenFiles, 0);
  });
});

Deno.test("WorkflowScanSource: a broken workflow is counted, an empty one skipped, and neither returned", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(dir, "a");
    await writeWorkflow(dir, "bad", "name: bad\n");
    await writeWorkflow(dir, "junk", "this: is: not: valid: [");
    await writeWorkflow(dir, "empty", "");
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["a"]);
    assertEquals(result.brokenFiles, 2);
  });
});

function reusedArgsYaml(name: string, args: string, reuses: number): string {
  const step = (i: number, globalArgs: string) => `
      - name: s${i}
        task:
          type: model_method
          modelType: '@acme/workers'
          modelName: vms
          globalArgs: ${globalArgs}
          methodName: m${i}`;
  return `id: ${crypto.randomUUID()}
name: ${name}
version: 1
jobs:
  - name: main
    steps:${step(0, `&args ${args}`)}${
    Array.from({ length: reuses }, (_, i) => step(i + 1, "*args")).join("")
  }
`;
}

Deno.test("WorkflowScanSource: a workflow reusing a block through YAML aliases is read with its references", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(
      dir,
      "run",
      reusedArgsYaml("run", "{project: p, zone: z}", 3),
    );
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["run"]);
    assertEquals(result.brokenFiles, 0);
    assertEquals(result.summaries[0].references.types, ["@acme/workers"]);
    assertEquals(result.summaries[0].stepCount, 4);
  });
});

Deno.test("WorkflowScanSource: aliases may add up to the alias node limit, and one more alias is broken", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    // a map of 49 pairs is 99 nodes and an alias to it adds them all
    const pairs = Array.from({ length: 49 }, (_, i) => `k${i}: v`).join(", ");
    const reuses = Math.floor(MAX_WORKFLOW_ALIAS_NODES / 99);
    await writeWorkflow(dir, "at", reusedArgsYaml("at", `{${pairs}}`, reuses));
    await writeWorkflow(
      dir,
      "past",
      reusedArgsYaml("past", `{${pairs}}`, reuses + 1),
    );
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["at"]);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("WorkflowScanSource: nested aliases that expand exponentially, or a cyclic alias, are counted broken", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    const withArgs = (name: string, args: string[]) =>
      workflowYaml(
        name,
        [
          "type: model_method",
          "modelType: '@acme/workers'",
          "modelName: vms",
          "methodName: m",
          "globalArgs:",
          ...args.map((line) => `  ${line}`),
        ].join("\n          "),
      );
    const ten = (item: string) => `[${Array(10).fill(item).join(", ")}]`;
    await writeWorkflow(
      dir,
      "small",
      withArgs("small", ["l0: &l0 [x]", "l1: [*l0, *l0]"]),
    );
    await writeWorkflow(
      dir,
      "laughs",
      withArgs("laughs", [
        `l0: &l0 ${ten("x")}`,
        `l1: &l1 ${ten("*l0")}`,
        `l2: &l2 ${ten("*l1")}`,
        `l3: &l3 ${ten("*l2")}`,
        `l4: ${ten("*l3")}`,
      ]),
    );
    await writeWorkflow(
      dir,
      "cycle",
      withArgs("cycle", ["loop: &loop [*loop]"]),
    );
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["small"]);
    assertEquals(result.brokenFiles, 2);
  });
});

Deno.test("WorkflowScanSource: a workflow over the size limit is counted broken", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(dir, "a");
    await writeWorkflow(
      dir,
      "big",
      workflowYaml("big", undefined, `description: ${"x".repeat(2048)}\n`),
    );
    const result = scanned(await scan(dir, { maxFileBytes: 1024 }));
    assertEquals(names(result), ["a"]);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("WorkflowScanSource: a workspace without workflows/ has no summaries", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    assertEquals(names(await scan(dir)), []);
  });
});

Deno.test("WorkflowScanSource: a workflows/ link leaving the workspace is skipped as unreadable", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await makeRepo(repo);
    await writeWorkflow(dir, "outside");
    await Deno.symlink(join(dir, "workflows"), join(repo, "workflows"), {
      type: "dir",
    });
    const result = await scan(repo);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "unreadable");
  });
});

Deno.test("WorkflowScanSource: missing, non-repo and managed-config workspaces are skipped with their reason", async () => {
  await withTempDir(async (dir) => {
    const missing = await scan(join(dir, "gone"));
    assert(missing.kind === "skipped");
    assertEquals(missing.reason, "missing");

    await Deno.mkdir(join(dir, "plain"));
    const plain = await scan(join(dir, "plain"));
    assert(plain.kind === "skipped");
    assertEquals(plain.reason, "not_a_repo");

    const managed = join(dir, "managed");
    await makeRepo(managed, "datastore:\n  managedConfig: true\n");
    await writeWorkflow(managed, "a");
    const result = await scan(managed);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "managed_config");
  });
});

Deno.test("WorkflowScanSource: a workspace over the file limit is skipped whole", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    for (const name of ["a", "b", "c"]) await writeWorkflow(dir, name);
    const result = await scan(dir, { maxFiles: 2 });
    assert(result.kind === "skipped");
    assertEquals(result.reason, "too_large");
    assertEquals(result.limit, { name: "files", value: 2 });
  });
});

Deno.test("WorkflowScanSource: a workspace over the entry limit is skipped whole, counting other entries", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(dir, "a");
    for (const name of ["x.txt", "y.txt"]) {
      await write(join(dir, "workflows", name), "");
    }
    const result = await scan(dir, { maxEntries: 2 });
    assert(result.kind === "skipped");
    assertEquals(result.limit, { name: "entries", value: 2 });
  });
});

Deno.test("WorkflowScanSource: a workspace whose workflows add up past the total byte limit is skipped whole", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    for (const name of ["a", "b"]) await writeWorkflow(dir, name);
    const one = (await Deno.stat(join(dir, "workflows", "workflow-a.yaml")))
      .size;
    const result = await scan(dir, { maxTotalBytes: one + 1 });
    assert(result.kind === "skipped");
    assertEquals(result.limit, { name: "bytes", value: one + 1 });
  });
});

Deno.test("WorkflowScanSource: an aborted signal reads no file and answers stopped", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(dir, "a");
    const result = await scan(dir, {}, AbortSignal.abort());
    assertEquals(result, {
      kind: "stopped",
      workspace: { name: "infra", folder: dir },
    });
  });
});
