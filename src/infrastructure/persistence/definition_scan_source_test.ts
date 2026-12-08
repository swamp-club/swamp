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

import { closeSync, constants as fsConstants, openSync } from "node:fs";
import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
  listDefinitionFiles,
  listWorkflowFiles,
  liveFileReader,
  liveWorkflowReader,
  readListedDefinition,
  readListedWorkflow,
  scanWorkspace,
  statListedFile,
} from "./definition_scan_source.ts";
import type { WorkspaceBehaviors } from "../../domain/models/workspace_behavior_source.ts";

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

function definitionYaml(name: string, extra = ""): string {
  return `id: ${crypto.randomUUID()}\nname: ${name}\nversion: 1\n${extra}`;
}

async function makeRepo(dir: string, marker = "swampVersion: '1'\n") {
  await write(join(dir, ".swamp.yaml"), marker);
}

function limits(
  overrides: Partial<DefinitionScanLimits>,
): DefinitionScanLimits {
  return { ...DEFAULT_DEFINITION_SCAN_LIMITS, ...overrides };
}

function scan(
  folder: string,
  overrides: Partial<DefinitionScanLimits> = {},
): Promise<WorkspaceBehaviors> {
  return new DefinitionScanSource(limits(overrides)).summaries({
    name: "infra",
    folder,
  });
}

function scanned(result: WorkspaceBehaviors) {
  assert(result.kind === "scanned", `expected scanned, got ${result.kind}`);
  return result;
}

function names(result: WorkspaceBehaviors): string[] {
  return scanned(result).summaries.map((s) => s.name);
}

function mkfifo(path: string): void {
  const lib = Deno.dlopen(
    Deno.build.os === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
    { mkfifo: { parameters: ["buffer", "u32"], result: "i32" } },
  );
  try {
    const status = lib.symbols.mkfifo(
      new TextEncoder().encode(`${path}\0`),
      0o600,
    );
    assertEquals(status, 0, `mkfifo ${path}`);
  } finally {
    lib.close();
  }
}

// a fail-safe, not a timing assertion: without it a reader blocked in its
// open would hang the suite, so the watchdog wakes it by opening a writer
async function settlesWithoutAWriter<T>(
  fifo: string,
  work: () => Promise<T>,
): Promise<T> {
  let writer: number | undefined;
  const watchdog = setTimeout(() => {
    writer = openSync(fifo, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
  }, 30_000);
  try {
    const result = await work();
    assertEquals(
      writer,
      undefined,
      "the read blocked until a writer opened the FIFO",
    );
    return result;
  } finally {
    clearTimeout(watchdog);
    if (writer !== undefined) closeSync(writer);
  }
}

Deno.test("DefinitionScanSource: a definition becomes a summary of its workspace", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(
      join(dir, "models", "@swamp", "echo", "web.yaml"),
      definitionYaml(
        "web",
        [
          "typeVersion: 2",
          "description: the web tier",
          "tags:",
          "  env: prod",
          "methods:",
          "  run:",
          "    arguments:",
          "      secret: hunter2",
        ].join("\n"),
      ),
    );

    const result = scanned(await scan(dir));

    assertEquals(result.workspace, { name: "infra", folder: dir });
    assertEquals(result.brokenFiles, 0);
    assertEquals(result.summaries.length, 1);
    const [summary] = result.summaries;
    assertEquals(summary.workspace, { name: "infra", folder: dir });
    assertEquals(summary.name, "web");
    assertEquals(summary.type, "@swamp/echo");
    assertEquals(summary.typeVersion, "2");
    assertEquals(summary.description, "the web tier");
    assertEquals(summary.tags, { env: "prod" });
    assertEquals(summary.methodOverrides, ["run"]);
    assertEquals(summary.methods, undefined);
    assert(!JSON.stringify(summary).includes("hunter2"));
  });
});

Deno.test("DefinitionScanSource: a declared type wins over the folder path", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(
      join(dir, "models", "misc", "a.yaml"),
      definitionYaml("a", "type: '@swamp/aws/ec2'\n"),
    );
    const [summary] = scanned(await scan(dir)).summaries;
    assertEquals(summary.type, "@swamp/aws/ec2");
  });
});

