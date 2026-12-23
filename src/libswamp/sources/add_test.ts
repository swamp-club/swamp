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
import { join, resolve } from "@std/path";
import { sourceAdd, type SourceAddDeps } from "./add.ts";
import { createLibSwampContext } from "../context.ts";
import type {
  ExtensionKind,
  SwampSource,
  SwampSourcesConfig,
} from "../../domain/repo/swamp_sources.ts";
import type { SourceModifyEvent } from "./source_events.ts";

interface TestDeps extends SourceAddDeps {
  written: SwampSourcesConfig | null;
}

function createTestDeps(
  options: {
    existing?: SwampSourcesConfig | null;
    resolveKinds?: (source: SwampSource) => ExtensionKind[];
    hasApps?: (source: SwampSource) => boolean;
    expandSource?: (source: SwampSource) => SwampSource[];
    defaultKindDirs?: string[];
  } = {},
): TestDeps {
  const state = { written: null as SwampSourcesConfig | null };
  return {
    readSources: () => Promise.resolve(options.existing ?? null),
    writeSources: (config) => {
      state.written = config;
      return Promise.resolve();
    },
    resolveKinds: (source) =>
      Promise.resolve(options.resolveKinds?.(source) ?? ["models"]),
    hasApps: (source) => Promise.resolve(options.hasApps?.(source) ?? false),
    expandSource: (source) =>
      Promise.resolve(options.expandSource?.(source) ?? [source]),
    resolveSkills: () => Promise.resolve([]),
    copySkills: () => Promise.resolve([]),
    cleanupSkills: () => Promise.resolve(),
    resolveDir: (path) => resolve("/repo", path),
    defaultKindDirs: (options.defaultKindDirs ?? []).map((dir) =>
      resolve("/repo", dir)
    ),
    get written() {
      return state.written;
    },
  };
}

async function collectEvents(
  gen: AsyncIterable<SourceModifyEvent>,
): Promise<SourceModifyEvent[]> {
  const events: SourceModifyEvent[] = [];
  for await (const event of gen) {
    events.push(event);
  }
  return events;
}

function findCompleted(events: SourceModifyEvent[]) {
  return events.find((e) => e.kind === "completed");
}

function findError(events: SourceModifyEvent[]) {
  return events.find((e) => e.kind === "error");
}

const ctx = createLibSwampContext({});

Deno.test("sourceAdd: adds a new source when resolver reports kinds", async () => {
  const deps = createTestDeps({ resolveKinds: () => ["models"] });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/some/valid/path"),
  );

  const completed = findCompleted(events);
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.action, "added");
    assertEquals(completed.data.path, "/some/valid/path");
    assertEquals(completed.data.totalSources, 1);
  }
  assertEquals(deps.written?.sources.length, 1);
});

Deno.test("sourceAdd: adds to existing sources", async () => {
  const deps = createTestDeps({
    existing: { sources: [{ path: "/existing" }] },
    resolveKinds: () => ["models"],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/new-source"),
  );

  const completed = findCompleted(events);
  if (completed?.kind === "completed") {
    assertEquals(completed.data.totalSources, 2);
  }
  assertEquals(deps.written?.sources.length, 2);
});

Deno.test("sourceAdd: adds with only filter", async () => {
  const deps = createTestDeps({ resolveKinds: () => ["vaults"] });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/vaults-src", ["vaults"]),
  );

  const completed = findCompleted(events);
  if (completed?.kind === "completed") {
    assertEquals(completed.data.only, ["vaults"]);
  }
  assertEquals(deps.written?.sources[0].only, ["vaults"]);
});

