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

import { assertEquals } from "@std/assert/equals";
import { assertRejects } from "@std/assert/rejects";
import { assertStringIncludes } from "@std/assert/string-includes";
import { createLibSwampContext } from "../context.ts";
import { result } from "../stream.ts";
import { collect } from "../testing.ts";
import {
  extensionUpdate,
  type ExtensionUpdateDeps,
  type ExtensionUpdateEvent,
  type ExtensionUpdateInput,
} from "./update.ts";
import { LockfileRepository } from "../../infrastructure/persistence/lockfile_repository.ts";
import type { UpstreamExtensionsMap } from "../../infrastructure/persistence/upstream_extensions.ts";
import { DuplicateTypeUserError } from "../../domain/extensions/duplicate_type_user_error.ts";
import { ManagedLockfileUnpublishedError } from "./managed_lockfile_transaction.ts";
import { ConflictError } from "./pull.ts";

function shorthandUpstream(
  versions: Readonly<Record<string, string>>,
): UpstreamExtensionsMap {
  const map: UpstreamExtensionsMap = {};
  for (const [name, version] of Object.entries(versions)) {
    map[name] = { version, pulledAt: "1970-01-01T00:00:00.000Z" };
  }
  return map;
}

function makeDeps(
  overrides: Partial<ExtensionUpdateDeps> & {
    upstream?: Record<string, string>;
  } = {},
): ExtensionUpdateDeps {
  const { upstream, ...rest } = overrides;
  return {
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      shorthandUpstream(upstream ?? {}),
    ),
    getExtension: () => Promise.resolve(null),
    installExtension: () => Promise.resolve(undefined),
    ...rest,
  };
}

function makeCtx() {
  return createLibSwampContext();
}

Deno.test("extensionUpdate: no extensions installed yields no_extensions then completed", async () => {
  const deps = makeDeps();
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "no_extensions");
  assertEquals(events[1].kind, "completed");
  if (events[1].kind === "completed") {
    assertEquals(events[1].mode, "update");
    assertEquals(events[1].data.extensions.length, 0);
  }
});

Deno.test("extensionUpdate: result() resolves on empty installation", async () => {
  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), makeDeps(), { checkOnly: true }),
  );

  assertEquals(completed.kind, "completed");
  assertEquals(completed.mode, "check");
  assertEquals(completed.data.extensions.length, 0);
});

Deno.test("extensionUpdate: specific extension not installed yields error", async () => {
  const deps = makeDeps({ upstream: { "@ns/other": "2026.01.01.1" } });
  const input: ExtensionUpdateInput = {
    extensionName: "@ns/missing",
    checkOnly: false,
  };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "extension_not_installed");
  if (events[0].kind === "extension_not_installed") {
    assertEquals(events[0].name, "@ns/missing");
  }
  assertEquals(events[1].kind, "error");
});

Deno.test("extensionUpdate: a name that is only an object property is not installed", async () => {
  const deps = makeDeps({ upstream: { "@ns/other": "2026.01.01.1" } });
  for (const extensionName of ["constructor", "__proto__", "toString"]) {
    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, { extensionName, checkOnly: false }),
    );
    assertEquals(events.map((event) => event.kind), ["error"], extensionName);
  }
});

Deno.test("extensionUpdate: check mode with updates available", async () => {
  const deps = makeDeps({
    upstream: {
      "@ns/a": "2026.01.01.1",
      "@ns/b": "2026.02.01.1",
    },
    getExtension: (name) => {
      if (name === "@ns/a") {
        return Promise.resolve({ latestVersion: "2026.03.01.1" });
      }
      return Promise.resolve({ latestVersion: "2026.02.01.1" });
    },
  });
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "check");
    const ext = completed.data.extensions;
    assertEquals(ext.length, 2);
    const aStatus = ext.find((e) => e.name === "@ns/a");
    assertEquals(aStatus?.status, "update_available");
    const bStatus = ext.find((e) => e.name === "@ns/b");
    assertEquals(bStatus?.status, "up_to_date");
  }
});