Deno.test("DefinitionScanSource: the summary folder is the workspace's real path", async () => {
  await withTempDir(async (dir) => {
    const real = join(dir, "real");
    await makeRepo(real);
    await write(join(real, "models", "t", "a.yaml"), definitionYaml("a"));
    const link = join(dir, "link");
    await Deno.symlink(real, link, { type: "dir" });

    const result = scanned(await scan(link));

    assertEquals(result.workspace.folder, real);
    assertEquals(result.summaries[0].workspace?.folder, real);
  });
});

Deno.test("DefinitionScanSource: files are read in sorted walk order", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    for (const path of ["b/z.yaml", "a/y.yaml", "a/x.yaml", "c.yaml"]) {
      await write(
        join(dir, "models", ...path.split("/")),
        definitionYaml(path.replace(/[/.]/g, "-"), "type: t\n"),
      );
    }
    assertEquals(names(await scan(dir)), [
      "a-x-yaml",
      "a-y-yaml",
      "b-z-yaml",
      "c-yaml",
    ]);
  });
});

Deno.test("DefinitionScanSource: only .yaml files are read, and auto-definitions are left out", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(join(dir, "models", "t", "b.yml"), definitionYaml("b"));
    await write(join(dir, "models", "t", "notes.txt"), "hello");
    await write(
      join(dir, ".swamp", "auto-definitions", "t", "auto.yaml"),
      definitionYaml("auto"),
    );
    assertEquals(names(await scan(dir)), ["a"]);
  });
});

Deno.test("DefinitionScanSource: an empty file is skipped and not counted broken", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "empty.yaml"), "");
    const result = scanned(await scan(dir));
    assertEquals(result.summaries, []);
    assertEquals(result.brokenFiles, 0);
  });
});

Deno.test("DefinitionScanSource: broken files are counted, not returned", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(join(dir, "models", "t", "b.yaml"), "this: is: not: [");
    await write(join(dir, "models", "t", "c.yaml"), "name: no-id\n");
    const result = scanned(await scan(dir));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 2);
  });
});

Deno.test("DefinitionScanSource: a file holding a YAML alias is counted broken, so nested aliases under inputs cannot stall the scan", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    const lines = [
      "inputs:",
      "  properties:",
      "    l0: &l0 {type: string}",
    ];
    for (let i = 1; i <= 20; i++) {
      const fields = "abcdefghij".split("").map((c) => `${c}: *l${i - 1}`);
      lines.push(`    l${i}: &l${i} {properties: {${fields.join(", ")}}}`);
    }
    await write(
      join(dir, "models", "t", "bomb.yaml"),
      definitionYaml("bomb", lines.join("\n") + "\n"),
    );
    await write(
      join(dir, "models", "t", "anchor.yaml"),
      definitionYaml("anchor", "tags: &t {env: prod}\n"),
    );
    const result = scanned(await scan(dir));
    assertEquals(result.summaries.map((s) => s.name), ["a", "anchor"]);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a file with a duplicated key is counted broken, top-level or nested", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(
      join(dir, "models", "t", "top.yaml"),
      definitionYaml("top", "name: again\n"),
    );
    await write(
      join(dir, "models", "t", "nested.yaml"),
      definitionYaml("nested", "globalArguments:\n  k: 1\n  k: 2\n"),
    );
    await write(
      join(dir, "models", "t", "flow.yaml"),
      definitionYaml("flow", "globalArguments: {k: 1, k: 2}\n"),
    );
    const result = scanned(await scan(dir));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 3);
  });
});

Deno.test("DefinitionScanSource: a file nested past the parsers' stacks is one broken file, not an unreadable workspace", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    const depth = 100_000;
    await write(
      join(dir, "models", "t", "deep.yaml"),
      definitionYaml(
        "deep",
        `globalArguments:\n  deep: ${"[".repeat(depth)}${"]".repeat(depth)}\n`,
      ),
    );
    const result = scanned(await scan(dir));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a file over the size limit is counted broken", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(
      join(dir, "models", "t", "big.yaml"),
      definitionYaml("big", `description: ${"x".repeat(2048)}\n`),
    );
    const result = scanned(await scan(dir, { maxFileBytes: 1024 }));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a file link inside the workspace is read", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "shared", "a.yaml"), definitionYaml("a"));
    await Deno.mkdir(join(dir, "models", "t"), { recursive: true });
    await Deno.symlink(
      join(dir, "shared", "a.yaml"),
      join(dir, "models", "t", "a.yaml"),
      { type: "file" },
    );
    const result = scanned(await scan(dir));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 0);
  });
});

