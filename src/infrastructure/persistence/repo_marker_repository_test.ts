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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import type { z } from "zod";
import {
  configure,
  type LogRecord,
  reset as resetLogging,
} from "@logtape/logtape";
import { ProcessRuntime } from "../runtime/process_runtime.ts";
import {
  EmptyRepoMarkerError,
  replayPendingMarkerWarnings,
  type RepoMarkerData,
  RepoMarkerRepository,
  resourceSizePolicyFromMarker,
} from "./repo_marker_repository.ts";
import type {
  DatastoreBlockSchema,
  RepoMarkerSchema,
} from "../../domain/repo/repo_marker_schema.ts";
import type { DatastoreConfigData } from "../../domain/datastore/datastore_config.ts";
import { ResourceSizePolicy } from "../../domain/data/resource_size_policy.ts";
import { errorPaths } from "../../domain/errors.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { SwampVersion } from "../../domain/repo/swamp_version.ts";
import { assertPathEquals } from "./path_test_helpers.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-marker-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("RepoMarkerRepository.getMarkerPath returns correct path", () => {
  const repo = new RepoMarkerRepository();
  const repoPath = RepoPath.create("/some/repo");

  const markerPath = repo.getMarkerPath(repoPath);

  assertPathEquals(markerPath, "/some/repo/.swamp.yaml");
});

Deno.test("RepoMarkerRepository.exists returns false when marker does not exist", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const result = await repo.exists(repoPath);

    assertEquals(result, false);
  });
});

Deno.test("RepoMarkerRepository.exists returns true when marker exists", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    await Deno.writeTextFile(markerPath, "swampVersion: 0.1.0\n");

    const result = await repo.exists(repoPath);

    assertEquals(result, true);
  });
});

Deno.test("RepoMarkerRepository.exists returns false for directory at marker path", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    await Deno.mkdir(join(dir, ".swamp.yaml"));

    const result = await repo.exists(repoPath);

    assertEquals(result, false);
  });
});

Deno.test("RepoMarkerRepository.read returns null when marker does not exist", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const result = await repo.read(repoPath);

    assertEquals(result, null);
  });
});

const CONTENTS_WITHOUT_SETTINGS = [
  "",
  "\n",
  "# only a comment\n",
  "---\n",
  "null\n",
  "{}\n",
  "[]\n",
  "- swampVersion\n",
  "swampVersion\n",
  "0\n",
  "false\n",
];

Deno.test("RepoMarkerRepository.read refuses a marker without settings, naming the file", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    const markerPath = repo.getMarkerPath(repoPath);
    for (const content of CONTENTS_WITHOUT_SETTINGS) {
      await Deno.writeTextFile(markerPath, content);

      const error = await assertRejects(
        () => repo.read(repoPath),
        EmptyRepoMarkerError,
        "holds no settings",
        JSON.stringify(content),
      );

      assertStringIncludes(error.message, markerPath);
      assertEquals(errorPaths(error), [markerPath]);
      assertEquals(await Deno.readTextFile(markerPath), content);
    }
  });
});

Deno.test("RepoMarkerRepository.read accepts a marker with a single key", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    await Deno.writeTextFile(repo.getMarkerPath(repoPath), "logLevel: debug\n");

    assertEquals((await repo.read(repoPath))?.logLevel, "debug");
  });
});

Deno.test("RepoMarkerRepository.readUnlessEmpty gives null for a missing marker or one without settings, and still refuses invalid YAML", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    const markerPath = repo.getMarkerPath(repoPath);
    assertEquals(await repo.readUnlessEmpty(repoPath), null);
    for (const content of CONTENTS_WITHOUT_SETTINGS) {
      await Deno.writeTextFile(markerPath, content);
      assertEquals(await repo.readUnlessEmpty(repoPath), null);
    }

    await Deno.writeTextFile(markerPath, "swampVersion: 0.1.0\n");
    assertEquals(
      (await repo.readUnlessEmpty(repoPath))?.swampVersion,
      "0.1.0",
    );

    await Deno.writeTextFile(markerPath, "datastore: [\n");
    await assertRejects(() => repo.readUnlessEmpty(repoPath));
  });
});

