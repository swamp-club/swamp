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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { RepoService } from "../../domain/repo/repo_service.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createRepoInitDeps,
  createRepoUpgradeDeps,
  createRepoWorkspaceRegistrar,
  repoInit,
  type RepoInitDeps,
  type RepoInitEvent,
  repoUpgrade,
  type RepoUpgradeDeps,
  type RepoUpgradeEvent,
} from "./init.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { YamlVaultConfigRepository } from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { ManagedLockfileUnpublishedError } from "../extensions/managed_lockfile_transaction.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { createWorkspaceDeps } from "../workspace/deps.ts";
import { importWorkspace } from "../workspace/workspace_store.ts";

function makeInitDeps(
  overrides: Partial<RepoInitDeps> = {},
): RepoInitDeps {
  return {
    init: () =>
      Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: ["swamp"],
        instructionsFileCreated: true,
        settingsCreated: true,
        gitignoreAction: "created",
        tools: ["claude"],
        removedTools: [],
        vault: null,
      }),
    ...overrides,
  };
}

function makeUpgradeDeps(
  overrides: Partial<RepoUpgradeDeps> = {},
): RepoUpgradeDeps {
  return {
    upgrade: () =>
      Promise.resolve({
        path: "/repo",
        previousVersion: "0.9.0",
        newVersion: "1.0.0",
        upgradedAt: "2026-01-01T00:00:00Z",
        skillsUpdated: ["swamp"],
        instructionsUpdated: true,
        settingsUpdated: false,
        gitignoreAction: "updated",
        previousTools: ["claude"],
        tools: ["claude"],
        addedTools: [],
        removedTools: [],
        extensionsToReinstall: [],
        localSkillCopies: [],
        changedFiles: [".swamp.yaml", "CLAUDE.md"],
        untrustedCollectives: [],
      }),
    ...overrides,
  };
}

Deno.test("repoInit: yields completed on successful init", async () => {
  const deps = makeInitDeps();

  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      tools: ["claude"],
      version: "1.0.0",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "initializing" });
  const completed = events[1] as Extract<
    RepoInitEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.path, "/repo");
  assertEquals(completed.data.version, "1.0.0");
  assertEquals(completed.data.skillsCopied, ["swamp"]);
  assertEquals(completed.data.instructionsFileCreated, true);
  assertEquals(completed.data.settingsCreated, true);
  assertEquals(completed.data.gitignoreAction, "created");
  assertEquals(completed.data.tools, ["claude"]);
  assertEquals(completed.data.tool, "claude");
});

Deno.test('repoInit: legacy `tool` field returns "none" for empty tools (--tool none)', async () => {
  const deps = makeInitDeps({
    init: () =>
      Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: [],
        instructionsFileCreated: false,
        settingsCreated: false,
        gitignoreAction: "created",
        tools: [],
        removedTools: [],
        vault: null,
      }),
  });

  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      tools: [],
      version: "1.0.0",
    }),
  );

  const completed = events[1] as Extract<
    RepoInitEvent,
    { kind: "completed" }
  >;
  // --tool none reports tool: "none" as passed, preserving the legacy contract;
  // multi-tool returns null
  assertEquals(completed.data.tools, []);
  assertEquals(completed.data.tool, "none");
});

Deno.test("repoInit: legacy `tool` field returns null for multi-tool repos", async () => {
  const deps = makeInitDeps({
    init: () =>
      Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: [],
        instructionsFileCreated: true,
        settingsCreated: true,
        gitignoreAction: "created",
        tools: ["claude", "kiro"],
        removedTools: [],
        vault: null,
      }),
  });

  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      tools: ["claude", "kiro"],
      version: "1.0.0",
    }),
  );

  const completed = events[1] as Extract<
    RepoInitEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.tools, ["claude", "kiro"]);
  assertEquals(completed.data.tool, null);
});

Deno.test("repoInit: legacy `tool` input wraps into the tools array", async () => {
  let capturedOptions: { tools?: string[] } | undefined;
  const deps = makeInitDeps({
    init: (_repoPath, options) => {
      capturedOptions = options;
      return Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: [],
        instructionsFileCreated: true,
        settingsCreated: true,
        gitignoreAction: "created",
        tools: ["kiro"],
        removedTools: [],
        vault: null,
      });
    },
  });

  await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      tool: "kiro",
      version: "1.0.0",
    }),
  );

  assertEquals(capturedOptions?.tools, ["kiro"]);
});