Deno.test("DefinitionScanSource: a file link leaving the workspace is counted broken, not read", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await makeRepo(repo);
    await write(join(dir, "outside.yaml"), definitionYaml("outside"));
    await Deno.mkdir(join(repo, "models", "t"), { recursive: true });
    await Deno.symlink(
      join(dir, "outside.yaml"),
      join(repo, "models", "t", "escape.yaml"),
      { type: "file" },
    );
    const result = scanned(await scan(repo));
    assertEquals(result.summaries, []);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a .yaml link to a folder is counted broken, not read", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await Deno.mkdir(join(dir, "elsewhere"), { recursive: true });
    await Deno.mkdir(join(dir, "models", "t"), { recursive: true });
    await Deno.symlink(
      join(dir, "elsewhere"),
      join(dir, "models", "t", "folder.yaml"),
      { type: "dir" },
    );
    const result = scanned(await scan(dir));
    assertEquals(result.summaries, []);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a broken link whose path names an I/O error code is still one broken file", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "EPERM-repo");
    await makeRepo(repo);
    await write(join(repo, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(join(dir, "EACCES", "outside.yaml"), definitionYaml("outside"));
    await Deno.symlink(
      join(repo, "models", "gone.yaml"),
      join(repo, "models", "t", "EIO.yaml"),
      { type: "file" },
    );
    await Deno.symlink(
      join(dir, "EACCES", "outside.yaml"),
      join(repo, "models", "t", "escape.yaml"),
      { type: "file" },
    );
    const result = scanned(await scan(repo));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 2);
  });
});

Deno.test("DefinitionScanSource: a looping link named after an error code is one broken file, not an unreadable workspace", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "GEIO-infra");
    await makeRepo(repo);
    await write(join(repo, "models", "t", "a.yaml"), definitionYaml("a"));
    const loop = join(repo, "models", "t", "EIO.yaml");
    await Deno.symlink(loop, loop, { type: "file" });
    const result = scanned(await scan(repo));
    assertEquals(result.summaries.map((s) => s.name), ["a"]);
    assertEquals(result.brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a workspace whose files add up past the total byte limit is skipped whole", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    for (const name of ["a", "b", "c"]) {
      await write(
        join(dir, "models", "t", `${name}.yaml`),
        definitionYaml(name, `description: ${"x".repeat(400)}\n`),
      );
    }
    assertEquals(
      names(await scan(dir, { maxTotalBytes: 3 * 1024 })),
      ["a", "b", "c"],
    );
    assertEquals(await scan(dir, { maxTotalBytes: 1024 }), {
      kind: "skipped",
      workspace: { name: "infra", folder: dir },
      reason: "too_large",
      limit: { name: "bytes", value: 1024 },
    });
  });
});

Deno.test("DefinitionScanSource: a dangling file link is counted broken", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await Deno.mkdir(join(dir, "models", "t"), { recursive: true });
    await Deno.symlink(
      join(dir, "models", "gone.yaml"),
      join(dir, "models", "t", "dangling.yaml"),
      { type: "file" },
    );
    assertEquals(scanned(await scan(dir)).brokenFiles, 1);
  });
});

Deno.test("DefinitionScanSource: a linked folder is not descended", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "shared", "t", "a.yaml"), definitionYaml("a"));
    await Deno.mkdir(join(dir, "models"), { recursive: true });
    await Deno.symlink(join(dir, "shared", "t"), join(dir, "models", "t"), {
      type: "dir",
    });
    const result = scanned(await scan(dir));
    assertEquals(result.summaries, []);
    assertEquals(result.brokenFiles, 0);
  });
});

Deno.test("DefinitionScanSource: a workspace without models/ has no summaries", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    const result = scanned(await scan(dir));
    assertEquals(result.summaries, []);
    assertEquals(result.brokenFiles, 0);
  });
});

