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

import { DatabaseSync } from "node:sqlite";
import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type { WorkspaceWorkflows } from "../../domain/workflows/workspace_workflow_source.ts";
import { BehaviorIndex, behaviorIndexPath } from "./behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  readListedWorkflow,
  statListedFile,
} from "./definition_scan_source.ts";
import { IndexedWorkflowSource } from "./indexed_workflow_source.ts";
import { WorkflowScanSource } from "./workflow_scan_source.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.realPath(await Deno.makeTempDir());
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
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

function workflowYaml(name: string, extra = ""): string {
  return `id: ${crypto.randomUUID()}
name: ${name}
version: 1
${extra}jobs:
  - name: main
    steps:
      - name: s
        task:
          type: model_method
          modelIdOrName: db
          methodName: get
`;
}

function workflowPath(repo: string, name: string): string {
  return join(repo, "workflows", `workflow-${name}.yaml`);
}

function workflowKey(name: string): string {
  return join("workflows", `workflow-${name}.yaml`);
}

async function makeRepo(
  dir: string,
  workflows: Record<string, string>,
  marker = "swampVersion: '1'\n",
): Promise<void> {
  await write(join(dir, ".swamp.yaml"), marker);
  for (const [name, text] of Object.entries(workflows)) {
    await write(workflowPath(dir, name), text);
  }
}

// files a test writes are always within the racy window of a real clock
const settledClock = () => Date.now() + 60_000;

interface Harness {
  readonly source: IndexedWorkflowSource;
  readonly reads: string[];
}

function harness(
  dataDir: string,
  options: {
    limits?: Partial<DefinitionScanLimits>;
    now?: () => number;
    busyTimeoutMs?: number;
    indexPath?: string;
    onRead?: (path: string) => void | Promise<void>;
  } = {},
): Harness {
  const reads: string[] = [];
  const source = new IndexedWorkflowSource({
    indexPath: options.indexPath ?? behaviorIndexPath(dataDir),
    limits: { ...DEFAULT_DEFINITION_SCAN_LIMITS, ...options.limits },
    now: options.now ?? settledClock,
    ...(options.busyTimeoutMs !== undefined
      ? { index: { busyTimeoutMs: options.busyTimeoutMs } }
      : {}),
    readWorkflow: async (file, boundary, maxBytes) => {
      reads.push(file.path);
      await options.onRead?.(file.path);
      return await readListedWorkflow(file, boundary, maxBytes);
    },
  });
  return { source, reads };
}

async function searchOnce(
  dataDir: string,
  workspace: BehaviorWorkspace,
  options: Parameters<typeof harness>[1] = {},
): Promise<{ result: WorkspaceWorkflows; reads: string[] }> {
  const { source, reads } = harness(dataDir, options);
  using _ = source;
  return { result: await source.summaries(workspace), reads };
}

function live(
  workspace: BehaviorWorkspace,
  limits: Partial<DefinitionScanLimits> = {},
): Promise<WorkspaceWorkflows> {
  return new WorkflowScanSource({
    ...DEFAULT_DEFINITION_SCAN_LIMITS,
    ...limits,
  }).summaries(workspace);
}

function indexed(dataDir: string): BehaviorIndex {
  const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
  assert(opened.status === "open", JSON.stringify(opened));
  return opened.index;
}

function indexedFiles(dataDir: string, folder: string): string[] {
  using index = indexed(dataDir);
  return [...index.workflowRowsFor({ name: "x", folder }).keys()].sort();
}

function names(result: WorkspaceWorkflows): string[] {
  assert(result.kind === "scanned", `expected scanned, got ${result.kind}`);
  return result.summaries.map((s) => s.name).sort();
}

function bumpVersionUnderTheHandle(dataDir: string): Promise<void> {
  return Deno.realPath(behaviorIndexPath(dataDir)).then((path) => {
    const other = new DatabaseSync(path);
    try {
      other.exec("PRAGMA user_version = 1");
    } finally {
      other.close();
    }
  });
}

Deno.test("IndexedWorkflowSource: a warm search answers unchanged files from rows and returns what a live scan returns", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      deploy: workflowYaml(
        "deploy",
        "description: ships it\ntags:\n  env: prod\n",
      ),
      backup: workflowYaml("backup"),
    });
    const workspace = { name: "infra", folder: repo };

    const cold = await searchOnce(dataDir, workspace);
    const warm = await searchOnce(dataDir, workspace);

    assertEquals(cold.reads.length, 2);
    assertEquals(warm.reads, []);
    assertEquals(cold.result, await live(workspace));
    assertEquals(warm.result, await live(workspace));
    assertEquals(indexedFiles(dataDir, repo), [
      workflowKey("backup"),
      workflowKey("deploy"),
    ]);
  });
});