Deno.test("RepoMarkerRepository.read parses YAML correctly", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const content = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
`;
    await Deno.writeTextFile(markerPath, content);

    const result = await repo.read(repoPath);

    assertEquals(result !== null, true);
    assertEquals(result!.swampVersion, "1.2.3");
    assertEquals(result!.initializedAt, "2024-01-15T10:30:00.000Z");
    assertEquals(result!.upgradedAt, undefined);
  });
});

Deno.test("RepoMarkerRepository.read parses YAML with upgradedAt", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const content = `swampVersion: "2.0.0"
initializedAt: "2024-01-15T10:30:00.000Z"
upgradedAt: "2024-02-20T14:00:00.000Z"
`;
    await Deno.writeTextFile(markerPath, content);

    const result = await repo.read(repoPath);

    assertEquals(result !== null, true);
    assertEquals(result!.swampVersion, "2.0.0");
    assertEquals(result!.initializedAt, "2024-01-15T10:30:00.000Z");
    assertEquals(result!.upgradedAt, "2024-02-20T14:00:00.000Z");
  });
});

Deno.test("RepoMarkerRepository.read parses garbage collection retention", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
garbageCollection:
  workflowRuns: 7d
  outputs: 1d
`,
    );

    const result = await repo.read(repoPath);

    assertEquals(result?.garbageCollection, {
      workflowRuns: "7d",
      outputs: "1d",
    });
  });
});

Deno.test("RepoMarkerRepository.read rejects invalid garbage collection retention", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
garbageCollection:
  workflowRuns: never
`,
    );

    await assertRejects(
      () => repo.read(repoPath),
      Error,
      "garbageCollection.workflowRuns must be a positive duration",
    );
  });
});

Deno.test("RepoMarkerRepository.read parses every retention key", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
garbageCollection:
  retention: 30d
  automatic: true
  workflowRuns: 14d
  evaluatedSnapshots: 3d
  outputs: 7d
  data: 30d
  audit: 90d
  bookkeeping: 24h
`,
    );

    const result = await repo.read(RepoPath.create(dir));

    assertEquals(result?.garbageCollection, {
      retention: "30d",
      automatic: true,
      workflowRuns: "14d",
      evaluatedSnapshots: "3d",
      outputs: "7d",
      data: "30d",
      audit: "90d",
      bookkeeping: "24h",
    });
  });
});

Deno.test("resourceSizePolicyFromMarker: reads resourceSize limits from .swamp.yaml", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
resourceSize:
  warnBytes: 1000
  maxBytes: 5000
`,
    );

    const policy = resourceSizePolicyFromMarker(
      await repo.read(RepoPath.create(dir)),
    );

    assertEquals([policy.warnBytes, policy.maxBytes], [1000, 5000]);
  });
});

Deno.test("RepoMarkerRepository.read keeps a bad resourceSize block as written and the policy ignores it", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
resourceSize:
  warnBytes: lots
  maxbytes: 5
`,
    );

    const marker = await repo.read(RepoPath.create(dir));

    assertEquals(marker?.resourceSize as unknown, {
      warnBytes: "lots",
      maxbytes: 5,
    });
    assertEquals(
      resourceSizePolicyFromMarker(marker),
      ResourceSizePolicy.DEFAULT,
    );
  });
});

Deno.test("resourceSizePolicyFromMarker: no marker or no block means the defaults", () => {
  assertEquals(resourceSizePolicyFromMarker(null), ResourceSizePolicy.DEFAULT);
});