Deno.test("DefinitionScanSource: a missing folder is skipped as missing", async () => {
  await withTempDir(async (dir) => {
    const result = await scan(join(dir, "gone"));
    assertEquals(result, {
      kind: "skipped",
      workspace: { name: "infra", folder: join(dir, "gone") },
      reason: "missing",
    });
  });
});

Deno.test("DefinitionScanSource: a workspace path under a file is skipped as missing", async () => {
  await withTempDir(async (dir) => {
    await write(join(dir, "file"), "x");
    const result = await scan(join(dir, "file", "repo"));
    assert(result.kind === "skipped");
    assertEquals(result.reason, "missing");
  });
});

Deno.test("DefinitionScanSource: a folder without .swamp.yaml is skipped as not_a_repo", async () => {
  await withTempDir(async (dir) => {
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    const result = await scan(dir);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "not_a_repo");
  });
});

Deno.test("DefinitionScanSource: a workspace path that is a file is skipped as not_a_repo", async () => {
  await withTempDir(async (dir) => {
    await write(join(dir, "file"), "x");
    const result = await scan(join(dir, "file"));
    assert(result.kind === "skipped");
    assertEquals(result.reason, "not_a_repo");
  });
});

Deno.test("DefinitionScanSource: an unparseable or non-mapping .swamp.yaml is skipped as not_a_repo", async () => {
  for (const marker of ["a: b: [", "- a\n- b\n", ""]) {
    await withTempDir(async (dir) => {
      await makeRepo(dir, marker);
      const result = await scan(dir);
      assert(result.kind === "skipped", JSON.stringify(marker));
      assertEquals(result.reason, "not_a_repo");
    });
  }
});

Deno.test("DefinitionScanSource: a .swamp.yaml that is not a regular file is skipped as not_a_repo", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(join(dir, ".swamp.yaml"));
    const result = await scan(dir);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "not_a_repo");
  });
});

Deno.test("DefinitionScanSource: a .swamp.yaml link leaving the workspace is skipped as not_a_repo", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await write(join(dir, "marker.yaml"), "swampVersion: '1'\n");
    await Deno.mkdir(repo);
    await Deno.symlink(join(dir, "marker.yaml"), join(repo, ".swamp.yaml"), {
      type: "file",
    });
    const result = await scan(repo);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "not_a_repo");
  });
});

Deno.test("DefinitionScanSource: managedConfig set to boolean true is skipped as managed_config", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(
      dir,
      "swampVersion: '1'\ndatastore:\n  type: filesystem\n  managedConfig: true\n",
    );
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    const result = await scan(dir);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "managed_config");
  });
});

Deno.test("DefinitionScanSource: managedConfig other than boolean true reads models/, as swamp does", async () => {
  for (
    const datastore of [
      "  managedConfig: false\n",
      "  managedConfig: 'true'\n",
      "  managedConfig: 'TRUE'\n",
      "  managedConfig: '1'\n",
      "  managedConfig: 1\n",
      "  managedConfig: '${{ env.SWAMP_MANAGED }}'\n",
      "  type: filesystem\n",
    ]
  ) {
    await withTempDir(async (dir) => {
      await makeRepo(dir, `swampVersion: '1'\ndatastore:\n${datastore}`);
      await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
      assertEquals(names(await scan(dir)), ["a"], datastore);
    });
  }
});

Deno.test("readListedDefinition: a file swapped for a link leaving the workspace after listing is broken", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await write(join(repo, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(join(dir, "outside.yaml"), definitionYaml("outside"));
    const listing = await listDefinitionFiles(
      join(repo, "models"),
      DEFAULT_DEFINITION_SCAN_LIMITS,
    );
    assert(listing.kind === "listed");
    const [file] = listing.files;

    await Deno.remove(file.path);
    await Deno.symlink(join(dir, "outside.yaml"), file.path, { type: "file" });

    const read = await readListedDefinition(file, repo, 1024 * 1024);
    assertEquals(read.parse.kind, "broken");
  });
});