Deno.test("IndexedWorkflowSource: an edited file is read again and its row rewritten; the others still answer from rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      deploy: workflowYaml("deploy"),
      backup: workflowYaml("backup"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    await Deno.writeTextFile(
      workflowPath(repo, "deploy"),
      workflowYaml("deploy-renamed"),
    );
    const edited = await searchOnce(dataDir, workspace);
    const again = await searchOnce(dataDir, workspace);

    assertEquals(edited.reads, [workflowPath(repo, "deploy")]);
    assertEquals(names(edited.result), ["backup", "deploy-renamed"]);
    assertEquals(again.reads, []);
    assertEquals(again.result, await live(workspace));
  });
});

Deno.test("IndexedWorkflowSource: a deleted workflow is not returned and its row is deleted", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      deploy: workflowYaml("deploy"),
      backup: workflowYaml("backup"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    await Deno.remove(workflowPath(repo, "backup"));
    const { result } = await searchOnce(dataDir, workspace);

    assertEquals(names(result), ["deploy"]);
    assertEquals(indexedFiles(dataDir, repo), [workflowKey("deploy")]);
  });
});

Deno.test("IndexedWorkflowSource: a stat too recent to trust stores no row, so the file is read every search", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { deploy: workflowYaml("deploy") });
    const workspace = { name: "infra", folder: repo };
    const mtime = new Date(Date.now() - 1_000_000_000);
    await Deno.utime(workflowPath(repo, "deploy"), mtime, mtime);
    // half a second after the file's mtime, whatever the runner's speed
    const now = () => mtime.getTime() + 500;

    await searchOnce(dataDir, workspace, { now });
    const second = await searchOnce(dataDir, workspace, { now });

    assertEquals(second.reads.length, 1);
    assertEquals(names(second.result), ["deploy"]);
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedWorkflowSource: a broken file is never stored, and a file that breaks loses its row and counts as broken", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      deploy: workflowYaml("deploy"),
      bad: "name: [unclosed\n",
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);
    assertEquals(indexedFiles(dataDir, repo), [workflowKey("deploy")]);

    await Deno.writeTextFile(workflowPath(repo, "deploy"), "id: [\n");
    const { result } = await searchOnce(dataDir, workspace);

    assertEquals(result, await live(workspace));
    assert(result.kind === "scanned");
    assertEquals(result.brokenFiles, 2);
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedWorkflowSource: a workspace now over a scan limit is skipped like a live scan and keeps no rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      a: workflowYaml("a"),
      b: workflowYaml("b"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    const { result } = await searchOnce(dataDir, workspace, {
      limits: { maxFiles: 1 },
    });

    assertEquals(result, await live(workspace, { maxFiles: 1 }));
    assertEquals(result.kind, "skipped");
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedWorkflowSource: files answered from rows count toward the total bytes limit as a live read does", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    const deploy = workflowYaml("deploy");
    await makeRepo(repo, { deploy, backup: workflowYaml("backup") });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    const limits = { maxTotalBytes: deploy.length + 1 };
    const warm = await searchOnce(dataDir, workspace, { limits });

    assertEquals(warm.reads, []);
    assertEquals(warm.result, await live(workspace, limits));
    assertEquals(warm.result.kind, "skipped");
  });
});

Deno.test("IndexedWorkflowSource: an index that cannot open leaves the search live", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    await makeRepo(repo, { deploy: workflowYaml("deploy") });
    // a file where the index's folder should be
    await Deno.writeTextFile(join(dir, "blocked"), "");
    const indexPath = join(dir, "blocked", "behavior-index", "index.db");
    const workspace = { name: "infra", folder: repo };

    await searchOnce(dir, workspace, { indexPath });
    const second = await searchOnce(dir, workspace, { indexPath });

    assertEquals(second.reads.length, 1);
    assertEquals(second.result, await live(workspace));
  });
});

Deno.test("IndexedWorkflowSource: an index another swamp changed under the open handle is reopened once and rebuilt", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const first = join(dir, "first");
    const second = join(dir, "second");
    await makeRepo(first, { deploy: workflowYaml("deploy") });
    await makeRepo(second, { backup: workflowYaml("backup") });
    const { source } = harness(dataDir);
    using _ = source;

    await source.summaries({ name: "first", folder: first });
    await bumpVersionUnderTheHandle(dataDir);
    const result = await source.summaries({ name: "second", folder: second });

    assertEquals(result, await live({ name: "second", folder: second }));
    assertEquals(indexedFiles(dataDir, second), [workflowKey("backup")]);
  });
});