Deno.test("extensionUpdate: check mode all up to date", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.02.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.02.01.1" }),
  });
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "check");
    assertEquals(completed.data.summary.upToDate, 1);
    assertEquals(completed.data.summary.updated, 0);
  }
});

Deno.test("extensionUpdate: update mode successfully updates", async () => {
  const installed: string[] = [];
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: (name, version) => {
      installed.push(`${name}@${version}`);
      return Promise.resolve(undefined);
    },
  });
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  assertEquals(installed, ["@ns/a@2026.03.01.1"]);

  const updating = events.find((e) => e.kind === "updating");
  if (updating?.kind === "updating") {
    assertEquals(updating.name, "@ns/a");
    assertEquals(updating.from, "2026.01.01.1");
    assertEquals(updating.to, "2026.03.01.1");
  }

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "update");
    assertEquals(completed.data.summary.updated, 1);
    assertEquals(completed.data.extensions[0].status, "updated");
  }
});

Deno.test("extensionUpdate: update mode with install failure", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () => {
      return Promise.reject(new Error("Network timeout"));
    },
  });
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.mode, "update");
    assertEquals(completed.data.summary.failed, 1);
    assertEquals(completed.data.extensions[0].status, "failed");
  }
});

Deno.test("extensionUpdate: a skill dir conflict leaves the extension not updated, points at pull, and the bulk update continues", async () => {
  const installed: string[] = [];
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1", "@ns/b": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: (name) => {
      installed.push(name);
      if (name === "@ns/a") {
        const dir = ".claude/skills/myskill";
        return Promise.reject(new ConflictError([dir], [dir]));
      }
      return Promise.resolve(undefined);
    },
  });

  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, { checkOnly: false }),
  );

  assertEquals(installed, ["@ns/a", "@ns/b"]);
  assertEquals(completed.kind, "completed");
  const a = completed.data.extensions.find((e) => e.name === "@ns/a");
  assertEquals(a?.status, "failed");
  const error = a?.status === "failed" ? a.error : "";
  assertStringIncludes(error, ".claude/skills/myskill");
  assertStringIncludes(error, "swamp extension pull @ns/a@2026.03.01.1");
  assertEquals(error.includes("--force"), false);
  assertEquals(error.includes("\n"), false);
  assertEquals(
    completed.data.extensions.find((e) => e.name === "@ns/b")?.status,
    "updated",
  );
});

function collision(
  rollback: ConstructorParameters<typeof DuplicateTypeUserError>[0]["rollback"],
): DuplicateTypeUserError {
  const occupant = (name: string) => ({
    extensionName: name,
    extensionVersion: "2026.01.01.1",
    canonicalPath: `/repo/${name}/models/m.ts`,
  });
  return new DuplicateTypeUserError({
    kind: "model",
    typeNormalized: "@ns/shared",
    existing: occupant("@ns/b"),
    conflicting: occupant("@ns/a"),
    rollback,
  });
}

Deno.test("extensionUpdate: a collision that was rolled back reports the version still installed (swamp-club#2724)", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () =>
      Promise.reject(collision({ status: "rolled-back" })),
  });

  const completed = (await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, { checkOnly: false }),
  )).find((e) => e.kind === "completed");

  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const status = completed.data.extensions[0];
    assertEquals(status.status, "failed");
    if (status.status === "failed") {
      assertEquals(status.installedVersion, "2026.01.01.1");
    }
  }
});