Deno.test("readListedDefinition: a folder swapped for a link leaving the workspace after listing is broken", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await write(join(repo, "models", "t", "a.yaml"), definitionYaml("a"));
    await write(join(dir, "outside", "a.yaml"), definitionYaml("outside"));
    const listing = await listDefinitionFiles(
      join(repo, "models"),
      DEFAULT_DEFINITION_SCAN_LIMITS,
    );
    assert(listing.kind === "listed");
    const [file] = listing.files;

    await Deno.remove(join(repo, "models", "t"), { recursive: true });
    await Deno.symlink(join(dir, "outside"), join(repo, "models", "t"), {
      type: "dir",
    });

    const read = await readListedDefinition(file, repo, 1024 * 1024);
    assertEquals(read.parse.kind, "broken");
  });
});

Deno.test({
  name:
    "readListedDefinition: a file swapped for a FIFO after listing is broken, and its open does not block",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "repo");
      await write(join(repo, "models", "t", "a.yaml"), definitionYaml("a"));
      const listing = await listDefinitionFiles(
        join(repo, "models"),
        DEFAULT_DEFINITION_SCAN_LIMITS,
      );
      assert(listing.kind === "listed");
      const [file] = listing.files;

      await Deno.remove(file.path);
      mkfifo(file.path);

      const read = await settlesWithoutAWriter(
        file.path,
        () => readListedDefinition(file, repo, 1024 * 1024),
      );
      assertEquals(read.parse.kind, "broken");
    });
  },
});

Deno.test({
  name:
    "readListedDefinition: a file swapped for a link to a FIFO in the workspace after listing is broken, and its open does not block",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "repo");
      await write(join(repo, "models", "t", "a.yaml"), definitionYaml("a"));
      const fifo = join(repo, "pipe");
      mkfifo(fifo);
      const listing = await listDefinitionFiles(
        join(repo, "models"),
        DEFAULT_DEFINITION_SCAN_LIMITS,
      );
      assert(listing.kind === "listed");
      const [file] = listing.files;

      await Deno.remove(file.path);
      await Deno.symlink(fifo, file.path, { type: "file" });

      const read = await settlesWithoutAWriter(
        fifo,
        () => readListedDefinition(file, repo, 1024 * 1024),
      );
      assertEquals(read.parse.kind, "broken");
    });
  },
});

Deno.test({
  name:
    "DefinitionScanSource: a .yaml link to a FIFO in the workspace is one broken file",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      await makeRepo(dir);
      await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
      const fifo = join(dir, "pipe");
      mkfifo(fifo);
      await Deno.symlink(fifo, join(dir, "models", "t", "b.yaml"), {
        type: "file",
      });
      const result = scanned(
        await settlesWithoutAWriter(fifo, () => scan(dir)),
      );
      assertEquals(result.summaries.map((s) => s.name), ["a"]);
      assertEquals(result.brokenFiles, 1);
    });
  },
});

Deno.test({
  name:
    "DefinitionScanSource: a .swamp.yaml that is a FIFO is skipped as not_a_repo",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const marker = join(dir, ".swamp.yaml");
      mkfifo(marker);
      const result = await settlesWithoutAWriter(marker, () => scan(dir));
      assert(result.kind === "skipped");
      assertEquals(result.reason, "not_a_repo");
    });
  },
});

Deno.test("DefinitionScanSource: a models entry that is a plain file is skipped as unreadable", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models"), "not a folder");
    const result = await scan(dir);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "unreadable");
  });
});

Deno.test("DefinitionScanSource: a models/ link leaving the workspace is skipped as unreadable", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await makeRepo(repo);
    await write(join(dir, "outside", "t", "a.yaml"), definitionYaml("a"));
    await Deno.symlink(join(dir, "outside"), join(repo, "models"), {
      type: "dir",
    });
    const result = await scan(repo);
    assert(result.kind === "skipped");
    assertEquals(result.reason, "unreadable");
  });
});

/** root ignores the mode; only assert where a locked file really cannot be read */
async function lockFiles(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) await Deno.chmod(path, 0o000);
  return await Deno.readFile(paths[0]).then(() => false, () => true);
}

async function unlockFiles(paths: readonly string[]): Promise<void> {
  for (const path of paths) await Deno.chmod(path, 0o644).catch(() => {});
}