Deno.test("IndexedWorkflowSource: a write blocked by another process is dropped and the search still answers", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { deploy: workflowYaml("deploy") });
    const workspace = { name: "infra", folder: repo };
    // builds the file, so the blocking connection below has a schema
    indexed(dataDir).close();
    const blocker = new DatabaseSync(
      await Deno.realPath(behaviorIndexPath(dataDir)),
    );
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const { result } = await searchOnce(dataDir, workspace, {
        busyTimeoutMs: 0,
      });
      assertEquals(result, await live(workspace));
      blocker.exec("ROLLBACK");
    } finally {
      blocker.close();
    }
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedWorkflowSource: after one busy write the search writes nothing more, and the next search writes again", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const old = join(dir, "old");
    const first = join(dir, "first");
    const second = join(dir, "second");
    for (const repo of [old, first, second]) {
      await makeRepo(repo, { deploy: workflowYaml("deploy") });
    }
    await searchOnce(dataDir, { name: "old", folder: old });
    const blocker = new DatabaseSync(
      await Deno.realPath(behaviorIndexPath(dataDir)),
    );
    const { source } = harness(dataDir, { busyTimeoutMs: 0 });
    try {
      blocker.exec("BEGIN IMMEDIATE");
      await source.summaries({ name: "first", folder: first });
      blocker.exec("ROLLBACK");

      const result = await source.summaries({ name: "second", folder: second });
      source.forgetUnregistered([]);

      assertEquals(result, await live({ name: "second", folder: second }));
    } finally {
      source[Symbol.dispose]();
      blocker.close();
    }
    assertEquals(indexedFiles(dataDir, first), []);
    assertEquals(indexedFiles(dataDir, second), []);
    assertEquals(indexedFiles(dataDir, old), [workflowKey("deploy")]);

    await searchOnce(dataDir, { name: "second", folder: second });
    assertEquals(indexedFiles(dataDir, second), [workflowKey("deploy")]);
  });
});

Deno.test("IndexedWorkflowSource: forgetUnregistered deletes workflow rows of unregistered workspaces only", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const kept = join(dir, "kept");
    const removed = join(dir, "removed");
    for (const repo of [kept, removed]) {
      await makeRepo(repo, { deploy: workflowYaml("deploy") });
    }
    const { source } = harness(dataDir);
    using _ = source;
    for (const folder of [kept, removed]) {
      await source.summaries({ name: "w", folder });
    }
    // a folder it had to resolve would now read as gone
    await Deno.rename(kept, join(dir, "moved"));

    source.forgetUnregistered([{ name: "kept", folder: kept }]);

    using index = indexed(dataDir);
    assertEquals(index.workflowWorkspaceFolders(), [kept]);
  });
});

Deno.test("IndexedWorkflowSource: a workspace found missing loses its workflow rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { deploy: workflowYaml("deploy") });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    await Deno.remove(repo, { recursive: true });
    const { result } = await searchOnce(dataDir, workspace);

    assertEquals(result.kind, "skipped");
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedWorkflowSource: a scan whose index was healed and reopened meanwhile writes its hits to the fresh file too", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const first = join(dir, "first");
    const second = join(dir, "second");
    await makeRepo(first, {
      deploy: workflowYaml("deploy"),
      backup: workflowYaml("backup"),
    });
    await makeRepo(second, { api: workflowYaml("api") });
    await searchOnce(dataDir, { name: "first", folder: first });
    const edited = workflowPath(first, "deploy");
    await Deno.writeTextFile(edited, workflowYaml("deploy-renamed"));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    let held = false;
    const { source } = harness(dataDir, {
      onRead: async (path) => {
        if (path !== edited) return;
        held = true;
        await gate;
      },
    });
    using _ = source;
    const firstScan = source.summaries({ name: "first", folder: first });
    await waitFor(() => held, "the edited file's read to start");
    await bumpVersionUnderTheHandle(dataDir);
    await source.summaries({ name: "second", folder: second });
    release();
    const result = await firstScan;

    assertEquals(names(result), ["backup", "deploy-renamed"]);
    assertEquals(indexedFiles(dataDir, first), [
      workflowKey("backup"),
      workflowKey("deploy"),
    ]);
  });
});