Deno.test("repoInit: when both `tools` and `tool` are passed, `tools` wins", async () => {
  let capturedOptions: { tools?: string[] } | undefined;
  const deps = makeInitDeps({
    init: (_repoPath, options) => {
      capturedOptions = options;
      return Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: [],
        instructionsFileCreated: true,
        settingsCreated: true,
        gitignoreAction: "created",
        tools: ["claude", "kiro"],
        removedTools: [],
        vault: null,
      });
    },
  });

  await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      tools: ["claude", "kiro"],
      tool: "opencode",
      version: "1.0.0",
    }),
  );

  assertEquals(capturedOptions?.tools, ["claude", "kiro"]);
});

Deno.test("repoInit: serverAddress is forwarded to deps.init", async () => {
  let capturedOptions:
    | { force?: boolean; tools?: string[]; serverAddress?: string }
    | undefined;
  const deps = makeInitDeps({
    init: (_repoPath, options) => {
      capturedOptions = options;
      return Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: [],
        instructionsFileCreated: true,
        settingsCreated: true,
        gitignoreAction: "created",
        tools: ["claude"],
        removedTools: [],
        vault: null,
      });
    },
  });

  await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      version: "1.0.0",
      serverAddress: "wss://team-serve.internal:4000",
    }),
  );

  assertEquals(
    capturedOptions?.serverAddress,
    "wss://team-serve.internal:4000",
  );
});

Deno.test("repoInit: serverAddress is undefined when not provided", async () => {
  let capturedOptions:
    | { force?: boolean; tools?: string[]; serverAddress?: string }
    | undefined;
  const deps = makeInitDeps({
    init: (_repoPath, options) => {
      capturedOptions = options;
      return Promise.resolve({
        path: "/repo",
        version: "1.0.0",
        initializedAt: "2026-01-01T00:00:00Z",
        skillsCopied: [],
        instructionsFileCreated: true,
        settingsCreated: true,
        gitignoreAction: "created",
        tools: ["claude"],
        removedTools: [],
        vault: null,
      });
    },
  });

  await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      version: "1.0.0",
    }),
  );

  assertEquals(capturedOptions?.serverAddress, undefined);
});

Deno.test("repoInit: sets up the default vault unless vault is false", async () => {
  for (
    const [vault, expected] of [
      [undefined, true],
      [true, true],
      [false, false],
    ] as const
  ) {
    let received: boolean | undefined;
    const deps = makeInitDeps({
      init: (_repoPath, options) => {
        received = options.defaultVault;
        return makeInitDeps().init(_repoPath, options);
      },
    });

    await collect<RepoInitEvent>(
      repoInit(createLibSwampContext(), deps, {
        path: "/repo",
        force: false,
        tools: [],
        version: "1.0.0",
        vault,
      }),
    );

    assertEquals(received, expected, `vault: ${vault}`);
  }
});

Deno.test("repoInit: reports the vault the init set up", async () => {
  const vault = { name: "default", type: "local_encryption", created: true };
  const deps = makeInitDeps({
    init: (repoPath, options) =>
      makeInitDeps().init(repoPath, options).then((r) => ({ ...r, vault })),
  });

  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      tools: [],
      version: "1.0.0",
    }),
  );

  const completed = events[1] as Extract<
    RepoInitEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.vault, vault);
});

Deno.test("createRepoInitDeps: writes the default vault to the repo's vaults dir with no host path", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const repoDir = join(tmpDir, "repo");
    const events = await collect<RepoInitEvent>(
      repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
        path: repoDir,
        force: false,
        tools: [],
        version: "1.0.0",
      }),
    );

    const completed = events[1] as Extract<
      RepoInitEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.data.vault, {
      name: "default",
      type: "local_encryption",
      created: true,
    });
    const vaults = await new YamlVaultConfigRepository(repoDir).findAll();
    assertEquals(vaults.length, 1);
    assertEquals(vaults[0].name, "default");
    assertEquals(vaults[0].config, { auto_generate: true });
    const files = [];
    for await (
      const entry of Deno.readDir(join(repoDir, "vaults", "local_encryption"))
    ) files.push(entry.name);
    assertEquals(files, [`${vaults[0].id}.yaml`]);
    const yaml = await Deno.readTextFile(
      join(repoDir, "vaults", "local_encryption", files[0]),
    );
    assertEquals(yaml.includes(tmpDir), false);
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    assertEquals(marker?.defaultVault, "default");
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tmpDir, { recursive: true });
    }
  }
});

