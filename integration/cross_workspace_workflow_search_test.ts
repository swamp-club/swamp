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
import { dirname, join } from "@std/path";
import {
  emptyWorkflowQuery,
  parseWorkflowQuery,
  type WorkflowQuery,
} from "../src/domain/workflows/workflow_query.ts";
import { DEFAULT_DEFINITION_SCAN_LIMITS } from "../src/infrastructure/persistence/definition_scan_source.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createCrossWorkspaceWorkflowSearchDeps,
  crossWorkspaceWorkflowSearch,
  type CrossWorkspaceWorkflowSearchData,
} from "../src/libswamp/workspace/cross_workspace_workflow_search.ts";

const ctx = createLibSwampContext();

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
): Promise<CrossWorkspaceWorkflowSearchData> {
  const deps = createCrossWorkspaceWorkflowSearchDeps({
    configDir,
    dataDir,
    limits: { ...DEFAULT_DEFINITION_SCAN_LIMITS, maxFiles: 3 },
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
