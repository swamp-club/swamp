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
import { emptyBehaviorQuery } from "../src/domain/models/behavior_query.ts";
import {
  emptyWorkflowQuery,
  parseWorkflowQuery,
  type WorkflowQuery,
} from "../src/domain/workflows/workflow_query.ts";
import {
  BehaviorIndex,
  behaviorIndexPath,
} from "../src/infrastructure/persistence/behavior_index.ts";
import { DEFAULT_DEFINITION_SCAN_LIMITS } from "../src/infrastructure/persistence/definition_scan_source.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { CompositeWorkflowRepository } from "../src/infrastructure/persistence/composite_workflow_repository.ts";
import { ExtensionWorkflowRepository } from "../src/infrastructure/persistence/extension_workflow_repository.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createCrossWorkspaceSearchDeps,
  crossWorkspaceBehaviorSearch,
  type CrossWorkspaceSearchData,
} from "../src/libswamp/workspace/cross_workspace_search.ts";
import {
  createCrossWorkspaceWorkflowSearchDeps,
  crossWorkspaceWorkflowSearch,
  type CrossWorkspaceWorkflowSearchData,
} from "../src/libswamp/workspace/cross_workspace_workflow_search.ts";

const ctx = createLibSwampContext();

// files a test writes are always within the racy window of a real clock
const settledClock = () => Date.now() + 60_000;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-cross-workflow-search-" }),
  );
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function makeRepo(
  dir: string,
  workflows: Record<string, string>,
  marker = "swampVersion: '1'\n",
): Promise<void> {
  await write(join(dir, ".swamp.yaml"), marker);
  for (const [name, text] of Object.entries(workflows)) {
    await write(join(dir, "workflows", `workflow-${name}.yaml`), text);
  }
}

function workflow(name: string, task: string): string {
  return `id: ${crypto.randomUUID()}
name: ${name}
version: 1
jobs:
  - name: main
    steps:
      - name: s
        task:
          ${task}
`;
}

const callsDb =
  "type: model_method\n          modelIdOrName: db\n          methodName: get";
const syncsS3 =
  "type: model_method\n          modelType: '@swamp/aws/s3'\n          modelName: b\n          methodName: sync";
const runsChild = "type: workflow\n          workflowIdOrName: child";

async function run(
  configDir: string,
  dataDir: string,
  query: WorkflowQuery = emptyWorkflowQuery,
  maxFiles = 3,
  options: { indexBusyTimeoutMs?: number } = {},
): Promise<CrossWorkspaceWorkflowSearchData> {
  using deps = createCrossWorkspaceWorkflowSearchDeps({
    configDir,
    dataDir,
    limits: { ...DEFAULT_DEFINITION_SCAN_LIMITS, maxFiles },
    indexClock: settledClock,
    ...options,
  });
  let last: unknown;
  for await (
    const event of crossWorkspaceWorkflowSearch(ctx, deps, {
      query,
      workspaces: "all",
    })
  ) last = event;
  const completed = last as {
    kind: string;
    data: CrossWorkspaceWorkflowSearchData;
  };
  if (completed.kind !== "completed") throw new Error(JSON.stringify(last));
  return completed.data;
}

Deno.test("crossWorkspaceWorkflowSearch: searches registered repos' workflows through the real scan, with skips and broken files", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repos = join(dir, "repos");
    await makeRepo(join(repos, "infra"), {
      "deploy-web": workflow("deploy-web", syncsS3),
      "backup": workflow("backup", callsDb),
    });
    await makeRepo(join(repos, "apps"), {
      "deploy-api": workflow("deploy-api", runsChild),
      "broken": "name: [unclosed\n",
    });
    await makeRepo(
      join(repos, "managed"),
      { "hidden": workflow("hidden", callsDb) },
      "swampVersion: '1'\ndatastore:\n  type: filesystem\n  managedConfig: true\n",
    );
    await makeRepo(join(repos, "huge"), {
      "a": workflow("a", callsDb),
      "b": workflow("b", callsDb),
      "c": workflow("c", callsDb),
      "d": workflow("d", callsDb),
    });
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      for (const name of ["infra", "apps", "managed", "huge", "gone"]) {
        r.register({
          name,
          path: join(repos, name),
          createdAt: "2026-10-14T10:00:00.000Z",
          origin: "imported",
        });
      }
      r.markTrusted(join(repos, "infra"), "2026-10-14T11:00:00.000Z");
    });

    const data = await run(configDir, dataDir);
    // the second search answers from the rows the first one wrote
    assertEquals(await run(configDir, dataDir), data);
    assertEquals(
      data.results.map((r) => [r.workspace.name, r.name, r.trusted]),
      [
        ["apps", "deploy-api", false],
        ["infra", "backup", true],
        ["infra", "deploy-web", true],
      ],
    );
    assertEquals(data.results[0].workspace.folder, join(repos, "apps"));
    assertEquals(data.scanned, [
      { workspace: "apps", brokenFiles: 1, matched: 1 },
      { workspace: "infra", brokenFiles: 0, matched: 2 },
    ]);
    assertEquals(data.skipped, [
      { workspace: "gone", reason: "missing" },
      {
        workspace: "huge",
        reason: "too_large",
        limit: { name: "files", value: 3 },
      },
      { workspace: "managed", reason: "managed_config" },
    ]);

    const uses = async (text: string) =>
      (await run(configDir, dataDir, parseWorkflowQuery(text))).results.map((
        r,
      ) => `${r.workspace.name}/${r.name}`);
    assertEquals(await uses("uses:@swamp/aws"), ["infra/deploy-web"]);
    assertEquals(await uses("uses:db"), ["infra/backup"]);
    assertEquals(await uses("uses:child"), ["apps/deploy-api"]);
    assertEquals(await uses("deploy workspace:apps"), ["apps/deploy-api"]);
  });
});