Deno.test("createRepoInitDeps: vault false writes no vault and no defaultVault", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const repoDir = join(tmpDir, "repo");
    const events = await collect<RepoInitEvent>(
      repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
        path: repoDir,
        force: false,
        tools: [],
        version: "1.0.0",
        vault: false,
      }),
    );

    const completed = events[1] as Extract<
      RepoInitEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.data.vault, null);
    assertEquals(await new YamlVaultConfigRepository(repoDir).findAll(), []);
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    assertEquals(marker?.defaultVault, undefined);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tmpDir, { recursive: true });
    }
  }
});

Deno.test("repoInit: a credential-bearing serverAddress yields one error without the secret", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const homeDir = join(tmpDir, "test-home");
    const service = new RepoService("1.0.0", {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    });
    const deps: RepoInitDeps = {
      init: (repoPath, options) => service.init(repoPath, options),
    };

    const events = await collect<RepoInitEvent>(
      repoInit(createLibSwampContext(), deps, {
        path: join(tmpDir, "repo"),
        force: false,
        tools: [],
        version: "1.0.0",
        serverAddress:
          "https://zz9user:zz9password@serve.example.com/base?token=zz9token",
      }),
    );

    const kinds = events.map((e) => e.kind);
    assertEquals(kinds, ["initializing", "error"]);
    const error = events[1];
    assert(error.kind === "error");
    assertEquals(error.error.code, "validation_failed");
    assertStringIncludes(
      error.error.message,
      "'https://serve.example.com/base'",
    );
    assertEquals(error.error.message.includes("zz9"), false);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tmpDir, { recursive: true });
    }
  }
});

async function initFormat(
  datastoreFormat: 2 | 3 | undefined,
  deps: Partial<RepoInitDeps>,
): Promise<{ format: 2 | 3; started: number }> {
  let started = 0;
  const events = await collect<RepoInitEvent>(
    repoInit(
      createLibSwampContext(),
      makeInitDeps({
        startV3Datastore: () => {
          started++;
          return Promise.resolve(true);
        },
        ...deps,
      }),
      { path: "/repo", force: false, version: "1.0.0", datastoreFormat },
    ),
  );
  const completed = events.at(-1) as Extract<
    RepoInitEvent,
    { kind: "completed" }
  >;
  return { format: completed.data.datastoreFormat, started };
}

Deno.test("repoInit: format 3 starts a new repository on v3, and only a new one", async () => {
  const fresh = () => Promise.resolve(false);
  const existing = () => Promise.resolve(true);
  assertEquals(await initFormat(3, { hasMarker: fresh }), {
    format: 3,
    started: 1,
  });
  assertEquals(await initFormat(3, { hasMarker: existing }), {
    format: 2,
    started: 0,
  });
  assertEquals(await initFormat(2, { hasMarker: fresh }), {
    format: 2,
    started: 0,
  });
  assertEquals(await initFormat(undefined, { hasMarker: fresh }), {
    format: 2,
    started: 0,
  });
  assertEquals(
    await initFormat(3, {
      hasMarker: fresh,
      startV3Datastore: () => Promise.resolve(false),
    }),
    { format: 2, started: 0 },
  );
});

Deno.test("repoInit: reports the format the repository is on, and why a v3 init kept format 2", async () => {
  const run = async (deps: Partial<RepoInitDeps>) => {
    const events = await collect<RepoInitEvent>(
      repoInit(createLibSwampContext(), makeInitDeps(deps), {
        path: "/repo",
        force: true,
        version: "1.0.0",
        datastoreFormat: 3,
      }),
    );
    return (events.at(-1) as Extract<RepoInitEvent, { kind: "completed" }>)
      .data;
  };
  const existingV3 = await run({
    hasMarker: () => Promise.resolve(true),
    startV3Datastore: () => Promise.resolve(true),
    datastoreFormatOf: () => Promise.resolve(3),
  });
  assertEquals(
    [existingV3.datastoreFormat, existingV3.datastoreNotice],
    [3, undefined],
  );
  const holdsRecords = await run({
    hasMarker: () => Promise.resolve(false),
    startV3Datastore: () => Promise.resolve(false),
  });
  assertEquals(holdsRecords.datastoreFormat, 2);
  assertStringIncludes(
    holdsRecords.datastoreNotice ?? "",
    "swamp datastore migrate-v3",
  );
});

async function withRepoTempDir(fn: (dir: string) => Promise<void>) {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    await fn(join(tmpDir, "repo"));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tmpDir, { recursive: true });
    }
  }
}

