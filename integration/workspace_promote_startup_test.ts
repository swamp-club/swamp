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
import { ensureDir } from "@std/fs";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { runCli } from "../src/cli/mod.ts";
import { UserError } from "../src/domain/errors.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import { getAutoResolver } from "../src/domain/extensions/auto_resolver_context.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { reportRegistry } from "../src/domain/reports/report_registry.ts";
import { vaultTypeRegistry } from "../src/domain/vaults/vault_type_registry.ts";
import { webhookTypeRegistry } from "../src/domain/webhooks/webhook_type_registry.ts";
import { readInstalledExtensionDigest } from "../src/infrastructure/persistence/installed_extension_digest_reader.ts";
import { resetManagedConfigRegistry } from "../src/infrastructure/persistence/paths.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import type { WorkspacePromoteData } from "../src/libswamp/workspace/promote.ts";
import { writeGateCredential } from "./auth_gate_fixture.ts";
import { withServeRepo } from "./serve_request_harness.ts";
import { linkSharedSwampDenoCache } from "./test_helpers.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import {
  type PromoteHost,
  removeTree,
  startPromoteHost,
} from "./workspace_promote_fixture.ts";

const modelCode = (type: string, token: string) => `
import { z } from "npm:zod@4";

export const model = {
  type: "${type}",
  version: "2026.01.01.1",
  globalArguments: z.object({ token: ${token} }),
  resources: {},
  methods: {
    noop: {
      description: "noop",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  },
};
`;

interface Fixture {
  readonly root: string;
  readonly edge: string;
  /** the repo the command runs in, whose type of the same name marks nothing */
  readonly elsewhere: string;
  readonly config: string;
  readonly host: PromoteHost;
  run(args: readonly string[]): Promise<string>;
}

function clearLoaders(): void {
  for (
    const registry of [
      modelRegistry,
      vaultTypeRegistry,
      datastoreTypeRegistry,
      reportRegistry,
      webhookTypeRegistry,
    ]
  ) registry.clearLoadersForTesting();
  resetManagedConfigRegistry();
}

async function withWorkspaces(fn: (f: Fixture) => Promise<void>) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-promote-startup-" }),
  );
  const scope = `@t${crypto.randomUUID().slice(0, 8)}`;
  const extension = `${scope}/edge`;
  const type = `${extension}/thing`;
  const [edge, elsewhere, config, home] = [
    "edge",
    "elsewhere",
    "config",
    "home",
  ].map((name) => join(root, name));
  const write = async (path: string, content: unknown) => {
    await ensureDir(dirname(path));
    await Deno.writeTextFile(
      path,
      typeof content === "string" ? content : stringifyYaml(content),
    );
  };
  try {
    for (const dir of [edge, elsewhere]) {
      await write(join(dir, ".swamp.yaml"), {
        swampVersion: "0.1.0",
        initializedAt: "2026-01-01T00:00:00.000Z",
        repoId: crypto.randomUUID(),
        tools: [],
      });
    }
    await write(
      join(elsewhere, "extensions/models/thing.ts"),
      modelCode(type, "z.string().optional()"),
    );
    const pulled = join(edge, ".swamp/pulled-extensions", extension);
    await write(join(pulled, "manifest.yaml"), {
      manifestVersion: 1,
      name: extension,
      version: "2026.01.02.1",
      models: ["thing.ts"],
    });
    await write(
      join(pulled, "models/thing.ts"),
      modelCode(type, "z.string().optional().meta({ sensitive: true })"),
    );
    await write(
      join(edge, "extensions/models/upstream_extensions.json"),
      JSON.stringify({
        [extension]: {
          version: "2026.01.02.1",
          pulledAt: "2026-01-02T00:00:00.000Z",
          files: [
            `.swamp/pulled-extensions/${extension}/manifest.yaml`,
            `.swamp/pulled-extensions/${extension}/models/thing.ts`,
          ],
          filesChecksum: await readInstalledExtensionDigest(pulled),
        },
      }),
    );
    await write(join(edge, "models", type, "dns.yaml"), {
      id: crypto.randomUUID(),
      name: "dns",
      version: 1,
      type,
      tags: {},
      globalArguments: { token: "hunter2canary" },
      methods: {},
    });
    await write(
      join(config, "workspaces.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaces: [{
          name: "edge",
          path: edge,
          createdAt: "2026-01-01T00:00:00.000Z",
        }],
      }),
    );
    await using _credential = await writeGateCredential(config);
    await ensureDir(home);
    await linkSharedSwampDenoCache(home);
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_HOME: home,
        SWAMP_CONFIG_DIR: config,
        SWAMP_REPO_DIR: elsewhere,
        SWAMP_API_KEY: undefined,
        SWAMP_API_KEY_FILE: undefined,
        SWAMP_SIGNIN_TOKEN: undefined,
        SWAMP_CLUB_URL: "http://127.0.0.1:1",
        SWAMP_NO_TELEMETRY: "1",
        SWAMP_EXPERIMENTAL_PROMOTION: "1",
      },
      () =>
        withServeRepo(async (repo) => {
          await using host = startPromoteHost({
            name: "edge",
            repo,
            hosted: { state: "ready", wanted: "active" },
          });
          const run = async (args: readonly string[]) => {
            const logs: string[] = [];
            const original = console.log;
            console.log = (line: string) => logs.push(line);
            clearLoaders();
            try {
              await runCli(["workspace", "promote", ...args]);
            } finally {
              console.log = original;
            }
            return logs.join("\n");
          };
          await fn({ root, edge, elsewhere, config, host, run });
        }),
    );
  } finally {
    clearLoaders();
    modelRegistry.invalidateType(type);
    await removeTree(root);
  }
}