Deno.test("sourceAdd: rejects duplicate path", async () => {
  const deps = createTestDeps({
    existing: { sources: [{ path: "/dup" }] },
    resolveKinds: () => ["models"],
  });
  const events = await collectEvents(sourceAdd(ctx, deps, "/dup"));

  const error = findError(events);
  assertEquals(error?.kind, "error");
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: rejects empty path", async () => {
  const deps = createTestDeps();
  const events = await collectEvents(sourceAdd(ctx, deps, ""));

  const error = findError(events);
  assertEquals(error?.kind, "error");
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: rejects path that matches a default kind dir", async () => {
  const deps = createTestDeps({
    defaultKindDirs: ["extensions/models", "extensions/vaults"],
    resolveKinds: () => ["models"],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "extensions/models"),
  );

  const error = findError(events);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(error.error.message, "already scanned");
  }
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: rejects path with leading ./ that normalizes to default dir", async () => {
  const deps = createTestDeps({
    defaultKindDirs: ["extensions/models"],
    resolveKinds: () => ["models"],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "./extensions/models"),
  );

  const error = findError(events);
  assertEquals(error?.kind, "error");
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: allows another repo's dir and a folder inside a default dir", async () => {
  for (
    const path of [
      resolve("/other/extensions/models"),
      "../other/extensions/models",
      "extensions/models/nested",
    ]
  ) {
    const deps = createTestDeps({
      defaultKindDirs: ["extensions/models"],
      resolveKinds: () => ["models"],
    });
    const events = await collectEvents(sourceAdd(ctx, deps, path));

    assertEquals(findCompleted(events)?.kind, "completed", path);
  }
});

Deno.test("sourceAdd: allows path that does not overlap default dirs", async () => {
  const deps = createTestDeps({
    defaultKindDirs: ["extensions/models", "extensions/vaults"],
    resolveKinds: () => ["models"],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/external/shared-extensions"),
  );

  const completed = findCompleted(events);
  assertEquals(completed?.kind, "completed");
});

Deno.test("sourceAdd: rejects concrete path that resolves to zero kinds", async () => {
  const deps = createTestDeps({ resolveKinds: () => [] });
  const events = await collectEvents(sourceAdd(ctx, deps, "/empty"));

  const error = findError(events);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(error.error.message, "No extensions or apps found");
    assertStringIncludes(error.error.message, "/empty");
  }
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: accepts a concrete path that holds only apps", async () => {
  const deps = createTestDeps({ resolveKinds: () => [], hasApps: () => true });
  const events = await collectEvents(sourceAdd(ctx, deps, "/apps-only"));

  assertEquals(findCompleted(events)?.kind, "completed");
  assertEquals(deps.written, { sources: [{ path: "/apps-only" }] });
});

Deno.test("sourceAdd: rejection names apps among what it looked for", async () => {
  const deps = createTestDeps({ resolveKinds: () => [], hasApps: () => false });
  const events = await collectEvents(sourceAdd(ctx, deps, "/nothing"));

  const error = findError(events);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(error.error.message, "No extensions or apps found");
    assertStringIncludes(
      error.error.message,
      "extensions/apps/<folder>/app.yaml",
    );
  }
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: accepts apps under --only, since the app catalog ignores only", async () => {
  const deps = createTestDeps({ resolveKinds: () => [], hasApps: () => true });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/apps-only", ["vaults"]),
  );

  assertEquals(findCompleted(events)?.kind, "completed");
  assertEquals(deps.written, {
    sources: [{ path: "/apps-only", only: ["vaults"] }],
  });
});

Deno.test("sourceAdd: rejection names probed kinds so --only mismatches are self-diagnosable", async () => {
  const deps = createTestDeps({ resolveKinds: () => [] });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/models-only-repo", ["vaults"]),
  );

  const error = findError(events);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(error.error.message, "vaults");
  }
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: rejection does NOT leak all kinds when --only is set", async () => {
  const deps = createTestDeps({ resolveKinds: () => [] });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/src", ["vaults"]),
  );

  const error = findError(events);
  if (error?.kind === "error") {
    // only the requested kind appears in the expected list, so the message does
    // not suggest all kinds when the user narrowed via --only
    const msg = error.error.message;
    assertStringIncludes(msg, "vaults");
    assertEquals(msg.includes("models"), false);
    assertEquals(msg.includes("drivers"), false);
  }
});