Deno.test("createRepoInitDeps: format 3 records a v3 datastore in .swamp/commits and creates its log", async () => {
  await withRepoTempDir(async (repoDir) => {
    await collect<RepoInitEvent>(
      repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
        path: repoDir,
        force: false,
        tools: [],
        version: "1.0.0",
        vault: false,
        datastoreFormat: 3,
      }),
    );
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    assertEquals(marker?.datastore, {
      type: "filesystem",
      path: ".swamp/commits",
      format: 3,
    });
    const marked = JSON.parse(
      await Deno.readTextFile(
        join(repoDir, ".swamp", "commits", "datastore-format.json"),
      ),
    );
    assertEquals(marked.format, 3);
  });
});

Deno.test("createRepoInitDeps: a v3 init that fails takes its marker back, so a retry starts v3 rather than stay on v2", async () => {
  await withRepoTempDir(async (repoDir) => {
    const init = () =>
      collect<RepoInitEvent>(
        repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
          path: repoDir,
          force: false,
          tools: [],
          version: "1.0.0",
          vault: false,
          datastoreFormat: 3,
        }),
      );
    // a file where the log goes makes the v3 step fail after the marker is
    // written
    await Deno.mkdir(join(repoDir, ".swamp"), { recursive: true });
    const blocker = join(repoDir, ".swamp", "commits");
    await Deno.writeTextFile(blocker, "not a directory");
    assertEquals((await init()).at(-1)?.kind, "error");
    assertEquals(
      await new RepoMarkerRepository().read(RepoPath.create(repoDir)),
      null,
    );
    assertEquals(await Deno.readTextFile(blocker), "not a directory");

    await Deno.remove(blocker);
    const retried = (await init()).at(-1) as Extract<
      RepoInitEvent,
      { kind: "completed" }
    >;
    assertEquals(retried.data.datastoreFormat, 3);
  });
});

Deno.test("createRepoInitDeps: init --force keeps a v3 datastore, the repository's own or a shared one", async () => {
  for (const shared of [false, true]) {
    await withRepoTempDir(async (repoDir) => {
      const init = async (force: boolean) => {
        const events = await collect<RepoInitEvent>(
          repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
            path: repoDir,
            force,
            tools: [],
            version: "1.0.0",
            datastoreFormat: 3,
          }),
        );
        return (events.at(-1) as Extract<RepoInitEvent, { kind: "completed" }>)
          .data;
      };
      await init(false);
      const markers = new RepoMarkerRepository();
      const repoPath = RepoPath.create(repoDir);
      const before = (await markers.read(repoPath))!;
      if (shared) {
        before.datastore = {
          type: "filesystem",
          path: join(repoDir, "..", "shared"),
          format: 3,
        };
        await markers.write(repoPath, before);
      }

      const data = await init(true);

      const after = await markers.read(repoPath);
      assertEquals(after?.datastore, before.datastore);
      assertEquals(after?.repoId, before.repoId);
      assertEquals(data.datastoreFormat, 3);
      assertEquals(data.datastorePath, undefined);
    });
  }
});

Deno.test("createRepoInitDeps: an empty marker is refused as one error event, and init --force starts the repository afresh", async () => {
  await withRepoTempDir(async (repoDir) => {
    const markerPath = join(repoDir, ".swamp.yaml");
    await Deno.mkdir(repoDir, { recursive: true });
    await Deno.writeTextFile(markerPath, "");
    const init = (force: boolean) =>
      collect<RepoInitEvent>(
        repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
          path: repoDir,
          force,
          tools: [],
          version: "1.0.0",
          vault: false,
          datastoreFormat: 3,
        }),
      );

    const refused = await init(false);
    assertEquals(refused.map((e) => e.kind), ["initializing", "error"]);
    const { error } = refused[1] as Extract<RepoInitEvent, { kind: "error" }>;
    assertStringIncludes(error.message, "holds no settings");
    assertEquals(await Deno.readTextFile(markerPath), "");

    const forced = (await init(true)).at(-1) as Extract<
      RepoInitEvent,
      { kind: "completed" }
    >;
    assertEquals(forced.data.datastoreFormat, 3);
  });
});