Deno.test("RepoMarkerRepository.read keeps a block with an unknown key", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
garbageCollection:
  workflowRuns: 7d
  runs: 1d
`,
    );

    const result = await repo.read(RepoPath.create(dir));

    assertEquals(result?.garbageCollection?.workflowRuns, "7d");
  });
});

Deno.test("RepoMarkerRepository.read keeps a bad value in a newly recognised key as written", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
garbageCollection:
  workflowRuns: 7d
  evaluatedSnapshots: 14d
  data: forever
`,
    );

    const result = await repo.read(RepoPath.create(dir));

    // Loaded, never refused, and kept as written so a command that rewrites
    // .swamp.yaml saves the user's block unchanged; RetentionPolicy ignores
    // the bad values.
    assertEquals(result?.garbageCollection, {
      workflowRuns: "7d",
      evaluatedSnapshots: "14d",
      data: "forever",
    });
    await repo.write(RepoPath.create(dir), result!);
    assertEquals(
      (await repo.read(RepoPath.create(dir)))?.garbageCollection,
      result?.garbageCollection,
    );
  });
});

Deno.test("RepoMarkerRepository.write and read roundtrip garbage collection retention", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    const marker = {
      swampVersion: "1.2.3",
      initializedAt: "2024-01-15T10:30:00.000Z",
      garbageCollection: { workflowRuns: "2w", outputs: "1d" },
    };

    await repo.write(repoPath, marker);

    assertEquals(await repo.read(repoPath), marker);
  });
});

Deno.test("RepoMarkerRepository.write creates valid YAML", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const data = {
      swampVersion: "1.0.0",
      initializedAt: "2024-01-15T10:30:00.000Z",
    };

    await repo.write(repoPath, data);

    const markerPath = join(dir, ".swamp.yaml");
    const content = await Deno.readTextFile(markerPath);
    assertStringIncludes(content, "swampVersion:");
    assertStringIncludes(content, "1.0.0");
    assertStringIncludes(content, "initializedAt:");
    assertStringIncludes(content, "2024-01-15T10:30:00.000Z");
  });
});

Deno.test("RepoMarkerRepository.write creates valid YAML with upgradedAt", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const data = {
      swampVersion: "2.0.0",
      initializedAt: "2024-01-15T10:30:00.000Z",
      upgradedAt: "2024-02-20T14:00:00.000Z",
    };

    await repo.write(repoPath, data);

    const markerPath = join(dir, ".swamp.yaml");
    const content = await Deno.readTextFile(markerPath);
    assertStringIncludes(content, "upgradedAt:");
    assertStringIncludes(content, "2024-02-20T14:00:00.000Z");
  });
});

Deno.test("RepoMarkerRepository.write and read roundtrip", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const original = {
      swampVersion: "1.2.3",
      initializedAt: "2024-01-15T10:30:00.000Z",
      upgradedAt: "2024-02-20T14:00:00.000Z",
    };

    await repo.write(repoPath, original);
    const result = await repo.read(repoPath);

    assertEquals(result, original);
  });
});

Deno.test("RepoMarkerRepository.createInitMarker creates correct data", () => {
  const repo = new RepoMarkerRepository();
  const version = SwampVersion.create("1.0.0");

  const marker = repo.createInitMarker(version);

  assertEquals(marker.swampVersion, "1.0.0");
  assertEquals(typeof marker.initializedAt, "string");
  const date = new Date(marker.initializedAt);
  assertEquals(isNaN(date.getTime()), false);
  assertEquals(marker.upgradedAt, undefined);
});

Deno.test("RepoMarkerRepository.createUpgradeMarker preserves existing data", () => {
  const repo = new RepoMarkerRepository();
  const existing = {
    swampVersion: "1.0.0",
    initializedAt: "2024-01-15T10:30:00.000Z",
  };
  const newVersion = SwampVersion.create("2.0.0");

  const marker = repo.createUpgradeMarker(existing, newVersion);

  assertEquals(marker.swampVersion, "2.0.0");
  assertEquals(marker.initializedAt, "2024-01-15T10:30:00.000Z");
  assertEquals(typeof marker.upgradedAt, "string");
  const date = new Date(marker.upgradedAt!);
  assertEquals(isNaN(date.getTime()), false);
});

