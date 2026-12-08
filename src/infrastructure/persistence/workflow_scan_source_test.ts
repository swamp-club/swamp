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
import { dirname, join, SEPARATOR } from "@std/path";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  listExtensionWorkflowFiles,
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

function marker(workflowsDir: string): string {
  return `swampVersion: '1'\nworkflowsDir: ${JSON.stringify(workflowsDir)}\n`;
}

Deno.test("WorkflowScanSource: the marker's workflowsDir is searched like the extension workflow repository, nested and .yml included", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("flows"));
    await writeWorkflow(dir, "plain");
    await write(join(dir, "flows", "verify.yaml"), workflowYaml("verify"));
    await write(
      join(dir, "flows", "deep", "nested.yml"),
      workflowYaml("nested"),
    );
    await write(join(dir, "flows", "data.yaml"), "rows:\n  - 1\n");
    await write(join(dir, "flows", "manifest.yaml"), workflowYaml("manifest"));
    await write(join(dir, "flows", "notes.txt"), workflowYaml("notes"));
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["plain", "nested", "verify"]);
    assertEquals(result.brokenFiles, 0);
    assertEquals(result.unsearched, undefined);
  });
});

Deno.test("WorkflowScanSource: with no workflowsDir, or an empty one, extensions/workflows is searched", async () => {
  for (const text of ["swampVersion: '1'\n", marker("")]) {
    await withTempDir(async (dir) => {
      await makeRepo(dir, text);
      await write(
        join(dir, "extensions", "workflows", "ext.yaml"),
        workflowYaml("ext"),
      );
      assertEquals(names(await scan(dir)), ["ext"]);
    });
  }
});

Deno.test("WorkflowScanSource: an absolute workflowsDir inside the workspace is searched", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker(join(dir, "flows")));
    await write(join(dir, "flows", "a.yaml"), workflowYaml("a"));
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["a"]);
    assertEquals(result.unsearched, undefined);
  });
});

Deno.test("WorkflowScanSource: a workflowsDir leaving the workspace is reported outside_workspace and none of its files is read", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await write(join(dir, "shared", "out.yaml"), workflowYaml("out"));
    for (const workflowsDir of ["../shared", join(dir, "shared")]) {
      await makeRepo(repo, marker(workflowsDir));
      await writeWorkflow(repo, "a");
      const result = scanned(await scan(repo));
      assertEquals(names(result), ["a"]);
      assertEquals(result.unsearched, [{
        kind: "workflows_dir",
        folder: workflowsDir,
        reason: "outside_workspace",
      }]);
    }
  });
});

Deno.test("WorkflowScanSource: a workflowsDir link is followed within the workspace and reported outside_workspace when it leaves", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await makeRepo(repo, marker("flows"));
    await write(join(repo, "real-flows", "in.yaml"), workflowYaml("in"));
    await write(join(dir, "shared", "out.yaml"), workflowYaml("out"));
    await Deno.symlink(join(repo, "real-flows"), join(repo, "flows"), {
      type: "dir",
    });
    assertEquals(names(await scan(repo)), ["in"]);

    await Deno.remove(join(repo, "flows"));
    await Deno.symlink(join(dir, "shared"), join(repo, "flows"), {
      type: "dir",
    });
    const swapped = scanned(await scan(repo));
    assertEquals(names(swapped), []);
    assertEquals(swapped.unsearched, [{
      kind: "workflows_dir",
      folder: "flows",
      reason: "outside_workspace",
    }]);
  });
});

Deno.test("listExtensionWorkflowFiles: every listed path lies under the folder walked, links into other folders included", async () => {
  await withTempDir(async (dir) => {
    const flows = join(dir, "flows");
    await write(join(flows, "a.yaml"), workflowYaml("a"));
    await write(join(flows, "deep", "b.yml"), workflowYaml("b"));
    await write(join(dir, "elsewhere", "c.yaml"), workflowYaml("c"));
    await Deno.symlink(join(dir, "elsewhere"), join(flows, "linked"), {
      type: "dir",
    });
    const listing = await listExtensionWorkflowFiles(
      flows,
      DEFAULT_DEFINITION_SCAN_LIMITS,
      { files: 0, entries: 0 },
    );
    assert(listing.kind === "listed");
    assertEquals(listing.files.length, 2);
    for (const file of listing.files) {
      assert(file.path.startsWith(flows + SEPARATOR), file.path);
      assertEquals(file.requireJobs, true);
    }
  });
});