Deno.test("createRepoInitDeps: an existing format 2 repository is never moved to v3, even by init --force", async () => {
  await withRepoTempDir(async (repoDir) => {
    const init = (force: boolean, datastoreFormat?: 2 | 3) =>
      collect<RepoInitEvent>(
        repoInit(createLibSwampContext(), createRepoInitDeps("1.0.0"), {
          path: repoDir,
          force,
          tools: [],
          version: "1.0.0",
          vault: false,
          ...(datastoreFormat ? { datastoreFormat } : {}),
        }),
      );
    await init(false, 2);
    await init(true, 3);
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(repoDir),
    );
    assertEquals(marker?.datastore, undefined);
    let commits = true;
    try {
      await Deno.stat(join(repoDir, ".swamp", "commits"));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      commits = false;
    }
    assertEquals(commits, false);
  });
});

Deno.test("repoUpgrade: yields completed on successful upgrade", async () => {
  const deps = makeUpgradeDeps();

  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: "/repo",
      version: "1.0.0",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "upgrading" });
  const completed = events[1] as Extract<
    RepoUpgradeEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.path, "/repo");
  assertEquals(completed.data.previousVersion, "0.9.0");
  assertEquals(completed.data.newVersion, "1.0.0");
  assertEquals(completed.data.skillsUpdated, ["swamp"]);
  assertEquals(completed.data.instructionsUpdated, true);
  assertEquals(completed.data.settingsUpdated, false);
  assertEquals(completed.data.gitignoreAction, "updated");
  assertEquals(completed.data.tools, ["claude"]);
  assertEquals(completed.data.tool, "claude");
});

Deno.test("repoUpgrade: completes with warning when extension install fails", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    await Deno.writeTextFile(
      lockfilePath,
      JSON.stringify({
        "@test/yanked-ext": {
          version: "1.0.0",
          pulledAt: "2026-01-01T00:00:00Z",
          files: [".swamp/pulled-extensions/@test/yanked-ext/models/m.ts"],
        },
      }),
    );

    const deps = makeUpgradeDeps();
    const events = await collect<RepoUpgradeEvent>(
      repoUpgrade(createLibSwampContext(), deps, {
        path: tmpDir,
        version: "1.0.0",
        extensionInstallDeps: {
          lockfilePath,
          repoDir: tmpDir,
          createInstallContext: async () => ({
            getExtension: () => Promise.resolve(null),
            downloadArchive: () =>
              Promise.reject(
                new Error(
                  "Extension API error (HTTP 410): Version has been yanked",
                ),
              ),
            getChecksum: () => Promise.resolve(null),
            lockfileRepository: await LockfileRepository.create(lockfilePath),
            skillsDirs: [join(tmpDir, ".swamp/pulled-extensions/skills")],
            repoDir: tmpDir,
            force: true,
            installPolicy: null,
            alreadyPulled: new Set<string>(),
            depth: 0,
          }),
        },
      }),
    );

    const errorEvents = events.filter((e) => e.kind === "error");
    assertEquals(errorEvents.length, 0, "upgrade must not emit error events");

    const completed = events.find((e) => e.kind === "completed");
    assertEquals(completed?.kind, "completed");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("repoUpgrade: reports a skipped install pass and passes the resolved lockfile", async () => {
  let receivedLockfilePath: string | null | undefined = "unset";
  const deps = makeUpgradeDeps({
    upgrade: (_repoPath, options) => {
      receivedLockfilePath = options.lockfilePath;
      return makeUpgradeDeps().upgrade(_repoPath, options);
    },
  });

  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: "/repo",
      version: "1.0.0",
      extensionInstallSkippedReason: "Cannot resolve the s3 datastore",
      lockfilePath: null,
    }),
  );

  const completed = events.at(-1) as Extract<
    RepoUpgradeEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.installSkipped, true);
  assertEquals(
    completed.data.installSkippedReason,
    "Cannot resolve the s3 datastore",
  );
  assertEquals(receivedLockfilePath, null);
  assertEquals(completed.data.untrustedCollectivesSkipped, true);
});

Deno.test("repoUpgrade: installSkipped is false when the install pass is not skipped", async () => {
  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), makeUpgradeDeps(), {
      path: "/repo",
      version: "1.0.0",
    }),
  );
  const completed = events.at(-1) as Extract<
    RepoUpgradeEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.installSkipped, false);
  assertEquals("installSkippedReason" in completed.data, false);
  assertEquals("untrustedCollectivesSkipped" in completed.data, false);
});