Deno.test("RepoMarkerRepository.read rejects removed defaultDriver with actionable error", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    await Deno.writeTextFile(
      repo.getMarkerPath(repoPath),
      [
        "swampVersion: 1.2.3",
        "initializedAt: 2024-01-15T10:30:00.000Z",
        "defaultDriver: docker",
        "defaultDriverConfig:",
        "  image: alpine:latest",
      ].join("\n"),
    );

    const error = await assertRejects(() => repo.read(repoPath), Error);
    assertStringIncludes(
      error.message,
      "The 'defaultDriver' field has been removed",
    );
    assertStringIncludes(error.message, "design/enablers/remote-execution.md");
  });
});

Deno.test("RepoMarkerRepository.write and read roundtrip with telemetryDisabled", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const original = {
      swampVersion: "1.2.3",
      initializedAt: "2024-01-15T10:30:00.000Z",
      telemetryDisabled: true,
    };

    await repo.write(repoPath, original);
    const result = await repo.read(repoPath);

    assertEquals(result, original);
  });
});

Deno.test("RepoMarkerRepository.read promotes legacy `tool` to `tools` and strips legacy field", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const content = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
tool: claude
`;
    await Deno.writeTextFile(markerPath, content);

    const result = await repo.read(repoPath);

    assertEquals(result !== null, true);
    assertEquals(result!.tools, ["claude"]);
    assertEquals(result!.tool, undefined);
  });
});

Deno.test("RepoMarkerRepository.read translates legacy `tool: none` into an empty tools array", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const content = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
tool: none
`;
    await Deno.writeTextFile(markerPath, content);

    const result = await repo.read(repoPath);

    // Legacy `tool: none` is the "no tools enrolled" sentinel and should
    // promote to `tools: []` (matching a fresh `--tool none` init), not
    // `tools: ["none"]` (which leaks the sentinel into the array).
    assertEquals(result!.tools, []);
    assertEquals(result!.tool, undefined);
  });
});

Deno.test("RepoMarkerRepository.read prefers `tools` when both fields are present", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const content = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
tool: claude
tools:
  - kiro
  - opencode
`;
    await Deno.writeTextFile(markerPath, content);

    const result = await repo.read(repoPath);

    assertEquals(result!.tools, ["kiro", "opencode"]);
    assertEquals(result!.tool, undefined);
  });
});

Deno.test("RepoMarkerRepository.read passes `tools` through unchanged", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const content = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
tools:
  - claude
  - kiro
`;
    await Deno.writeTextFile(markerPath, content);

    const result = await repo.read(repoPath);

    assertEquals(result!.tools, ["claude", "kiro"]);
    assertEquals(result!.tool, undefined);
  });
});

Deno.test("RepoMarkerRepository.write drops legacy `tool` field", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const data: RepoMarkerData = {
      swampVersion: "1.0.0",
      initializedAt: "2024-01-15T10:30:00.000Z",
      tool: "claude",
      tools: ["claude"],
    };

    await repo.write(repoPath, data);

    const markerPath = join(dir, ".swamp.yaml");
    const content = await Deno.readTextFile(markerPath);
    assertStringIncludes(content, "tools:");
    assertEquals(content.match(/^tool:/m), null);
  });
});