Deno.test("WorkflowScanSource: a workflowsDir naming workflows/ reads its other files as the local repo does, and no file twice", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("workflows"));
    await writeWorkflow(dir, "a");
    await write(join(dir, "workflows", "workflow-bad.yaml"), "name: [x\n");
    await write(join(dir, "workflows", "other.yaml"), workflowYaml("other"));
    await write(
      join(dir, "workflows", "sub", "deep.yaml"),
      workflowYaml("deep"),
    );
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["a", "other", "deep"]);
    assertEquals(result.brokenFiles, 1);
    assertEquals(result.unsearched, undefined);
  });
});

Deno.test("WorkflowScanSource: workflows/ wins a name over the extension folder, and the first in walk order wins within it", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("flows"));
    await writeWorkflow(
      dir,
      "deploy",
      workflowYaml("deploy", undefined, "description: primary\n"),
    );
    await write(
      join(dir, "flows", "a.yaml"),
      workflowYaml("deploy", undefined, "description: shadowed\n"),
    );
    await write(
      join(dir, "flows", "b.yaml"),
      workflowYaml("twin", undefined, "description: first\n"),
    );
    await write(
      join(dir, "flows", "c.yaml"),
      workflowYaml("twin", undefined, "description: second\n"),
    );
    const result = scanned(await scan(dir));
    assertEquals(
      result.summaries.map((s) => [s.name, s.description]),
      [["deploy", "primary"], ["twin", "first"]],
    );
  });
});

Deno.test("WorkflowScanSource: a broken extension workflow is counted with workflows/ broken files", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("flows"));
    await write(join(dir, "workflows", "workflow-bad.yaml"), "name: [x\n");
    await write(join(dir, "flows", "bad.yaml"), "jobs: [x\n");
    assertEquals(scanned(await scan(dir)).brokenFiles, 2);
  });
});

Deno.test("WorkflowScanSource: a workflowsDir that is not a string is reported unreadable, never stringified", async () => {
  for (
    const value of ["7", "{toString: 1}"]
  ) {
    await withTempDir(async (dir) => {
      await makeRepo(dir, `swampVersion: '1'\nworkflowsDir: ${value}\n`);
      await writeWorkflow(dir, "a");
      const result = scanned(await scan(dir));
      assertEquals(names(result), ["a"]);
      assertEquals(result.unsearched, [{
        kind: "workflows_dir",
        folder: "(not a string)",
        reason: "unreadable",
      }]);
    });
  }
});

Deno.test("WorkflowScanSource: an extension folder over the file limit is reported too_large and workflows/ results are kept", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("flows"));
    await writeWorkflow(dir, "a");
    await write(join(dir, "flows", "b.yaml"), workflowYaml("b"));
    await write(join(dir, "flows", "c.yaml"), workflowYaml("c"));
    const result = scanned(await scan(dir, { maxFiles: 2 }));
    assertEquals(names(result), ["a"]);
    assertEquals(result.unsearched, [{
      kind: "workflows_dir",
      folder: "flows",
      reason: "too_large",
      limit: { name: "files", value: 2 },
    }]);
  });
});

Deno.test("WorkflowScanSource: extension workflows past the total byte limit are reported too_large and workflows/ results are kept", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("flows"));
    const primary = workflowYaml("a");
    await writeWorkflow(dir, "a", primary);
    await write(join(dir, "flows", "b.yaml"), workflowYaml("b"));
    const maxTotalBytes = new TextEncoder().encode(primary).length + 10;
    const result = scanned(await scan(dir, { maxTotalBytes }));
    assertEquals(names(result), ["a"]);
    assertEquals(result.unsearched, [{
      kind: "workflows_dir",
      folder: "flows",
      reason: "too_large",
      limit: { name: "bytes", value: maxTotalBytes },
    }]);
  });
});