Deno.test("repoUpgrade: an unpublished lockfile change from the install pass is raised after the upgrade result (swamp-club#2838)", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_test_" });
  try {
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    await Deno.writeTextFile(
      lockfilePath,
      JSON.stringify({
        "@test/missing": {
          version: "1.0.0",
          pulledAt: "2026-01-01T00:00:00Z",
          files: [".swamp/pulled-extensions/@test/missing/models/m.ts"],
        },
      }),
    );
    const events: RepoUpgradeEvent[] = [];

    await assertRejects(
      async () => {
        for await (
          const event of repoUpgrade(
            createLibSwampContext(),
            makeUpgradeDeps(),
            {
              path: tmpDir,
              version: "1.0.0",
              extensionInstallDeps: {
                lockfilePath,
                repoDir: tmpDir,
                refreshFromDatastore: false,
                createInstallContext: async () => ({
                  getExtension: () => Promise.resolve(null),
                  downloadArchive: () => Promise.reject(new Error("unused")),
                  getChecksum: () => Promise.resolve(null),
                  lockfileRepository: await LockfileRepository.create(
                    lockfilePath,
                  ),
                  skillsDirs: [join(tmpDir, ".swamp/pulled-extensions/skills")],
                  repoDir: tmpDir,
                  force: true,
                  installPolicy: null,
                  alreadyPulled: new Set<string>(),
                  depth: 0,
                }),
                installExtensionFn: () =>
                  Promise.reject(
                    new ManagedLockfileUnpublishedError(
                      new Error("push refused"),
                    ),
                  ),
              },
            },
          )
        ) {
          events.push(event);
        }
      },
      ManagedLockfileUnpublishedError,
      "push refused",
    );

    assertEquals(events.at(-1)?.kind, "completed");
    assertEquals(events.filter((e) => e.kind === "error").length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("repoUpgrade: reports prunable settings for tools that are not enrolled", async () => {
  const seen: string[] = [];
  const deps = makeUpgradeDeps({
    findPrunableSettings: (root) => {
      seen.push(root);
      return Promise.resolve([
        { tool: "claude", paths: [".claude/settings.local.json"] },
      ]);
    },
  });
  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: "/repo",
      version: "1.0.0",
    }),
  );
  const completed = events.find((e) => e.kind === "completed") as Extract<
    RepoUpgradeEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.prunableSettings, [
    { tool: "claude", paths: [".claude/settings.local.json"] },
  ]);
  assertEquals(seen.length, 1);
});

Deno.test("repoUpgrade: a failure looking for prunable settings leaves the upgrade successful", async () => {
  const deps = makeUpgradeDeps({
    findPrunableSettings: () => Promise.reject(new Error("permission denied")),
  });
  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: "/repo",
      version: "1.0.0",
    }),
  );
  const completed = events.find((e) => e.kind === "completed") as Extract<
    RepoUpgradeEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.data.prunableSettings, []);
  assertEquals(events.some((e) => e.kind === "error"), false);
});

Deno.test("repoInit: reports prunable settings for tools that are not enrolled", async () => {
  const seen: string[] = [];
  const deps = makeInitDeps({
    findPrunableSettings: (root) => {
      seen.push(root);
      return Promise.resolve([
        { tool: "cursor", paths: [".cursor/hooks.json"] },
      ]);
    },
  });
  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: true,
      tools: ["claude"],
      version: "1.0.0",
    }),
  );
  const completed = events[1] as Extract<RepoInitEvent, { kind: "completed" }>;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.prunableSettings, [
    { tool: "cursor", paths: [".cursor/hooks.json"] },
  ]);
  assertEquals(seen.length, 1);
});

Deno.test("repoInit: a failure looking for prunable settings leaves the init successful", async () => {
  const deps = makeInitDeps({
    findPrunableSettings: () => Promise.reject(new Error("permission denied")),
  });
  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: true,
      tools: ["claude"],
      version: "1.0.0",
    }),
  );
  const completed = events[1] as Extract<RepoInitEvent, { kind: "completed" }>;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.prunableSettings, []);
});

function completedData(events: { kind: string }[]): unknown {
  const completed = events.find((e) => e.kind === "completed") as
    | { data: unknown }
    | undefined;
  assert(completed, `no completed event in ${JSON.stringify(events)}`);
  return completed.data;
}

Deno.test("repoInit: registers the initialised repo's path as a workspace", async () => {
  const registered: string[] = [];
  const deps = makeInitDeps({
    registerWorkspace: (path) => {
      registered.push(path);
      return Promise.resolve({ name: "repo", alreadyRegistered: false });
    },
  });
  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: ".",
      force: false,
      version: "1.0.0",
    }),
  );
  const data = completedData(events) as { workspace?: unknown };
  assertEquals(registered, ["/repo"]);
  assertEquals(data.workspace, {
    registered: true,
    name: "repo",
    alreadyRegistered: false,
  });
});