Deno.test("sourceAdd: allows unexpanded glob (pre-population workflow)", async () => {
  const deps = createTestDeps({
    resolveKinds: () => [],
    expandSource: () => [],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/prefix/*"),
  );

  const completed = findCompleted(events);
  assertEquals(
    completed?.kind,
    "completed",
    "unexpanded glob should be allowed",
  );
  assertEquals(deps.written?.sources[0].path, "/prefix/*");
});

Deno.test("sourceAdd: rejects glob with expansions but zero kinds", async () => {
  const deps = createTestDeps({
    resolveKinds: () => [],
    expandSource: () => [
      { path: "/matched/a" },
      { path: "/matched/b" },
    ],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/matched/*"),
  );

  const error = findError(events);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(error.error.message, "glob");
    assertStringIncludes(error.error.message, "2");
  }
  assertEquals(deps.written, null);
});

Deno.test("sourceAdd: accepts glob when only an app makes it contribute", async () => {
  const deps = createTestDeps({
    resolveKinds: () => [],
    hasApps: () => true,
    expandSource: () => [{ path: "/matched/a" }, { path: "/matched/b" }],
  });
  const events = await collectEvents(sourceAdd(ctx, deps, "/matched/*"));

  assertEquals(findCompleted(events)?.kind, "completed");
});

Deno.test("sourceAdd: glob rejection names apps among what each path lacks", async () => {
  const deps = createTestDeps({
    resolveKinds: () => [],
    expandSource: () => [{ path: "/matched/a" }],
  });
  const events = await collectEvents(sourceAdd(ctx, deps, "/matched/*"));

  const error = findError(events);
  assertEquals(error?.kind, "error");
  if (error?.kind === "error") {
    assertStringIncludes(
      error.error.message,
      "extensions/apps/<folder>/app.yaml",
    );
  }
});

Deno.test("sourceAdd: accepts glob when at least one expansion contributes kinds", async () => {
  const deps = createTestDeps({
    resolveKinds: () => ["models"],
    expandSource: () => [
      { path: "/matched/a" },
      { path: "/matched/b" },
      { path: "/matched/c" },
    ],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/matched/*"),
  );

  const completed = findCompleted(events);
  assertEquals(completed?.kind, "completed");
});

import { createSourceAddDeps } from "./add.ts";

async function withTempRepo(
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const tmp = await Deno.makeTempDir({ prefix: "swamp_sa_" });
  try {
    await fn(tmp);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

Deno.test("sourceAdd e2e: standard-layout repo with extensions/models/", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "src-root");
    await Deno.mkdir(join(src, "extensions", "models"), { recursive: true });
    await Deno.writeTextFile(
      join(src, "extensions", "models", "m.ts"),
      'export const model = { type: "@r/m" };',
    );
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd e2e: non-standard layout — loose model.ts at root", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "loose");
    await Deno.mkdir(src, { recursive: true });
    await Deno.writeTextFile(
      join(src, "m.ts"),
      'export const model = { type: "@r/m" };',
    );
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd e2e: reporter's case — extensions/models/ as source path", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "sister", "extensions", "models");
    await Deno.mkdir(src, { recursive: true });
    await Deno.writeTextFile(
      join(src, "m.ts"),
      'export const model = { type: "@r/m" };',
    );
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(
      findCompleted(events)?.kind,
      "completed",
      "reporter's case should now succeed",
    );
  });
});

Deno.test("sourceAdd e2e: a source under an underscore-prefixed ancestor is added (swamp-club#3780)", async () => {
  await withTempRepo(async (repo) => {
    // GitHub ARC runners check out under /actions-runner/_work/.
    const src = join(repo, "_work", "sister", "extensions", "models");
    await Deno.mkdir(src, { recursive: true });
    await Deno.writeTextFile(
      join(src, "m.ts"),
      'export const model = { type: "@r/m" };',
    );
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src, ["models"]));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd e2e: empty directory is rejected", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "empty");
    await Deno.mkdir(src, { recursive: true });
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    const error = findError(events);
    assertEquals(error?.kind, "error");
  });
});

Deno.test("sourceAdd e2e: --only mismatch against models-only source is rejected", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "m-only");
    await Deno.mkdir(join(src, "extensions", "models"), { recursive: true });
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(
      sourceAdd(ctx, deps, src, ["vaults"]),
    );
    const error = findError(events);
    assertEquals(error?.kind, "error");
    if (error?.kind === "error") {
      assertStringIncludes(error.error.message, "vaults");
    }
  });
});

async function writeApp(sourceDir: string): Promise<void> {
  const appDir = join(sourceDir, "extensions", "apps", "hello");
  await Deno.mkdir(appDir, { recursive: true });
  await Deno.writeTextFile(
    join(appDir, "app.yaml"),
    "name: '@acme/hello'\ntitle: Hello\nbridge: 1\ncapabilities: [runs:read]\n",
  );
}

Deno.test("sourceAdd e2e: an apps-only extension is added", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "apps-only");
    await writeApp(src);
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd e2e: a relative apps-only path resolves from the repository", async () => {
  await withTempRepo(async (repo) => {
    await writeApp(join(repo, "rel-apps"));
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, "rel-apps"));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd e2e: an apps folder without an app.yaml is still rejected", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "no-descriptor");
    await Deno.mkdir(join(src, "extensions", "apps", "hello"), {
      recursive: true,
    });
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(findError(events)?.kind, "error");
  });
});

Deno.test({
  name:
    "sourceAdd e2e: an unreadable apps folder with no kinds is refused, not thrown",
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: async () => {
    await withTempRepo(async (repo) => {
      const src = join(repo, "unreadable-apps");
      await writeApp(src);
      const appsDir = join(src, "extensions", "apps");
      await Deno.chmod(appsDir, 0o000);
      try {
        const deps = await createSourceAddDeps(repo);
        const events = await collectEvents(sourceAdd(ctx, deps, src));
        const error = findError(events);
        assertEquals(error?.kind, "error");
        if (error?.kind === "error") {
          assertStringIncludes(
            error.error.message,
            "No extensions or apps found",
          );
        }
      } finally {
        await Deno.chmod(appsDir, 0o755);
      }
    });
  },
});

Deno.test("sourceAdd e2e: a source with models and apps is added as before", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "models-and-apps");
    await Deno.mkdir(join(src, "extensions", "models"), { recursive: true });
    await Deno.writeTextFile(
      join(src, "extensions", "models", "m.ts"),
      'export const model = { type: "@r/m" };',
    );
    await writeApp(src);
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd e2e: mixed layout — standard wins, loose files ignored", async () => {
  await withTempRepo(async (repo) => {
    const src = join(repo, "mixed");
    await Deno.mkdir(join(src, "extensions", "models"), { recursive: true });
    await Deno.writeTextFile(
      join(src, "extensions", "models", "m.ts"),
      'export const model = { type: "@r/m" };',
    );
    await Deno.writeTextFile(
      join(src, "loose.ts"),
      'export const model = { type: "@r/loose" };',
    );
    const deps = await createSourceAddDeps(repo);
    const events = await collectEvents(sourceAdd(ctx, deps, src));
    assertEquals(findCompleted(events)?.kind, "completed");
  });
});

Deno.test("sourceAdd: copies skills and records installedSkills on source entry", async () => {
  const deps = createTestDeps({
    resolveKinds: () => ["models"],
  });
  (deps as unknown as Record<string, unknown>).resolveSkills = () =>
    Promise.resolve([{ name: "my-skill", absolutePath: "/src/my-skill" }]);
  (deps as unknown as Record<string, unknown>).copySkills = () =>
    Promise.resolve(["my-skill"]);
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/some/path"),
  );
  const completed = findCompleted(events);
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.installedSkills, ["my-skill"]);
  }
  assertEquals(deps.written?.sources[0].installedSkills, ["my-skill"]);
});

Deno.test("sourceAdd: does not set installedSkills when no skills resolved", async () => {
  const deps = createTestDeps({
    resolveKinds: () => ["models"],
  });
  const events = await collectEvents(
    sourceAdd(ctx, deps, "/some/path"),
  );
  const completed = findCompleted(events);
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.installedSkills, undefined);
  }
  assertEquals(deps.written?.sources[0].installedSkills, undefined);
});