Deno.test("RepoMarkerRepository round-trips a legacy marker into the canonical shape", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const markerPath = join(dir, ".swamp.yaml");
    const legacy = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
tool: kiro
`;
    await Deno.writeTextFile(markerPath, legacy);

    const read = await repo.read(repoPath);
    await repo.write(repoPath, read!);

    const rewritten = await Deno.readTextFile(markerPath);
    assertStringIncludes(rewritten, "tools:");
    assertStringIncludes(rewritten, "kiro");
    assertEquals(rewritten.match(/^tool:/m), null);

    const reread = await repo.read(repoPath);
    assertEquals(reread!.tools, ["kiro"]);
    assertEquals(reread!.tool, undefined);
  });
});

Deno.test("RepoMarkerRepository round-trips an empty `tools` array", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const data: RepoMarkerData = {
      swampVersion: "1.0.0",
      initializedAt: "2024-01-15T10:30:00.000Z",
      tools: [],
    };

    await repo.write(repoPath, data);
    const result = await repo.read(repoPath);

    assertEquals(result!.tools, []);
    assertEquals(result!.tool, undefined);
  });
});

Deno.test("RepoMarkerRepository.createUpgradeMarker always sets upgradedAt", () => {
  const repo = new RepoMarkerRepository();
  const existing = {
    swampVersion: "1.0.0",
    initializedAt: "2024-01-15T10:30:00.000Z",
    upgradedAt: "2024-02-01T00:00:00.000Z",
  };
  const newVersion = SwampVersion.create("3.0.0");

  const marker = repo.createUpgradeMarker(existing, newVersion);

  assertEquals(marker.upgradedAt !== undefined, true);
  assertEquals(marker.upgradedAt !== existing.upgradedAt, true);
});

Deno.test("RepoMarkerRepository.writeUpgrade: writes only when a setting besides upgradedAt differs", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    const stored = {
      swampVersion: "1.0.0",
      initializedAt: "2024-01-15T10:30:00.000Z",
    };
    await repo.write(repoPath, stored);
    const upgradedAt = "2024-02-20T14:00:00.000Z";

    assertEquals(
      await repo.writeUpgrade(repoPath, { ...stored, upgradedAt }),
      false,
    );
    assertEquals(await repo.read(repoPath), stored);

    const changed = { ...stored, swampVersion: "1.1.0", upgradedAt };
    assertEquals(await repo.writeUpgrade(repoPath, changed), true);
    assertEquals(await repo.read(repoPath), changed);
  });
});

Deno.test("RepoMarkerRepository.write and read roundtrip with defaultVault", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const original = {
      swampVersion: "1.2.3",
      initializedAt: "2024-01-15T10:30:00.000Z",
      defaultVault: "my-secure-vault",
    };

    await repo.write(repoPath, original);
    const result = await repo.read(repoPath);

    assertEquals(result?.defaultVault, "my-secure-vault");
  });
});

Deno.test("RepoMarkerRepository.write: uses double quotes for string values", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const data = {
      swampVersion: "1.0.0",
      initializedAt: "2024-01-15T10:30:00.000Z",
      upgradedAt: "2024-02-20T14:00:00.000Z",
    };

    await repo.write(repoPath, data);

    const markerPath = join(dir, ".swamp.yaml");
    const content = await Deno.readTextFile(markerPath);
    assertStringIncludes(content, 'initializedAt: "2024-01-15T10:30:00.000Z"');
    assertStringIncludes(content, 'upgradedAt: "2024-02-20T14:00:00.000Z"');
  });
});

Deno.test("RepoMarkerRepository.read: missing defaultVault returns undefined", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);

    const original = {
      swampVersion: "1.2.3",
      initializedAt: "2024-01-15T10:30:00.000Z",
    };

    await repo.write(repoPath, original);
    const result = await repo.read(repoPath);

    assertEquals(result?.defaultVault, undefined);
  });
});

type SameKeys<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never]
  ? true
  : { onlyInFirst: Exclude<A, B>; onlyInSecond: Exclude<B, A> };

Deno.test("RepoMarkerSchema: lists exactly the keys of RepoMarkerData and DatastoreConfigData", () => {
  // a key added to the interface or the schema alone fails deno check here
  const topLevel: SameKeys<
    keyof z.input<typeof RepoMarkerSchema>,
    keyof RepoMarkerData
  > = true;
  const datastore: SameKeys<
    keyof z.input<typeof DatastoreBlockSchema>,
    keyof DatastoreConfigData
  > = true;
  assertEquals([topLevel, datastore], [true, true]);
});

Deno.test("RepoMarkerRepository.read keeps unknown and misplaced keys as written", async () => {
  await withTempDir(async (dir) => {
    const repo = new RepoMarkerRepository();
    const repoPath = RepoPath.create(dir);
    await Deno.writeTextFile(
      join(dir, ".swamp.yaml"),
      `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
strayKey: kept
datastore:
  type: "@swamp/s3-datastore"
  format: 3
  serverAddress: https://serve.example.com
  config:
    bucket: example-bucket
`,
    );

    const result = await repo.read(repoPath);

    assertEquals(result?.serverAddress, undefined);
    assertEquals(
      (result?.datastore as Record<string, unknown> | undefined)
        ?.serverAddress,
      "https://serve.example.com",
    );
    assertEquals(
      (result as unknown as Record<string, unknown>).strayKey,
      "kept",
    );

    await repo.write(repoPath, result!);
    const reread = await repo.read(repoPath);
    assertEquals(reread, result);
  });
});

const STRAY_MARKER = `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
strayKey: 1
datastore:
  type: filesystem
  serverAddress: https://serve.example.com
`;

/**
 * runs fn in a fresh process runtime with logging unconfigured; capture()
 * configures a sink and returns the warnings it has seen so far
 */
async function withMarkerWarnings(
  fn: (capture: () => Promise<() => string[]>) => Promise<void>,
): Promise<void> {
  await new ProcessRuntime(crypto.randomUUID()).run(async () => {
    await resetLogging();
    try {
      await fn(async () => {
        const records: LogRecord[] = [];
        await configure({
          sinks: { capture: (record: LogRecord) => records.push(record) },
          loggers: [
            {
              category: ["swamp", "persistence", "repo-marker"],
              lowestLevel: "warning",
              sinks: ["capture"],
            },
            {
              category: ["logtape", "meta"],
              lowestLevel: "warning",
              sinks: [],
            },
          ],
          reset: true,
        });
        return () =>
          records.map((r) => r.message.map((part) => String(part)).join(""));
      });
    } finally {
      await resetLogging();
    }
  });
}

async function writeMarker(dir: string, content: string): Promise<RepoPath> {
  await Deno.writeTextFile(join(dir, ".swamp.yaml"), content);
  return RepoPath.create(dir);
}

Deno.test("replayPendingMarkerWarnings: a warning raised before logging starts is logged once it does, and once only", async () => {
  await withTempDir(async (dir) => {
    await withMarkerWarnings(async (capture) => {
      const repo = new RepoMarkerRepository();
      const repoPath = await writeMarker(dir, STRAY_MARKER);

      await repo.read(repoPath);
      replayPendingMarkerWarnings();
      const warnings = await capture();
      assertEquals(warnings(), []);

      replayPendingMarkerWarnings();
      await repo.read(repoPath);
      replayPendingMarkerWarnings();

      assertEquals(warnings().length, 2);
      assertStringIncludes(warnings()[0], 'ignoring unknown key "strayKey"');
      assertStringIncludes(
        warnings()[1],
        'ignoring "datastore.serverAddress": it belongs at the top level',
      );
    });
  });
});

Deno.test("replayPendingMarkerWarnings: hidden leaves the warnings for the command's own read", async () => {
  await withTempDir(async (dir) => {
    await withMarkerWarnings(async (capture) => {
      const repo = new RepoMarkerRepository();
      const repoPath = await writeMarker(dir, STRAY_MARKER);

      await repo.read(repoPath);
      const warnings = await capture();
      replayPendingMarkerWarnings({ hidden: true });
      assertEquals(warnings(), []);

      await repo.read(repoPath);
      replayPendingMarkerWarnings();
      await repo.read(repoPath);

      assertEquals(warnings().length, 2);
    });
  });
});

Deno.test("replayPendingMarkerWarnings: the queue keeps at most 50 warnings", async () => {
  await withTempDir(async (dir) => {
    await withMarkerWarnings(async (capture) => {
      const repo = new RepoMarkerRepository();
      const lines = Array.from({ length: 30 }, (_, i) => `stray${i}: ${i}`);
      for (const name of ["a", "b", "c"]) {
        await Deno.mkdir(join(dir, name));
        await repo.read(
          await writeMarker(
            join(dir, name),
            `swampVersion: "1.2.3"
initializedAt: "2024-01-15T10:30:00.000Z"
${lines.join("\n")}
`,
          ),
        );
      }

      const warnings = await capture();
      replayPendingMarkerWarnings();

      assertEquals(warnings().length, 50);
    });
  });
});