Deno.test("repoInit: a failed registration leaves the init successful", async () => {
  const deps = makeInitDeps({
    registerWorkspace: () => Promise.reject(new Error("list unreadable")),
  });
  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      version: "1.0.0",
    }),
  );
  const data = completedData(events) as { workspace?: unknown };
  assertEquals(data.workspace, {
    registered: false,
    reason: "list unreadable",
  });
});

Deno.test("repoInit: reports no workspace when no registrar is wired", async () => {
  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), makeInitDeps(), {
      path: "/repo",
      force: false,
      version: "1.0.0",
    }),
  );
  assertEquals("workspace" in (completedData(events) as object), false);
});

Deno.test("repoInit: a failed init registers nothing", async () => {
  let calls = 0;
  const deps = makeInitDeps({
    init: () => Promise.reject(new Error("boom")),
    registerWorkspace: () => {
      calls++;
      return Promise.resolve({ name: "repo", alreadyRegistered: false });
    },
  });
  const events = await collect<RepoInitEvent>(
    repoInit(createLibSwampContext(), deps, {
      path: "/repo",
      force: false,
      version: "1.0.0",
    }),
  );
  assertEquals(events.at(-1)?.kind, "error");
  assertEquals(calls, 0);
});

Deno.test("repoUpgrade: registers the upgraded repo's path as a workspace", async () => {
  const registered: string[] = [];
  const deps = makeUpgradeDeps({
    registerWorkspace: (path) => {
      registered.push(path);
      return Promise.resolve({ name: "repo", alreadyRegistered: true });
    },
  });
  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: ".",
      version: "1.0.0",
    }),
  );
  const data = completedData(events) as { workspace?: unknown };
  assertEquals(registered, ["/repo"]);
  assertEquals(data.workspace, {
    registered: true,
    name: "repo",
    alreadyRegistered: true,
  });
});

Deno.test("repoUpgrade: a failed registration leaves the upgrade successful", async () => {
  const deps = makeUpgradeDeps({
    registerWorkspace: () => Promise.reject(new Error("list unreadable")),
  });
  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: "/repo",
      version: "1.0.0",
    }),
  );
  const data = completedData(events) as { workspace?: unknown };
  assertEquals(data.workspace, {
    registered: false,
    reason: "list unreadable",
  });
});

Deno.test("repoUpgrade: a failed upgrade registers nothing", async () => {
  let calls = 0;
  const deps = makeUpgradeDeps({
    upgrade: () => Promise.reject(new Error("boom")),
    registerWorkspace: () => {
      calls++;
      return Promise.resolve({ name: "repo", alreadyRegistered: false });
    },
  });
  const events = await collect<RepoUpgradeEvent>(
    repoUpgrade(createLibSwampContext(), deps, {
      path: "/repo",
      version: "1.0.0",
    }),
  );
  assertEquals(events.at(-1)?.kind, "error");
  assertEquals(calls, 0);
});

async function withRegistrarDirs(
  fn: (dirs: { root: string; configDir: string }) => Promise<void>,
): Promise<void> {
  // The real path, as import registers folders by their real path.
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp_repo_workspace_" }),
  );
  const configDir = join(root, "config");
  try {
    await withMockedEnv(
      { SWAMP_CONFIG_DIR: configDir, SWAMP_HOME: join(root, "data") },
      () => fn({ root, configDir }),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(root, { recursive: true });
    }
  }
}

async function initWithRegistrar(path: string, force = false) {
  return completedData(
    await collect<RepoInitEvent>(
      repoInit(
        createLibSwampContext(),
        {
          ...createRepoInitDeps("1.0.0"),
          registerWorkspace: createRepoWorkspaceRegistrar("1.0.0"),
        },
        { path, force, tools: [], version: "1.0.0", vault: false },
      ),
    ),
  ) as { workspace?: unknown };
}

async function upgradeWithRegistrar(path: string) {
  return completedData(
    await collect<RepoUpgradeEvent>(
      repoUpgrade(
        createLibSwampContext(),
        {
          ...createRepoUpgradeDeps("1.0.0"),
          registerWorkspace: createRepoWorkspaceRegistrar("1.0.0"),
        },
        { path, version: "1.0.0" },
      ),
    ),
  ) as { workspace?: unknown };
}

async function listedWorkspaces(configDir: string) {
  const registry = await new WorkspaceRegistryFileRepository(configDir).load();
  return (registry?.list() ?? []).map(({ name, path, origin }) => ({
    name,
    path,
    origin,
  }));
}