Deno.test("extensionUpdate: a collision whose install was kept reports kept_with_collision with both versions (swamp-club#2724)", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () =>
      Promise.reject(collision({
        status: "kept",
        kept: [{
          name: "@ns/a",
          version: "2026.03.01.1",
          priorVersion: "2026.01.01.1",
        }],
      })),
  });

  const completed = (await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, { checkOnly: false }),
  )).find((e) => e.kind === "completed");

  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const status = completed.data.extensions[0];
    assertEquals(status.status, "kept_with_collision");
    if (status.status === "kept_with_collision") {
      assertEquals(status.name, "@ns/a");
      assertEquals(status.previousVersion, "2026.01.01.1");
      assertEquals(status.newVersion, "2026.03.01.1");
      assertEquals(status.error.includes("installed anyway"), true);
    }
    assertEquals(completed.data.summary.failed, 0);
    assertEquals(completed.data.summary.keptWithCollision, 1);
  }
});

Deno.test("extensionUpdate: registry fetch failure records not_found", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve(null),
  });
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.extensions[0].status, "not_found");
    assertEquals(completed.data.summary.failed, 1);
  }
});

import type { InstallResult, ShadowedTypeInfo } from "./pull.ts";

function buildInstallResult(
  name: string,
  version: string,
  pruned: string[],
  shadowedTypes: ShadowedTypeInfo[] = [],
): InstallResult {
  return {
    name,
    version,
    description: undefined,
    extractedFiles: [`.swamp/pulled-extensions/${name}/models/main.ts`],
    integrityStatus: "verified",
    repository: undefined,
    platforms: [],
    safetyWarnings: [],
    binaries: [],
    conflicts: [],
    missingSourceFiles: [],
    hasSkills: false,
    hasSkillScripts: false,
    skillFiles: [],
    dependencies: [],
    dependencyResults: [],
    extendsTypes: [],
    pruned,
    shadowedTypes,
    createdPaths: [`.swamp/pulled-extensions/${name}/models/main.ts`],
  };
}

Deno.test(
  "extensionUpdate: emits shadowed-by-local event when installExtension returns shadowedTypes",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(
          buildInstallResult(name, version, [], [
            {
              type: "@ns/a",
              kind: "model",
              localSourcePath: "/repo/extensions/models/a.ts",
            },
          ]),
        ),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    const shadowed = events.find((e) => e.kind === "shadowed-by-local");
    if (shadowed?.kind !== "shadowed-by-local") {
      throw new Error(
        `expected shadowed-by-local event, got: ${
          events.map((e) => e.kind).join(", ")
        }`,
      );
    }
    assertEquals(shadowed.name, "@ns/a");
    assertEquals(shadowed.types.length, 1);
    assertEquals(shadowed.types[0].type, "@ns/a");
    assertEquals(shadowed.types[0].kind, "model");
    assertEquals(
      shadowed.types[0].localSourcePath,
      "/repo/extensions/models/a.ts",
    );
  },
);

Deno.test(
  "extensionUpdate: no shadowed-by-local event when shadowedTypes is empty",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(buildInstallResult(name, version, [])),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    assertEquals(
      events.find((e) => e.kind === "shadowed-by-local"),
      undefined,
    );
  },
);

Deno.test(
  "extensionUpdate: no shadowed-by-local event when shadowedTypes is undefined",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) => {
        const r = buildInstallResult(name, version, []);
        r.shadowedTypes = undefined;
        return Promise.resolve(r);
      },
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    assertEquals(
      events.find((e) => e.kind === "shadowed-by-local"),
      undefined,
    );
  },
);

Deno.test(
  "extensionUpdate: emits orphans-pruned event when installExtension returns pruned paths",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(
          buildInstallResult(name, version, [
            ".swamp/pulled-extensions/@ns/a/models/old_helper.ts",
          ]),
        ),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    const orphansPruned = events.find((e) => e.kind === "orphans-pruned");
    if (orphansPruned?.kind !== "orphans-pruned") {
      throw new Error(
        `expected orphans-pruned event, got: ${
          events.map((e) => e.kind).join(", ")
        }`,
      );
    }
    assertEquals(orphansPruned.name, "@ns/a");
    assertEquals(orphansPruned.from, "2026.01.01.1");
    assertEquals(orphansPruned.to, "2026.03.01.1");
    assertEquals(orphansPruned.paths, [
      ".swamp/pulled-extensions/@ns/a/models/old_helper.ts",
    ]);
  },
);

