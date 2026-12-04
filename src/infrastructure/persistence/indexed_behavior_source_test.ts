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
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type { WorkspaceBehaviors } from "../../domain/models/workspace_behavior_source.ts";
import { BehaviorIndex, behaviorIndexPath } from "./behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
  readListedDefinition,
} from "./definition_scan_source.ts";
import { IndexedBehaviorSource } from "./indexed_behavior_source.ts";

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

function definitionYaml(name: string, extra = ""): string {
  return `id: ${crypto.randomUUID()}\nname: ${name}\nversion: 1\n${extra}`;
}

function modelPath(repo: string, file: string): string {
  return join(repo, "models", "command", "shell", file);
}

async function makeRepo(
  dir: string,
  definitions: Record<string, string>,
): Promise<void> {
  await write(join(dir, ".swamp.yaml"), "swampVersion: '1'\n");
  for (const [file, text] of Object.entries(definitions)) {
    await write(modelPath(dir, file), text);
  }
}

// files a test writes are always within the racy window of a real clock
const settledClock = () => Date.now() + 60_000;

interface Harness {
  readonly source: IndexedBehaviorSource;
  readonly reads: string[];
}

function harness(
  dataDir: string,
  options: {
    limits?: Partial<DefinitionScanLimits>;
    now?: () => number;
    busyTimeoutMs?: number;
    indexPath?: string;
  } = {},
): Harness {
  const reads: string[] = [];
  const source = new IndexedBehaviorSource({
    indexPath: options.indexPath ?? behaviorIndexPath(dataDir),
    scan: new DefinitionScanSource({
      ...DEFAULT_DEFINITION_SCAN_LIMITS,
      ...options.limits,
    }),
    now: options.now ?? settledClock,
    ...(options.busyTimeoutMs !== undefined
      ? { index: { busyTimeoutMs: options.busyTimeoutMs } }
      : {}),
    readDefinition: (file, boundary, maxBytes) => {
      reads.push(file.path);
      return readListedDefinition(file, boundary, maxBytes);
    },
  });
  return { source, reads };
}

async function searchOnce(
  dataDir: string,
  workspace: BehaviorWorkspace,
  options: Parameters<typeof harness>[1] = {},
): Promise<{ result: WorkspaceBehaviors; reads: string[] }> {
  const { source, reads } = harness(dataDir, options);
  using _ = source;
  return { result: await source.summaries(workspace), reads };
}

function live(
  workspace: BehaviorWorkspace,
  limits: Partial<DefinitionScanLimits> = {},
): Promise<WorkspaceBehaviors> {
  return new DefinitionScanSource({
    ...DEFAULT_DEFINITION_SCAN_LIMITS,
    ...limits,
  }).summaries(workspace);
}

function indexedFiles(dataDir: string, folder: string): string[] {
  const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
  assert(opened.status === "open", JSON.stringify(opened));
  using index = opened.index;
  return [...index.rowsFor({ name: "x", folder }).keys()].sort();
}

function names(result: WorkspaceBehaviors): string[] {
  assert(result.kind === "scanned", `expected scanned, got ${result.kind}`);
  return result.summaries.map((s) => s.name).sort();
}

Deno.test("IndexedBehaviorSource: a warm search answers unchanged files from rows and returns what a live scan returns", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      "web.yaml": definitionYaml(
        "web",
        "description: front\ntags:\n  env: prod\n",
      ),
      "db.yaml": definitionYaml(
        "db",
        "methods:\n  create:\n    arguments: {}\n",
      ),
    });
    const workspace = { name: "infra", folder: repo };

    const cold = await searchOnce(dataDir, workspace);
    const warm = await searchOnce(dataDir, workspace);

    assertEquals(cold.reads.length, 2);
    assertEquals(warm.reads, []);
    assertEquals(cold.result, await live(workspace));
    assertEquals(warm.result, await live(workspace));
    assertEquals(indexedFiles(dataDir, repo), [
      join("models", "command", "shell", "db.yaml"),
      join("models", "command", "shell", "web.yaml"),
    ]);
  });
});

Deno.test("IndexedBehaviorSource: an edited file is read again and its row rewritten; the others still answer from rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      "web.yaml": definitionYaml("web"),
      "db.yaml": definitionYaml("db"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    await Deno.writeTextFile(
      modelPath(repo, "web.yaml"),
      definitionYaml("web-renamed"),
    );
    const edited = await searchOnce(dataDir, workspace);
    const again = await searchOnce(dataDir, workspace);

    assertEquals(edited.reads, [modelPath(repo, "web.yaml")]);
    assertEquals(names(edited.result), ["db", "web-renamed"]);
    assertEquals(again.reads, []);
    assertEquals(again.result, await live(workspace));
  });
});

Deno.test("IndexedBehaviorSource: a deleted definition is not returned and its row is deleted", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      "web.yaml": definitionYaml("web"),
      "db.yaml": definitionYaml("db"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    await Deno.remove(modelPath(repo, "db.yaml"));
    const { result } = await searchOnce(dataDir, workspace);

    assertEquals(names(result), ["web"]);
    assertEquals(indexedFiles(dataDir, repo), [
      join("models", "command", "shell", "web.yaml"),
    ]);
  });
});