Deno.test({
  name:
    "DefinitionScanSource: a definition file that cannot be read is one broken file, and the files after it are still read",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      await makeRepo(dir);
      const locked = join(dir, "models", "t", "a.yaml");
      await write(locked, definitionYaml("a"));
      await write(join(dir, "models", "t", "b.yaml"), definitionYaml("b"));
      await write(join(dir, "models", "t", "c.yaml"), definitionYaml("c"));
      try {
        if (!(await lockFiles([locked]))) return;
        const result = await scan(dir);
        assertEquals(names(result), ["b", "c"]);
        assertEquals(scanned(result).brokenFiles, 1);
      } finally {
        await unlockFiles([locked]);
      }
    });
  },
});

Deno.test({
  name:
    "DefinitionScanSource: a workspace whose every definition file cannot be read is scanned with them all broken",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      await makeRepo(dir);
      const locked = ["a", "b"].map((n) =>
        join(dir, "models", "t", `${n}.yaml`)
      );
      for (const path of locked) await write(path, definitionYaml("x"));
      try {
        if (!(await lockFiles(locked))) return;
        const result = scanned(await scan(dir));
        assertEquals(result.summaries, []);
        assertEquals(result.brokenFiles, 2);
      } finally {
        await unlockFiles(locked);
      }
    });
  },
});

Deno.test("DefinitionScanSource: a models/ folder that cannot be listed is skipped as unreadable", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    const locked = join(dir, "models", "t");
    await write(join(locked, "a.yaml"), definitionYaml("a"));
    await Deno.chmod(locked, 0o000).catch(() => {});
    try {
      // root and Windows ignore the mode: only assert where listing fails
      const listable = await Array.fromAsync(Deno.readDir(locked)).then(
        () => true,
        () => false,
      );
      if (listable) return;
      const result = await scan(dir);
      assert(result.kind === "skipped");
      assertEquals(result.reason, "unreadable");
    } finally {
      await Deno.chmod(locked, 0o755).catch(() => {});
    }
  });
});

Deno.test("DEFAULT_DEFINITION_SCAN_LIMITS: every limit is a positive integer that another limit cannot make unreachable", () => {
  const defaults = DEFAULT_DEFINITION_SCAN_LIMITS;
  for (const [name, value] of Object.entries(defaults)) {
    assert(Number.isInteger(value) && value > 0, `${name} is ${value}`);
  }
  assert(defaults.maxEntries >= defaults.maxFiles);
  assert(defaults.maxTotalBytes >= defaults.maxFileBytes);
});

Deno.test("DefinitionScanSource: a workspace deeper than the depth limit is skipped whole", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "a", "ok.yaml"), definitionYaml("ok"));
    await write(
      join(dir, "models", "b", "c", "d", "deep.yaml"),
      definitionYaml("deep"),
    );
    assertEquals(names(await scan(dir, { maxDepth: 3 })), ["ok", "deep"]);
    assertEquals(await scan(dir, { maxDepth: 2 }), {
      kind: "skipped",
      workspace: { name: "infra", folder: dir },
      reason: "too_large",
      limit: { name: "depth", value: 2 },
    });
  });
});

Deno.test("DefinitionScanSource: a workspace over the file limit is skipped whole", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    for (const name of ["a", "b", "c"]) {
      await write(join(dir, "models", "t", `${name}.yaml`), "broken: [");
    }
    assertEquals(scanned(await scan(dir, { maxFiles: 3 })).brokenFiles, 3);
    const result = await scan(dir, { maxFiles: 2 });
    assert(result.kind === "skipped");
    assertEquals(result.reason, "too_large");
    assertEquals(result.limit, { name: "files", value: 2 });
  });
});

Deno.test("DefinitionScanSource: a workspace over the entry limit is skipped whole, counting non-YAML entries", async () => {
  await withTempDir(async (dir) => {
    await makeRepo(dir);
    await write(join(dir, "models", "t", "a.yaml"), definitionYaml("a"));
    for (let i = 0; i < 5; i++) {
      await write(join(dir, "models", "t", `junk-${i}.txt`), "x");
    }
    // models/ holds t, and t holds six files
    assertEquals(names(await scan(dir, { maxEntries: 7 })), ["a"]);
    const result = await scan(dir, { maxEntries: 6 });
    assert(result.kind === "skipped");
    assertEquals(result.reason, "too_large");
    assertEquals(result.limit, { name: "entries", value: 6 });
  });
});