async function refusal(run: Promise<string>): Promise<UserError> {
  try {
    await run;
  } catch (error) {
    assert(error instanceof UserError, String(error));
    return error;
  }
  throw new Error("expected a refusal");
}

Deno.test("workspace promote startup: the named workspace's types judge its arguments, not those of the repo it runs in", async () => {
  await withWorkspaces(async (f) => {
    const args = ["--server", f.host.address, "--existing", "--dry-run"];
    for (
      const spelled of [["edge", ...args, "--json"], [
        "--json",
        ...args,
        "edge",
      ]]
    ) {
      const data: WorkspacePromoteData = JSON.parse(await f.run(spelled));
      const dns = data.items.find(({ key }) => key === "behavior:dns");
      assertEquals(dns?.reason, "vault_rule");
      assertEquals(dns?.refusedArguments, ["globalArguments.token"]);
    }
    assertEquals(getAutoResolver(), null, "nothing can be installed");
  });
});

Deno.test("workspace promote startup: a workspace that cannot be used is reported as such and loads no other repo", async () => {
  await withWorkspaces(async (f) => {
    const args = ["--server", f.host.address, "--existing", "--dry-run"];
    assertEquals(
      (await refusal(f.run(["unknown", ...args]))).code,
      "not_found",
    );
    await Deno.writeTextFile(join(f.config, "workspaces.json"), "{");
    assertEquals(
      (await refusal(f.run(["edge", ...args]))).code,
      "registry_unreadable",
    );
    assertEquals(f.host.upgrades, []);
  });
});

Deno.test("workspace promote startup: a send with nobody to ask is refused before it reaches a server", async () => {
  await withWorkspaces(async (f) => {
    // --json never asks, whether the suite's stdin is a terminal or not
    const error = await refusal(
      f.run(["edge", "--server", f.host.address, "--json"]),
    );
    assertEquals(error.code, "confirmation_required");
    assertStringIncludes(error.message, "--yes");
    assertEquals(f.host.upgrades, []);
  });
});

Deno.test("workspace promote startup: a file of the workspace startup cannot read is a plain error and not a stack", async () => {
  for (
    const [name, code] of [
      [".swamp.yaml", "marker_unreadable"],
      [".swamp-sources.yaml", "sources_unreadable"],
    ] as const
  ) {
    await withWorkspaces(async (f) => {
      await Deno.writeTextFile(join(f.edge, name), "a: [hunter2\n\tb: {");
      const error = await refusal(
        f.run([
          "edge",
          "--server",
          f.host.address,
          "--existing",
          "--dry-run",
        ]),
      );
      assertEquals(error.code, code);
      assertEquals(error.message.includes("hunter2"), false);
      assertEquals(f.host.upgrades, []);
    });
  }
});