Deno.test("IndexedBehaviorSource: a stat too recent to trust stores no row, so the file is read every search", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { "web.yaml": definitionYaml("web") });
    const workspace = { name: "infra", folder: repo };

    await searchOnce(dataDir, workspace, { now: Date.now });
    const second = await searchOnce(dataDir, workspace, { now: Date.now });

    assertEquals(second.reads.length, 1);
    assertEquals(names(second.result), ["web"]);
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test({
  name:
    "IndexedBehaviorSource: a linked definition is read every search and never stored",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "infra");
      const dataDir = join(dir, "data");
      await makeRepo(repo, { "web.yaml": definitionYaml("web") });
      await write(join(repo, "shared", "db.yaml"), definitionYaml("db"));
      await Deno.symlink(
        join(repo, "shared", "db.yaml"),
        modelPath(repo, "db.yaml"),
        { type: "file" },
      );
      const workspace = { name: "infra", folder: repo };

      await searchOnce(dataDir, workspace);
      const warm = await searchOnce(dataDir, workspace);

      assertEquals(warm.reads, [modelPath(repo, "db.yaml")]);
      assertEquals(warm.result, await live(workspace));
      assertEquals(indexedFiles(dataDir, repo), [
        join("models", "command", "shell", "web.yaml"),
      ]);
    });
  },
});

Deno.test("IndexedBehaviorSource: a broken file is never stored, and a file that breaks loses its row and counts as broken", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      "web.yaml": definitionYaml("web"),
      "bad.yaml": "name: [unclosed\n",
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);
    assertEquals(indexedFiles(dataDir, repo), [
      join("models", "command", "shell", "web.yaml"),
    ]);

    await Deno.writeTextFile(modelPath(repo, "web.yaml"), "id: [\n");
    const { result } = await searchOnce(dataDir, workspace);

    assertEquals(result, await live(workspace));
    assert(result.kind === "scanned");
    assertEquals(result.brokenFiles, 2);
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedBehaviorSource: a workspace now over a scan limit is skipped like a live scan and keeps no rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      "a.yaml": definitionYaml("a"),
      "b.yaml": definitionYaml("b"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    const { result } = await searchOnce(dataDir, workspace, {
      limits: { maxFiles: 1 },
    });

    assertEquals(result, await live(workspace, { maxFiles: 1 }));
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedBehaviorSource: files answered from rows count toward the total bytes limit as a live read does", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    const web = definitionYaml("web");
    await makeRepo(repo, { "web.yaml": web, "db.yaml": definitionYaml("db") });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    const limits = { maxTotalBytes: web.length + 1 };
    const warm = await searchOnce(dataDir, workspace, { limits });

    assertEquals(warm.reads, []);
    assertEquals(warm.result, await live(workspace, limits));
    assertEquals(warm.result.kind, "skipped");
  });
});

Deno.test("IndexedBehaviorSource: an index that cannot open leaves the search live", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    await makeRepo(repo, { "web.yaml": definitionYaml("web") });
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

Deno.test("IndexedBehaviorSource: an index another swamp changed under the open handle is reopened once and rebuilt", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const first = join(dir, "first");
    const second = join(dir, "second");
    await makeRepo(first, { "web.yaml": definitionYaml("web") });
    await makeRepo(second, { "db.yaml": definitionYaml("db") });
    const { source } = harness(dataDir);
    using _ = source;

    await source.summaries({ name: "first", folder: first });
    const other = new DatabaseSync(
      await Deno.realPath(behaviorIndexPath(dataDir)),
    );
    try {
      other.exec("PRAGMA user_version = 1");
    } finally {
      other.close();
    }
    const result = await source.summaries({ name: "second", folder: second });

    assertEquals(result, await live({ name: "second", folder: second }));
    assertEquals(indexedFiles(dataDir, second), [
      join("models", "command", "shell", "db.yaml"),
    ]);
  });
});

Deno.test("IndexedBehaviorSource: a write blocked by another process is dropped and the search still answers", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { "web.yaml": definitionYaml("web") });
    const workspace = { name: "infra", folder: repo };
    // builds the file, so the blocking connection below has a schema
    const built = BehaviorIndex.open(behaviorIndexPath(dataDir));
    assert(built.status === "open");
    built.index.close();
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

Deno.test("IndexedBehaviorSource: forgetUnregistered deletes rows of unregistered and vanished workspaces and keeps registered ones", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const kept = join(dir, "kept");
    const removed = join(dir, "removed");
    const vanished = join(dir, "vanished");
    for (const repo of [kept, removed, vanished]) {
      await makeRepo(repo, { "web.yaml": definitionYaml("web") });
    }
    const { source } = harness(dataDir);
    using _ = source;
    for (const folder of [kept, removed, vanished]) {
      await source.summaries({ name: "w", folder });
    }
    await Deno.remove(vanished, { recursive: true });

    await source.forgetUnregistered([
      { name: "kept", folder: kept },
      { name: "vanished", folder: vanished },
    ]);

    const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
    assert(opened.status === "open");
    using index = opened.index;
    assertEquals(index.workspaceFolders(), [kept]);
  });
});

Deno.test("IndexedBehaviorSource: after dispose it searches live and forgets nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { "web.yaml": definitionYaml("web") });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);
    const { source, reads } = harness(dataDir);
    source[Symbol.dispose]();

    const result = await source.summaries(workspace);
    await source.forgetUnregistered([]);

    assertEquals(reads.length, 1);
    assertEquals(result, await live(workspace));
    assertEquals(indexedFiles(dataDir, repo), [
      join("models", "command", "shell", "web.yaml"),
    ]);
  });
});