Deno.test("createRepoWorkspaceRegistrar: init then upgrade leaves one imported entry", async () => {
  await withRegistrarDirs(async ({ root, configDir }) => {
    const repoDir = join(root, "infra");
    assertEquals((await initWithRegistrar(repoDir)).workspace, {
      registered: true,
      name: "infra",
      alreadyRegistered: false,
    });
    assertEquals((await upgradeWithRegistrar(repoDir)).workspace, {
      registered: true,
      name: "infra",
      alreadyRegistered: true,
    });
    assertEquals((await initWithRegistrar(repoDir, true)).workspace, {
      registered: true,
      name: "infra",
      alreadyRegistered: true,
    });
    assertEquals(await listedWorkspaces(configDir), [
      { name: "infra", path: repoDir, origin: "imported" },
    ]);
  });
});

Deno.test("createRepoWorkspaceRegistrar: a folder listed under another name is not added again", async () => {
  await withRegistrarDirs(async ({ root, configDir }) => {
    const repoDir = join(root, "infra");
    await initWithRegistrar(repoDir);
    // re-list it under a chosen name, as `workspace import --name` would
    const deps = createWorkspaceDeps({ version: "1.0.0" });
    await deps.registry.update((r) => r.remove("infra"));
    await importWorkspace(deps, { path: repoDir, name: "prod" });
    assertEquals((await upgradeWithRegistrar(repoDir)).workspace, {
      registered: true,
      name: "prod",
      alreadyRegistered: true,
    });
    assertEquals(await listedWorkspaces(configDir), [
      { name: "prod", path: repoDir, origin: "imported" },
    ]);
  });
});

Deno.test({
  name:
    "createRepoWorkspaceRegistrar: a linked spelling of a listed folder is not added again",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withRegistrarDirs(async ({ root, configDir }) => {
      const repoDir = join(root, "infra");
      await initWithRegistrar(repoDir);
      const link = join(root, "infra-link");
      await Deno.symlink(repoDir, link, { type: "dir" });
      assertEquals((await upgradeWithRegistrar(link)).workspace, {
        registered: true,
        name: "infra",
        alreadyRegistered: true,
      });
      assertEquals(await listedWorkspaces(configDir), [
        { name: "infra", path: repoDir, origin: "imported" },
      ]);
    });
  },
});

Deno.test("createRepoWorkspaceRegistrar: another repo with the same folder name gets its own entry", async () => {
  await withRegistrarDirs(async ({ root, configDir }) => {
    const first = join(root, "a", "infra");
    const second = join(root, "b", "infra");
    await initWithRegistrar(first);
    assertEquals((await initWithRegistrar(second)).workspace, {
      registered: true,
      name: "infra-2",
      alreadyRegistered: false,
    });
    assertEquals(await listedWorkspaces(configDir), [
      { name: "infra", path: first, origin: "imported" },
      { name: "infra-2", path: second, origin: "imported" },
    ]);
  });
});

Deno.test("createRepoWorkspaceRegistrar: an unreadable list is reported and left unchanged", async () => {
  await withRegistrarDirs(async ({ root, configDir }) => {
    await Deno.mkdir(configDir, { recursive: true });
    const listFile = join(configDir, "workspaces.json");
    await Deno.writeTextFile(listFile, "{not json");
    const data = await initWithRegistrar(join(root, "infra"));
    const workspace = data.workspace as { registered: boolean; reason: string };
    assertEquals(workspace.registered, false);
    assert(workspace.reason.length > 0);
    assertEquals(await Deno.readTextFile(listFile), "{not json");
  });
});

Deno.test("createRepoWorkspaceRegistrar: no home folder leaves the init successful and unregistered", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp_repo_workspace_" });
  try {
    const data = await withMockedEnv(
      {
        HOME: undefined,
        USERPROFILE: undefined,
        SWAMP_HOME: undefined,
        SWAMP_CONFIG_DIR: undefined,
        XDG_CONFIG_HOME: undefined,
      },
      async () =>
        completedData(
          await collect<RepoInitEvent>(
            repoInit(
              createLibSwampContext(),
              {
                ...createRepoInitDeps("1.0.0"),
                registerWorkspace: createRepoWorkspaceRegistrar("1.0.0"),
              },
              {
                path: join(root, "infra"),
                force: false,
                tools: [],
                version: "1.0.0",
                vault: false,
              },
            ),
          ),
        ),
    ) as { workspace?: { registered: boolean } };
    assertEquals(data.workspace?.registered, false);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(root, { recursive: true });
    }
  }
});