Deno.test("DefinitionScanSource: one instance scans several workspaces at once", async () => {
  await withTempDir(async (dir) => {
    const repos = ["one", "two", "three"].map((name) => join(dir, name));
    for (const [i, repo] of repos.entries()) {
      await makeRepo(repo);
      await write(join(repo, "models", "t", "a.yaml"), definitionYaml(`d${i}`));
    }
    const source = new DefinitionScanSource();
    const results = await Promise.all(
      repos.map((folder, i) => source.summaries({ name: `w${i}`, folder })),
    );
    assertEquals(results.map(names), [["d0"], ["d1"], ["d2"]]);
    assertEquals(
      results.map((r) => scanned(r).summaries[0].workspace?.name),
      ["w0", "w1", "w2"],
    );
  });
});

async function repoWithThree(dir: string): Promise<void> {
  await makeRepo(dir);
  for (const name of ["a", "b", "c"]) {
    await write(
      join(dir, "models", "command", "shell", `${name}.yaml`),
      definitionYaml(name),
    );
  }
}

function countingReader(reads: string[], onRead: () => void = () => {}) {
  return (scanned: { name: string; folder: string }) => {
    const read = liveFileReader(
      scanned,
      DEFAULT_DEFINITION_SCAN_LIMITS.maxFileBytes,
    );
    return (file: Parameters<ReturnType<typeof liveFileReader>>[0]) => {
      reads.push(file.path);
      onRead();
      return read(file);
    };
  };
}

Deno.test("scanWorkspace: stops between files once its signal aborts, and returns stopped", async () => {
  await withTempDir(async (dir) => {
    await repoWithThree(dir);
    const controller = new AbortController();
    const reads: string[] = [];
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      DEFAULT_DEFINITION_SCAN_LIMITS,
      countingReader(reads, () => controller.abort()),
      controller.signal,
    );
    assertEquals(reads.length, 1);
    assertEquals(scan.result, {
      kind: "stopped",
      workspace: { name: "infra", folder: dir },
    });
  });
});

Deno.test("scanWorkspace: an already aborted signal reads no file", async () => {
  await withTempDir(async (dir) => {
    await repoWithThree(dir);
    const reads: string[] = [];
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      DEFAULT_DEFINITION_SCAN_LIMITS,
      countingReader(reads),
      AbortSignal.abort(),
    );
    assertEquals(reads, []);
    assertEquals(scan.result, {
      kind: "stopped",
      workspace: { name: "infra", folder: dir },
    });
  });
});

Deno.test("scanWorkspace: a signal that never aborts changes nothing", async () => {
  await withTempDir(async (dir) => {
    await repoWithThree(dir);
    const reads: string[] = [];
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      DEFAULT_DEFINITION_SCAN_LIMITS,
      countingReader(reads),
      new AbortController().signal,
    );
    assertEquals(reads.length, 3);
    assertEquals(names(scan.result), ["a", "b", "c"]);
  });
});

function workflowYaml(name: string): string {
  return `id: ${crypto.randomUUID()}
name: ${name}
version: 1
jobs:
  - name: main
    steps:
      - name: s
        task:
          type: model_method
          modelIdOrName: db
          methodName: get
`;
}

async function repoWithBothKinds(dir: string): Promise<void> {
  await makeRepo(dir);
  for (const name of ["a", "b"]) {
    await write(join(dir, "models", "t", `${name}.yaml`), definitionYaml(name));
    await write(
      join(dir, "workflows", `workflow-w${name}.yaml`),
      workflowYaml(`w${name}`),
    );
  }
}

function countingWorkflowReader(
  reads: string[],
  onRead: () => void = () => {},
) {
  return (scanned: { name: string; folder: string }) => {
    const read = liveWorkflowReader(
      scanned,
      DEFAULT_DEFINITION_SCAN_LIMITS.maxFileBytes,
    );
    return (file: Parameters<ReturnType<typeof liveWorkflowReader>>[0]) => {
      reads.push(file.path);
      onRead();
      return read(file);
    };
  };
}