Deno.test("WorkflowScanSource: a workflowsDir of . walks into .swamp/ under the shared limits and never skips the workspace", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("."));
    await writeWorkflow(dir, "a");
    for (let i = 0; i < 20; i++) {
      await write(join(dir, ".swamp", "data", `row-${i}.yaml`), "x: 1\n");
    }
    const result = scanned(await scan(dir, { maxEntries: 10 }));
    assertEquals(names(result), ["a"]);
    assertEquals(result.unsearched, [{
      kind: "workflows_dir",
      folder: ".",
      reason: "too_large",
      limit: { name: "entries", value: 10 },
    }]);
  });
});

Deno.test("WorkflowScanSource: a sources file and a pulled extension with workflows are reported unsearched, never read", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await writeWorkflow(dir, "a");
    await write(join(dir, ".swamp-sources.yaml"), "not: [yaml\n");
    await write(
      join(
        dir,
        ".swamp",
        "pulled-extensions",
        "@acme",
        "tools",
        "workflows",
        "w.yaml",
      ),
      "jobs: []\n",
    );
    const result = scanned(await scan(dir));
    assertEquals(names(result), ["a"]);
    assertEquals(result.unsearched, [
      { kind: "extension_sources" },
      { kind: "pulled_extensions" },
    ]);
  });
});

Deno.test("WorkflowScanSource: the empty workflows folder pull scaffolds for every extension is not reported", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    const ext = join(dir, ".swamp", "pulled-extensions", "@swamp", "git");
    for (const kind of ["models", "workflows", "vaults"]) {
      await Deno.mkdir(join(ext, kind), { recursive: true });
    }
    await write(join(ext, "models", "git.js"), "export {};\n");
    assertEquals(scanned(await scan(dir)).unsearched, undefined);
  });
});

Deno.test("WorkflowScanSource: pulled workflows under a nested or unscoped name are reported", async () => {
  for (const name of [["@acme", "aws", "ec2"], ["plain"]]) {
    await withTempDir(async (dir) => {
      await makeRepo(dir);
      await write(
        join(
          dir,
          ".swamp",
          "pulled-extensions",
          ...name,
          "workflows",
          "w.yaml",
        ),
        "jobs: []\n",
      );
      assertEquals(scanned(await scan(dir)).unsearched, [
        { kind: "pulled_extensions" },
      ]);
    });
  }
});

Deno.test("WorkflowScanSource: a linked pulled extension folder counts as holding workflows", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await Deno.mkdir(join(dir, "elsewhere"), { recursive: true });
    await Deno.mkdir(join(dir, ".swamp", "pulled-extensions"), {
      recursive: true,
    });
    await Deno.symlink(
      join(dir, "elsewhere"),
      join(dir, ".swamp", "pulled-extensions", "@acme"),
      { type: "dir" },
    );
    assertEquals(scanned(await scan(dir)).unsearched, [
      { kind: "pulled_extensions" },
    ]);
  });
});

Deno.test({
  name:
    "WorkflowScanSource: an extension folder that cannot be listed is reported unreadable and workflows/ results are kept",
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: async () => {
    await withTempDir(async (dir) => {
      await makeRepo(dir, marker("flows"));
      await writeWorkflow(dir, "a");
      await write(join(dir, "flows", "locked", "b.yaml"), workflowYaml("b"));
      await Deno.chmod(join(dir, "flows", "locked"), 0o000);
      try {
        const result = scanned(await scan(dir));
        assertEquals(names(result), ["a"]);
        assertEquals(result.unsearched, [{
          kind: "workflows_dir",
          folder: "flows",
          reason: "unreadable",
        }]);
      } finally {
        await Deno.chmod(join(dir, "flows", "locked"), 0o755);
      }
    });
  },
});

Deno.test("WorkflowScanSource: with a workflowsDir of ., files below workflows/ are found and its listed files are not read twice", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir, marker("."));
    await writeWorkflow(dir, "a");
    await write(join(dir, "workflows", "workflow-bad.yaml"), "name: [x\n");
    await write(join(dir, "workflows", "sub", "c.yaml"), workflowYaml("c"));
    await write(join(dir, "flows", "b.yaml"), workflowYaml("b"));
    const result = scanned(await scan(dir));
    assertEquals(names(result).sort(), ["a", "b", "c"]);
    assertEquals(result.brokenFiles, 1);
  });
});