Deno.test("crossWorkspaceWorkflowSearch: a non-default workflowsDir finds the workflows the repo's own repositories find, with the same precedence", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repo = join(dir, "repos", "flows-repo");
    await makeRepo(
      repo,
      {
        "deploy": workflow("deploy", callsDb),
        "backup": workflow("backup", callsDb),
      },
      "swampVersion: '1'\nworkflowsDir: flows\n",
    );
    await write(
      join(repo, "flows", "verify.yaml"),
      workflow("verify", callsDb),
    );
    await write(
      join(repo, "flows", "nested", "release.yml"),
      workflow("release", syncsS3),
    );
    // only this shadowed copy calls S3 under the name backup
    await write(
      join(repo, "flows", "backup.yaml"),
      workflow("backup", syncsS3),
    );
    await write(join(repo, "flows", "rows.yaml"), "rows: [1, 2]\n");
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      r.register({
        name: "flows-repo",
        path: repo,
        createdAt: "2026-10-14T10:00:00.000Z",
        origin: "imported",
      });
    });

    const local = new CompositeWorkflowRepository(
      new YamlWorkflowRepository(repo, undefined, join(repo, "workflows")),
      new ExtensionWorkflowRepository(join(repo, "flows")),
    );
    const localNames = (await local.findAll()).map((w) => w.name).sort();
    const all = await run(configDir, dataDir, emptyWorkflowQuery, 10);
    assertEquals(all.results.map((r) => r.name).sort(), localNames);
    assertEquals(localNames, ["backup", "deploy", "release", "verify"]);
    assertEquals(all.scanned, [
      { workspace: "flows-repo", brokenFiles: 0, matched: 4 },
    ]);

    const s3 = await run(
      configDir,
      dataDir,
      parseWorkflowQuery("uses:@swamp/aws/s3"),
      10,
    );
    assertEquals(s3.results.map((r) => r.name), ["release"]);
  });
});

async function registerRepos(
  configDir: string,
  repos: Record<string, string>,
): Promise<void> {
  await new WorkspaceRegistryFileRepository(configDir).update((r) => {
    for (const [name, path] of Object.entries(repos)) {
      r.register({
        name,
        path,
        createdAt: "2026-12-08T10:00:00.000Z",
        origin: "imported",
      });
    }
  });
}

Deno.test("createCrossWorkspaceWorkflowSearchDeps: with indexBusyTimeoutMs 0, a search against a write-locked index still answers in full", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repo = join(dir, "repos", "infra");
    await makeRepo(repo, {
      "deploy": workflow("deploy", syncsS3),
      "backup": workflow("backup", callsDb),
    });
    await registerRepos(configDir, { infra: repo });
    // builds the file, so the blocking connection below has a schema
    const built = BehaviorIndex.open(behaviorIndexPath(dataDir));
    assert(built.status === "open");
    built.index.close();
    const blocker = new DatabaseSync(
      await Deno.realPath(behaviorIndexPath(dataDir)),
    );
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const data = await run(configDir, dataDir, emptyWorkflowQuery, 3, {
        indexBusyTimeoutMs: 0,
      });
      assertEquals(data.results.map((r) => r.name), ["backup", "deploy"]);
      assertEquals(data.skipped, []);
      blocker.exec("ROLLBACK");
    } finally {
      blocker.close();
    }
  });
});

Deno.test("crossWorkspaceWorkflowSearch: forgets workflow rows of a workspace no longer registered", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const infra = join(dir, "repos", "infra");
    const apps = join(dir, "repos", "apps");
    await makeRepo(infra, { "deploy": workflow("deploy", callsDb) });
    await makeRepo(apps, { "build": workflow("build", callsDb) });
    await registerRepos(configDir, { infra, apps });
    await run(configDir, dataDir);

    await new WorkspaceRegistryFileRepository(configDir).update((r) =>
      r.remove("apps")
    );
    const data = await run(configDir, dataDir);

    assertEquals(data.results.map((r) => r.name), ["deploy"]);
    const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
    assert(opened.status === "open");
    using index = opened.index;
    assertEquals(index.workflowWorkspaceFolders(), [infra]);
  });
});