Deno.test("scanWorkspace: one walk returns behaviors and workflows when both are asked for", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      DEFAULT_DEFINITION_SCAN_LIMITS,
      (scanned) =>
        liveFileReader(scanned, DEFAULT_DEFINITION_SCAN_LIMITS.maxFileBytes),
      undefined,
      { workflowReaderFor: countingWorkflowReader([]) },
    );
    assertEquals(names(scan.result), ["a", "b"]);
    assert(scan.workflows?.kind === "scanned");
    assertEquals(scan.workflows.summaries.map((s) => s.name), ["wa", "wb"]);
    assertEquals(scan.workflows.workspace, { name: "infra", folder: dir });
  });
});

Deno.test("scanWorkspace: without a workflow reader, workflows/ is never listed and no workflows are returned", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    for (let i = 0; i < 5; i++) {
      await write(join(dir, "workflows", `note-${i}.txt`), "");
    }
    // models/ holds 3 entries (t/ and two files); workflows/ would cross the limit
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      limits({ maxEntries: 3 }),
      (scanned) =>
        liveFileReader(scanned, DEFAULT_DEFINITION_SCAN_LIMITS.maxFileBytes),
    );
    assertEquals(names(scan.result), ["a", "b"]);
    assertEquals(scan.workflows, undefined);
  });
});

Deno.test("scanWorkspace: the file limit counts both kinds, and a crossed limit skips both", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      limits({ maxFiles: 3 }),
      (scanned) =>
        liveFileReader(scanned, DEFAULT_DEFINITION_SCAN_LIMITS.maxFileBytes),
      undefined,
      { workflowReaderFor: countingWorkflowReader([]) },
    );
    const skipped = {
      kind: "skipped",
      workspace: { name: "infra", folder: dir },
      reason: "too_large",
      limit: { name: "files", value: 3 },
    } as const;
    assertEquals(scan.result, skipped);
    assertEquals(scan.workflows, skipped);
  });
});

Deno.test("scanWorkspace: a signal aborted while reading workflows stops both kinds", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    const controller = new AbortController();
    const reads: string[] = [];
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      DEFAULT_DEFINITION_SCAN_LIMITS,
      (scanned) =>
        liveFileReader(scanned, DEFAULT_DEFINITION_SCAN_LIMITS.maxFileBytes),
      controller.signal,
      {
        workflowReaderFor: countingWorkflowReader(
          reads,
          () => controller.abort(),
        ),
      },
    );
    assertEquals(reads.length, 1);
    const stopped = {
      kind: "stopped",
      workspace: { name: "infra", folder: dir },
    } as const;
    assertEquals(scan.result, stopped);
    assertEquals(scan.workflows, stopped);
  });
});

Deno.test("scanWorkspace: with behaviors off, models/ is never read", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    const reads: string[] = [];
    const scan = await scanWorkspace(
      { name: "infra", folder: dir },
      DEFAULT_DEFINITION_SCAN_LIMITS,
      countingReader(reads),
      undefined,
      { behaviors: false, workflowReaderFor: countingWorkflowReader([]) },
    );
    assertEquals(reads, []);
    assertEquals(names(scan.result), []);
    assert(scan.workflows?.kind === "scanned");
    assertEquals(scan.workflows.summaries.length, 2);
  });
});

Deno.test("readListedWorkflow: a read workflow carries the stat of the file it opened", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    const listing = await listWorkflowFiles(
      join(dir, "workflows"),
      DEFAULT_DEFINITION_SCAN_LIMITS,
    );
    assert(listing.kind === "listed");
    const [file] = listing.files;
    const read = await readListedWorkflow(file, dir, 1024 * 1024);
    assertEquals(read.parse.kind, "workflow");
    const stat = await statListedFile(file.path);
    assert(read.fingerprint !== undefined);
    assertEquals(read.fingerprint, stat.fingerprint);
  });
});

Deno.test("readListedWorkflow: a file that cannot be read within the size limit carries no stat", async () => {
  await withTempDir(async (dir) => {
    await repoWithBothKinds(dir);
    const listing = await listWorkflowFiles(
      join(dir, "workflows"),
      DEFAULT_DEFINITION_SCAN_LIMITS,
    );
    assert(listing.kind === "listed");
    const read = await readListedWorkflow(listing.files[0], dir, 4);
    assertEquals(read.parse.kind, "broken");
    assertEquals(read.fingerprint, undefined);
  });
});
