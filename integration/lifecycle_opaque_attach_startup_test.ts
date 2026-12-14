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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { configureStartupExtensions } from "../src/cli/mod.ts";
import { modelKindAdapter } from "../src/domain/extensions/model_kind_adapter.ts";
import {
  decideTransition,
  isInvalidLifecycle,
  resolveLifecycle,
} from "../src/domain/models/lifecycle.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { vaultTypeRegistry } from "../src/domain/vaults/vault_type_registry.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import { reportRegistry } from "../src/domain/reports/report_registry.ts";
import { webhookTypeRegistry } from "../src/domain/webhooks/webhook_type_registry.ts";
import { resetManagedConfigRegistry } from "../src/infrastructure/persistence/paths.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import "../src/domain/models/models.ts";

const typeSource = (type: string) => `
import { z } from "npm:zod@4";
export const model = {
  type: "${type}",
  version: "2026.12.14.1",
  globalArguments: z.object({}),
  resources: {},
  methods: {
    submit: { description: "submit", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
    approve: { description: "approve", arguments: z.object({}), execute: async () => ({ dataHandles: [] }) },
  },
};
`;

const attachment = (type: string) =>
  `{
  type: "${type}",
  lifecycle: {
    states: ["draft", "in_review", "approved"],
    initial: "draft",
    final: ["approved"],
    transitions: {
      submit: { from: ["draft"], to: "in_review" },
      approve: { from: ["in_review"], to: "approved" },
    },
  },
}`;

// export shapes whose object the static read cannot see
const OPAQUE_EXPORTS: Record<string, (type: string) => string> = {
  "a bare name": (type) =>
    `const ext = ${attachment(type)};\nexport const extension = ext;\n`,
  "a call on a name": (type) =>
    `function wrap<T>(value: T): T {\n  return value;\n}\nconst ext = ${
      attachment(type)
    };\nexport const extension = wrap(ext);\n`,
};

async function withStartedRepo(
  addOn: (type: string) => string,
  fn: (type: string, addOnSource: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_opaque_attach_" });
  const type = `@t${crypto.randomUUID().slice(0, 8)}/opaque/thing`;
  const addOnSource = addOn(type);
  try {
    await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
      swampVersion: "0.1.0",
      initializedAt: "2026-01-01T00:00:00.000Z",
      repoId: crypto.randomUUID(),
      tools: [],
    });
    const modelsDir = join(repoDir, "extensions", "models");
    await ensureDir(modelsDir);
    await Deno.writeTextFile(join(modelsDir, "thing.ts"), typeSource(type));
    await Deno.writeTextFile(join(modelsDir, "attach.ts"), addOnSource);
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    const dispose = await configureStartupExtensions({
      repoDir,
      marker: marker!,
      resolvedSources: [],
      deferredWarnings: [],
      quiet: true,
      readDatastoreEnv: () => undefined,
    });
    try {
      await fn(type, addOnSource);
    } finally {
      dispose();
    }
  } finally {
    for (
      const registry of [
        modelRegistry,
        vaultTypeRegistry,
        datastoreTypeRegistry,
        reportRegistry,
        webhookTypeRegistry,
      ]
    ) {
      registry.clearLoadersForTesting();
    }
    modelRegistry.invalidateType(type);
    resetManagedConfigRegistry();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

for (const [shape, addOn] of Object.entries(OPAQUE_EXPORTS)) {
  Deno.test(`startup: a lifecycle add-on exported through ${shape} attaches from its bundle and gates its type`, async () => {
    await withStartedRepo(addOn, async (type, addOnSource) => {
      // only the bundle probe can type this source
      assertEquals(modelKindAdapter.extractTypeFromSource(addOnSource), null);

      modelRegistry.resetLoadedFlag();
      await modelRegistry.ensureLoaded();
      await modelRegistry.ensureTypeLoaded(type);
      const definition = modelRegistry.get(type);
      assert(definition, `${type} loaded`);
      const resolved = resolveLifecycle(definition);
      assert(resolved !== undefined, "the add-on's lifecycle applies");
      assert(!isInvalidLifecycle(resolved), JSON.stringify(resolved));
      assertEquals(
        decideTransition({
          resolved,
          record: undefined,
          method: "approve",
          kind: definition.methods.approve.kind,
        }).outcome,
        "wrong_state",
      );
    });
  });
}
