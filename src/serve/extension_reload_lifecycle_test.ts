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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { z } from "zod";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { reloadPulledExtensions } from "./extension_reload.ts";
import { ExtensionCatalogStore } from "../infrastructure/persistence/extension_catalog_store.ts";
import {
  bundleNamespace,
  swampPath,
} from "../infrastructure/persistence/paths.ts";
import { removeAttachedExtensionsForType } from "../domain/extensions/model_kind_adapter.ts";
import {
  isInvalidLifecycle,
  resolveLifecycle,
} from "../domain/models/lifecycle.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { installZodGlobal } from "../domain/models/bundle.ts";
import type { DenoRuntime } from "../domain/runtime/deno_runtime.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import "../domain/models/models.ts";

await initializeLogging({});
installZodGlobal();

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

const copyingBundler = async (_cmd: string, args: string[]) => {
  const out = args[args.indexOf("-o") + 1];
  await Deno.writeTextFile(out, await Deno.readTextFile(args[args.length - 1]));
  return { stdout: "", stderr: "", code: 0 };
};

const attachCode = (type: string, prefix = "") =>
  `${prefix}export const extension = {
  type: "${type}",
  lifecycle: {
    states: ["draft", "done"],
    initial: "draft",
    final: ["done"],
    transitions: { finish: { from: ["draft"], to: "done" } },
  },
};
`;

async function withPulledAttacher(
  code: (type: string) => string,
  fn: (args: {
    repoDir: string;
    lockfilePath: string;
    type: string;
    extName: string;
  }) => Promise<void>,
): Promise<void> {
  const id = crypto.randomUUID().slice(0, 8);
  const extName = `@test/attach-${id}`;
  const type = `@test/reload-target-${id}`;
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_reload_attach_" });
  await ensureDir(join(repoDir, "extensions", "models"));
  const lockfilePath = join(
    repoDir,
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  await Deno.writeTextFile(
    lockfilePath,
    JSON.stringify({ [extName]: { version: "1.0.0", files: [] } }),
  );
  const modelsDir = join(
    swampPath(repoDir, "pulled-extensions"),
    extName,
    "models",
  );
  await ensureDir(modelsDir);
  await Deno.writeTextFile(join(modelsDir, "attach.ts"), code(type));
  const bundleDir = join(
    swampPath(repoDir, "bundles"),
    bundleNamespace(modelsDir, repoDir),
  );
  await ensureDir(bundleDir);
  await Deno.writeTextFile(join(bundleDir, "attach.js"), code(type));
  const catalog = new ExtensionCatalogStore(
    swampPath(repoDir, "_extension_catalog.db"),
  );
  modelRegistry.register({
    type: ModelType.create(type),
    version: "2026.12.12.1",
    methods: {
      finish: {
        description: "Finish",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  });
  try {
    await withMockedEnv(
      { SWAMP_EXPERIMENTAL_LIFECYCLES: "1" },
      () =>
        withMockedCommand(
          copyingBundler,
          () => fn({ repoDir, lockfilePath, type, extName }),
        ),
    );
  } finally {
    modelRegistry.setExpectedLifecycleAttachers([]);
    removeAttachedExtensionsForType(type);
    modelRegistry.invalidateType(type);
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

const reload = (repoDir: string, lockfilePath: string) =>
  reloadPulledExtensions(repoDir, lockfilePath, undefined, stubDenoRuntime);

function lifecycleOf(type: string) {
  const def = modelRegistry.get(type);
  assert(def, "the target stays registered");
  return resolveLifecycle(def);
}

Deno.test("reloadPulledExtensions: a pulled extension that attaches a lifecycle gates its target, and removing it ungates the target", async () => {
  await withPulledAttacher(
    (type) => attachCode(type),
    async ({ repoDir, lockfilePath, type, extName }) => {
      await reload(repoDir, lockfilePath);
      const attached = lifecycleOf(type);
      assert(
        attached && !isInvalidLifecycle(attached),
        JSON.stringify(attached),
      );
      assertEquals(attached.owner, extName);

      await Deno.writeTextFile(lockfilePath, JSON.stringify({}));
      await reload(repoDir, lockfilePath);
      assertEquals(lifecycleOf(type), undefined);
    },
  );
});

Deno.test("reloadPulledExtensions: a newly pulled extension attaching a lifecycle that fails to load leaves its target refused, not ungated", async () => {
  await withPulledAttacher(
    (type) => attachCode(type, `throw new Error("broken at import");\n`),
    async ({ repoDir, lockfilePath, type }) => {
      await reload(repoDir, lockfilePath);
      const refused = lifecycleOf(type);
      assert(refused && isInvalidLifecycle(refused), JSON.stringify(refused));
      assertStringIncludes(refused.invalid, "failed to load");
    },
  );
});

Deno.test("reloadPulledExtensions: a pulled extension listing types gates a registered later type when its first type is not loaded", async () => {
  const absent = `@test/reload-absent-${crypto.randomUUID().slice(0, 8)}`;
  await withPulledAttacher(
    (type) =>
      attachCode(type).replace(
        `type: "${type}",`,
        `type: ["${absent}", "${type}"],`,
      ),
    async ({ repoDir, lockfilePath, type, extName }) => {
      assertEquals(modelRegistry.get(absent), undefined);
      await reload(repoDir, lockfilePath);
      const attached = lifecycleOf(type);
      assert(
        attached && !isInvalidLifecycle(attached),
        JSON.stringify(attached),
      );
      assertEquals(attached.owner, extName);
    },
  );
});
