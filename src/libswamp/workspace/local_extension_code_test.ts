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

import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join, SEPARATOR } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { findLocalExtensionCode } from "./local_extension_code.ts";

const WORKFLOW = "name: deploy\njobs: []\n";

async function withRepo(
  fn: (repo: {
    dir: string;
    write: (path: string, text?: string) => Promise<void>;
    find: (workflowsDir?: string) => Promise<
      { files: readonly string[]; mounts: readonly string[] }
    >;
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_local_code_" });
  try {
    await fn({
      dir,
      write: async (path, text = "export {};\n") => {
        const target = join(dir, path);
        await Deno.mkdir(dirname(target), { recursive: true });
        await Deno.writeTextFile(target, text);
      },
      find: async (workflowsDir = "extensions/workflows") => {
        const { files, mounts } = await findLocalExtensionCode(dir, {
          sourceDirs: KINDS.map((kind) => join(dir, "extensions", kind)),
          workflowsDir: join(dir, workflowsDir),
        });
        return { files: files.map((f) => f.replaceAll("\\", "/")), mounts };
      },
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const KINDS = [
  "models",
  "behaviors",
  "vaults",
  "datastores",
  "reports",
  "webhooks",
];

Deno.test("findLocalExtensionCode: a repo without the dirs holds none", async () => {
  await withRepo(async ({ find }) => {
    assertEquals(await find(), { files: [], mounts: [] });
  });
});

for (const kind of KINDS) {
  Deno.test(`findLocalExtensionCode: names a source file in the ${kind} dir`, async () => {
    await withRepo(async ({ write, find }) => {
      await write(`extensions/${kind}/edge/dns.ts`);
      assertEquals((await find()).files, [`extensions/${kind}/edge/dns.ts`]);
    });
  });
}

Deno.test("findLocalExtensionCode: helpers, tests and links to source files count, and other files do not", async () => {
  await withRepo(async ({ dir, write, find }) => {
    await write("extensions/models/_lib/helper.ts");
    await write("extensions/models/dns_test.ts");
    await write("extensions/models/README.md");
    await write("extensions/models/upstream_extensions.json", "{}");
    await write("elsewhere.ts");
    if (Deno.build.os !== "windows") {
      await Deno.symlink(
        join(dir, "elsewhere.ts"),
        join(dir, "extensions/models/linked.ts"),
        { type: "file" },
      );
    }
    assertEquals((await find()).files, [
      "extensions/models/_lib/helper.ts",
      "extensions/models/dns_test.ts",
      ...(Deno.build.os === "windows" ? [] : ["extensions/models/linked.ts"]),
    ]);
  });
});

Deno.test("findLocalExtensionCode: a file in two of the dirs is named once", async () => {
  await withRepo(async ({ dir, write }) => {
    await write("code/dns.ts");
    const code = await findLocalExtensionCode(dir, {
      sourceDirs: [join(dir, "code"), join(dir, "code")],
      workflowsDir: join(dir, "none"),
    });
    assertEquals(code.files, [`code${SEPARATOR}dns.ts`]);
  });
});

Deno.test("findLocalExtensionCode: names an extension workflow and a YAML file that does not parse", async () => {
  await withRepo(async ({ write, find }) => {
    await write("extensions/workflows/a/deploy.yml", WORKFLOW);
    await write("extensions/workflows/broken.yaml", "a: [\n");
    await write("extensions/workflows/values.yaml", "region: eu\n");
    await write("extensions/workflows/manifest.yaml", WORKFLOW);
    assertEquals((await find()).files, [
      "extensions/workflows/a/deploy.yml",
      "extensions/workflows/broken.yaml",
    ]);
  });
});

Deno.test("findLocalExtensionCode: the repo's own workflows are not extension code when the two dirs are one", async () => {
  await withRepo(async ({ write, find }) => {
    await write("workflows/workflow-deploy.yaml", WORKFLOW);
    await write("workflows/deploy.yaml", WORKFLOW);
    await write("workflows/nested/workflow-deploy.yaml", WORKFLOW);
    assertEquals((await find("workflows")).files, [
      "workflows/deploy.yaml",
      "workflows/nested/workflow-deploy.yaml",
    ]);
  });
});

Deno.test(
  "findLocalExtensionCode: a link the repo does not read as its own workflow is named",
  {
    ignore: Deno.build.os === "windows",
  },
  async () => {
    await withRepo(async ({ dir, write, find }) => {
      await write("elsewhere.yaml", WORKFLOW);
      await write("workflows/workflow-own.yaml", WORKFLOW);
      await Deno.symlink(
        join(dir, "elsewhere.yaml"),
        join(dir, "workflows/workflow-linked.yaml"),
        { type: "file" },
      );
      await Deno.symlink(
        join(dir, "gone.yaml"),
        join(dir, "workflows/workflow-dangling.yaml"),
        { type: "file" },
      );
      assertEquals((await find("workflows")).files, [
        "workflows/workflow-linked.yaml",
      ]);
    });
  },
);

Deno.test("findLocalExtensionCode: names a mount, even one that does not exist", async () => {
  await withRepo(async ({ write, find }) => {
    await write(".swamp-sources.yaml", "sources:\n  - path: ../my-ext\n");
    assertEquals(await find(), { files: [], mounts: ["../my-ext"] });
  });
});

Deno.test("findLocalExtensionCode: a sources file that does not parse is raised", async () => {
  await withRepo(async ({ write, find }) => {
    await write(".swamp-sources.yaml", "sources: 3\n");
    await assertRejects(() => find(), UserError, ".swamp-sources.yaml");
  });
});