Deno.test("extensionUpdate: check mode includes channel from lockfile in status", async () => {
  const deps: ExtensionUpdateDeps = {
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      {
        "@ns/a": {
          version: "2026.01.01.1",
          pulledAt: "1970-01-01T00:00:00.000Z",
          channel: "beta",
        },
      },
    ),
    getExtension: () => Promise.resolve({ latestVersion: "2026.02.01.1" }),
    installExtension: () => Promise.resolve(undefined),
  };
  const input: ExtensionUpdateInput = { checkOnly: true };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const ext = completed.data.extensions[0];
    assertEquals(ext.status, "update_available");
    if (ext.status === "update_available") {
      assertEquals(ext.channel, "beta");
    }
  }
});

Deno.test("extensionUpdate: update mode includes channel from lockfile in updated status", async () => {
  const deps: ExtensionUpdateDeps = {
    lockfileRepository: new LockfileRepository(
      "/test/repo/upstream_extensions.json",
      {
        "@ns/a": {
          version: "2026.01.01.1",
          pulledAt: "1970-01-01T00:00:00.000Z",
          channel: "beta",
        },
      },
    ),
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () => Promise.resolve(undefined),
  };
  const input: ExtensionUpdateInput = { checkOnly: false };

  const events = await collect<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, input),
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    const ext = completed.data.extensions[0];
    assertEquals(ext.status, "updated");
    if (ext.status === "updated") {
      assertEquals(ext.channel, "beta");
    }
  }
});

Deno.test(
  "extensionUpdate: NO orphans-pruned event when result has empty pruned list",
  async () => {
    const deps = makeDeps({
      upstream: { "@ns/a": "2026.01.01.1" },
      getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
      installExtension: (name, version) =>
        Promise.resolve(buildInstallResult(name, version, [])),
    });
    const input: ExtensionUpdateInput = { checkOnly: false };

    const events = await collect<ExtensionUpdateEvent>(
      extensionUpdate(makeCtx(), deps, input),
    );

    assertEquals(
      events.find((e) => e.kind === "orphans-pruned"),
      undefined,
    );
  },
);

Deno.test("extensionUpdate: check mode carries fallbackLockfile to completed", async () => {
  const deps = makeDeps({
    upstream: { "@test/ext": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.01.01.1" }),
  });

  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), deps, {
      checkOnly: true,
      fallbackLockfile: true,
    }),
  );

  assertEquals(completed.fallbackLockfile, true);
});

Deno.test("extensionUpdate: empty fallback lockfile still carries fallbackLockfile", async () => {
  const completed = await result<ExtensionUpdateEvent>(
    extensionUpdate(makeCtx(), makeDeps(), {
      checkOnly: true,
      fallbackLockfile: true,
    }),
  );

  assertEquals(completed.fallbackLockfile, true);
});

Deno.test("extensionUpdate: an update whose only failure is the lockfile publish counts as updated, then rejects (swamp-club#2838)", async () => {
  const deps = makeDeps({
    upstream: { "@ns/a": "2026.01.01.1" },
    getExtension: () => Promise.resolve({ latestVersion: "2026.03.01.1" }),
    installExtension: () =>
      Promise.reject(
        new ManagedLockfileUnpublishedError(new Error("push refused")),
      ),
  });
  const events: ExtensionUpdateEvent[] = [];

  await assertRejects(
    async () => {
      for await (
        const event of extensionUpdate(makeCtx(), deps, { checkOnly: false })
      ) {
        events.push(event);
      }
    },
    ManagedLockfileUnpublishedError,
    "push refused",
  );

  const completed = events.find((e) => e.kind === "completed");
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.summary.failed, 0);
    assertEquals(completed.data.extensions[0].status, "updated");
  }
});