Deno.test("IndexedWorkflowSource: after dispose it searches live and forgets nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { deploy: workflowYaml("deploy") });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);
    const { source, reads } = harness(dataDir);
    source[Symbol.dispose]();

    const result = await source.summaries(workspace);
    source.forgetUnregistered([]);

    assertEquals(reads.length, 1);
    assertEquals(result, await live(workspace));
    assertEquals(indexedFiles(dataDir, repo), [workflowKey("deploy")]);
  });
});

Deno.test("IndexedWorkflowSource: a scan stopped by its signal changes no rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      a: workflowYaml("a"),
      b: workflowYaml("b"),
      c: workflowYaml("c"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);
    const before = indexedFiles(dataDir, repo);
    assertEquals(before.length, 3);
    // a full scan would now delete a's row and rewrite b's; a stopped one must not
    await Deno.remove(workflowPath(repo, "a"));
    await Deno.writeTextFile(workflowPath(repo, "b"), workflowYaml("b2"));

    const controller = new AbortController();
    const { source, reads } = harness(dataDir, {
      onRead: () => controller.abort(),
    });
    using _ = source;
    const result = await source.summaries(workspace, controller.signal);

    assertEquals(result, { kind: "stopped", workspace });
    assertEquals(reads, [workflowPath(repo, "b")]);
    assertEquals(indexedFiles(dataDir, repo), before);
    using index = indexed(dataDir);
    const row = index.workflowRowsFor(workspace).get(workflowKey("b"));
    assertEquals(row?.summary.name, "b");
  });
});

Deno.test("IndexedWorkflowSource: workflow rows and behavior rows share the file without touching each other", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { deploy: workflowYaml("deploy") });
    await write(
      join(repo, "models", "t", "db.yaml"),
      `id: ${crypto.randomUUID()}\nname: db\nversion: 1\n`,
    );
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    using index = indexed(dataDir);
    assertEquals(index.workspaceFolders(), []);
    assertEquals(index.workflowWorkspaceFolders(), [repo]);
  });
});

Deno.test("IndexedWorkflowSource: extension workflows under the marker's workflowsDir answer from rows, and what was left unsearched is still reported", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(
      repo,
      { deploy: workflowYaml("deploy") },
      "swampVersion: '1'\nworkflowsDir: flows\n",
    );
    await write(join(repo, "flows", "verify.yaml"), workflowYaml("verify"));
    await write(
      join(repo, "flows", "nested", "release.yml"),
      workflowYaml("release"),
    );
    await write(join(repo, "flows", "rows.yaml"), "rows: [1, 2]\n");
    const workspace = { name: "infra", folder: repo };

    const cold = await searchOnce(dataDir, workspace);
    const warm = await searchOnce(dataDir, workspace);

    assertEquals(cold.result, await live(workspace));
    assertEquals(warm.result, await live(workspace));
    assertEquals(names(warm.result), ["deploy", "release", "verify"]);
    assertEquals(warm.reads, [join(repo, "flows", "rows.yaml")]);
    using index = indexed(dataDir);
    const rows = index.workflowRowsFor(workspace);
    assertEquals(rows.get(join("flows", "verify.yaml"))?.requireJobs, true);
    assertEquals(rows.get(workflowKey("deploy"))?.requireJobs, false);
  });
});

Deno.test("IndexedWorkflowSource: a row read under the other jobs rule never answers, even while its stat matches", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {}, "swampVersion: '1'\nworkflowsDir: flows\n");
    const file = join(repo, "flows", "verify.yaml");
    await write(file, workflowYaml("verify"));
    const workspace = { name: "infra", folder: repo };
    const stat = await statListedFile(file);
    assert(stat.fingerprint !== undefined);
    {
      using index = indexed(dataDir);
      const seeded = await live(workspace);
      assert(seeded.kind === "scanned");
      index.upsertWorkflows(repo, [{
        workflowFile: join("flows", "verify.yaml"),
        fingerprint: stat.fingerprint,
        summary: { ...seeded.summaries[0], name: "stale" },
        requireJobs: false,
      }]);
    }

    const { result, reads } = await searchOnce(dataDir, workspace);

    assertEquals(reads, [file]);
    assertEquals(result, await live(workspace));
    using index = indexed(dataDir);
    const row = index.workflowRowsFor(workspace).get(
      join("flows", "verify.yaml"),
    );
    assertEquals(row?.requireJobs, true);
    assertEquals(row?.summary.name, "verify");
  });
});