Deno.test("crossWorkspaceWorkflowSearch and crossWorkspaceBehaviorSearch: share one index file and each stays correct", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repo = join(dir, "repos", "infra");
    await makeRepo(repo, { "deploy": workflow("deploy", callsDb) });
    await write(
      join(repo, "models", "t", "db.yaml"),
      `id: ${crypto.randomUUID()}\nname: db\nversion: 1\n`,
    );
    await registerRepos(configDir, { infra: repo });

    const behaviors = async () => {
      using deps = createCrossWorkspaceSearchDeps({
        configDir,
        dataDir,
        indexClock: settledClock,
      });
      let data: CrossWorkspaceSearchData | undefined;
      for await (
        const event of crossWorkspaceBehaviorSearch(ctx, deps, {
          query: emptyBehaviorQuery,
          workspaces: "all",
        })
      ) {
        if (event.kind === "completed") data = event.data;
      }
      assert(data);
      return data.results.map((r) => r.name);
    };
    const workflows = async () =>
      (await run(configDir, dataDir)).results.map((r) => r.name);

    for (let round = 0; round < 2; round++) {
      assertEquals(await behaviors(), ["db"]);
      assertEquals(await workflows(), ["deploy"]);
    }
    const opened = BehaviorIndex.open(behaviorIndexPath(dataDir));
    assert(opened.status === "open");
    using index = opened.index;
    assertEquals(index.workspaceFolders(), [repo]);
    assertEquals(index.workflowWorkspaceFolders(), [repo]);
  });
});

Deno.test("crossWorkspaceWorkflowSearch: uses:<type> follows a step's definition name to its type, read fresh from the definition file on every search", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repo = join(dir, "repos", "infra");
    await makeRepo(repo, {
      "backup": workflow("backup", callsDb),
      "deploy-web": workflow("deploy-web", syncsS3),
    });
    const defined = (type: string) =>
      join(repo, "models", ...type.split("/"), "db.yaml");
    const dbText = `id: ${crypto.randomUUID()}\nname: db\nversion: 1\n`;
    await write(defined("@swamp/aws/rds"), dbText);
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      r.register({
        name: "infra",
        path: repo,
        createdAt: "2026-10-14T10:00:00.000Z",
        origin: "imported",
      });
    });
    const uses = async (text: string) => {
      const data = await run(
        configDir,
        dataDir,
        parseWorkflowQuery(text),
        10,
      );
      assertEquals(data.scanned[0].unresolvedDefinitionTypes, undefined);
      return data.results.map((r) => [r.name, r.typesFromDefinitions]);
    };

    assertEquals(await uses("uses:@swamp/aws"), [
      ["backup", ["@swamp/aws/rds"]],
      ["deploy-web", []],
    ]);
    // warm: both kinds of row exist, and the workflow file is untouched
    assertEquals(await uses("uses:@swamp/aws/rds"), [
      ["backup", ["@swamp/aws/rds"]],
    ]);

    await Deno.remove(defined("@swamp/aws/rds"));
    await write(defined("command/shell"), dbText);
    assertEquals(await uses("uses:@swamp/aws/rds"), []);
    assertEquals(await uses("uses:command"), [["backup", ["command/shell"]]]);
  });
});

Deno.test("crossWorkspaceWorkflowSearch: a workspace whose definitions exceed the scan limits still answers with its direct types", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const repo = join(dir, "repos", "infra");
    await makeRepo(repo, {
      "backup": workflow("backup", callsDb),
      "deploy-web": workflow("deploy-web", syncsS3),
    });
    for (const name of ["db", "a", "b", "c"]) {
      await write(
        join(repo, "models", "command", "shell", `${name}.yaml`),
        `id: ${crypto.randomUUID()}\nname: ${name}\nversion: 1\n`,
      );
    }
    await new WorkspaceRegistryFileRepository(configDir).update((r) => {
      r.register({
        name: "infra",
        path: repo,
        createdAt: "2026-10-14T10:00:00.000Z",
        origin: "imported",
      });
    });

    const data = await run(
      configDir,
      dataDir,
      parseWorkflowQuery("uses:@swamp/aws"),
      3,
    );
    assertEquals(data.results.map((r) => r.name), ["deploy-web"]);
    assertEquals(data.skipped, []);
    assertEquals(data.scanned[0].unresolvedDefinitionTypes, {
      reason: "too_large",
      limit: { name: "files", value: 3 },
    });
  });
});
