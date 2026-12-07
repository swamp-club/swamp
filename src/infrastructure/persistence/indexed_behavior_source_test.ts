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

function indexed(dataDir: string): BehaviorIndex {
  const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
  assert(opened.status === "open", JSON.stringify(opened));
  return opened.index;
}

function indexedFiles(dataDir: string, folder: string): string[] {
  using index = indexed(dataDir);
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
    const mtime = new Date(Date.now() - 1_000_000_000);
    await Deno.utime(modelPath(repo, "web.yaml"), mtime, mtime);
    // half a second after the file's mtime, whatever the runner's speed
    const now = () => mtime.getTime() + 500;

    await searchOnce(dataDir, workspace, { now });
    const second = await searchOnce(dataDir, workspace, { now });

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

Deno.test("IndexedBehaviorSource: after one busy write the search writes nothing more, and the next search writes again", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const old = join(dir, "old");
    const first = join(dir, "first");
    const second = join(dir, "second");
    for (const repo of [old, first, second]) {
      await makeRepo(repo, { "web.yaml": definitionYaml("web") });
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
    assertEquals(indexedFiles(dataDir, old), [
      join("models", "command", "shell", "web.yaml"),
    ]);

    await searchOnce(dataDir, { name: "second", folder: second });
    assertEquals(indexedFiles(dataDir, second), [
      join("models", "command", "shell", "web.yaml"),
    ]);
  });
});

Deno.test("IndexedBehaviorSource: forgetUnregistered deletes rows of unregistered workspaces without touching registered folders", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const kept = join(dir, "kept");
    const removed = join(dir, "removed");
    for (const repo of [kept, removed]) {
      await makeRepo(repo, { "web.yaml": definitionYaml("web") });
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
    assertEquals(index.workspaceFolders(), [kept]);
  });
});

Deno.test({
  name:
    "IndexedBehaviorSource: forgetUnregistered keeps a workspace registered through a link that this source resolved",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const dataDir = join(dir, "data");
      const real = join(dir, "real");
      const linked = join(dir, "linked");
      await makeRepo(real, { "web.yaml": definitionYaml("web") });
      await Deno.symlink(real, linked, { type: "dir" });
      const { source } = harness(dataDir);
      using _ = source;
      await source.summaries({ name: "w", folder: linked });

      source.forgetUnregistered([{ name: "w", folder: linked }]);

      using index = indexed(dataDir);
      assertEquals(index.workspaceFolders(), [real]);
    });
  },
});

Deno.test("IndexedBehaviorSource: a workspace found missing loses its rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, { "web.yaml": definitionYaml("web") });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);

    await Deno.remove(repo, { recursive: true });
    const { result } = await searchOnce(dataDir, workspace);

    assertEquals(result.kind, "skipped");
    assertEquals(indexedFiles(dataDir, repo), []);
  });
});

Deno.test("IndexedBehaviorSource: a scan whose index was healed and reopened meanwhile writes its hits to the fresh file too", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const first = join(dir, "first");
    const second = join(dir, "second");
    await makeRepo(first, {
      "web.yaml": definitionYaml("web"),
      "db.yaml": definitionYaml("db"),
    });
    await makeRepo(second, { "api.yaml": definitionYaml("api") });
    await searchOnce(dataDir, { name: "first", folder: first });
    const edited = modelPath(first, "web.yaml");
    await Deno.writeTextFile(edited, definitionYaml("web-renamed"));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    let held = false;
    const source = new IndexedBehaviorSource({
      indexPath: behaviorIndexPath(dataDir),
      now: settledClock,
      readDefinition: async (file, boundary, maxBytes) => {
        if (file.path === edited) {
          held = true;
          await gate;
        }
        return await readListedDefinition(file, boundary, maxBytes);
      },
    });
    using _ = source;
    const firstScan = source.summaries({ name: "first", folder: first });
    await waitFor(() => held, "the edited file's read to start");
    const other = new DatabaseSync(
      await Deno.realPath(behaviorIndexPath(dataDir)),
    );
    try {
      other.exec("PRAGMA user_version = 1");
    } finally {
      other.close();
    }
    await source.summaries({ name: "second", folder: second });
    release();
    const result = await firstScan;

    assertEquals(names(result), ["db", "web-renamed"]);
    assertEquals(indexedFiles(dataDir, first), [
      join("models", "command", "shell", "db.yaml"),
      join("models", "command", "shell", "web.yaml"),
    ]);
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
    source.forgetUnregistered([]);

    assertEquals(reads.length, 1);
    assertEquals(result, await live(workspace));
    assertEquals(indexedFiles(dataDir, repo), [
      join("models", "command", "shell", "web.yaml"),
    ]);
  });
});

Deno.test("IndexedBehaviorSource: a scan stopped by its signal changes no rows", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "infra");
    const dataDir = join(dir, "data");
    await makeRepo(repo, {
      "web.yaml": definitionYaml("web"),
      "db.yaml": definitionYaml("db"),
    });
    const workspace = { name: "infra", folder: repo };
    await searchOnce(dataDir, workspace);
    const before = indexedFiles(dataDir, repo);
    assertEquals(before.length, 2);
    // a full scan would now delete web's row; a stopped one must not
    await Deno.remove(modelPath(repo, "web.yaml"));

    const { source, reads } = harness(dataDir);
    using _ = source;
    const result = await source.summaries(workspace, AbortSignal.abort());

    assertEquals(result, { kind: "stopped", workspace });
    assertEquals(reads, []);
    assertEquals(indexedFiles(dataDir, repo), before);
  });
});
