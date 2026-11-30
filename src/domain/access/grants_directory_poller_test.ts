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
import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  assertPollCycleRoots,
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { withSpan } from "../../infrastructure/tracing/mod.ts";
import { atomicWriteTextFile } from "../../infrastructure/persistence/atomic_write.ts";
import { validateGrantCondition } from "../../infrastructure/cel/grant_condition_environment.ts";
import { GrantsDirectoryPoller } from "./grants_directory_poller.ts";
import type { FileGrantStore } from "./grant_file_reconciler.ts";
import type { PolicySnapshotLoader } from "./policy_snapshot_loader.ts";
import type { Grant } from "../models/access/grant_model.ts";
import type {
  GrantUsernameResolver,
  UsernameLookup,
  UsernameResolutionRequest,
} from "./grant_username_resolution.ts";

const VALID_GRANT_YAML =
  `grants:\n  - subject: "user:adam"\n    effect: allow\n    actions: [run]\n    resource: "workflow:*"`;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-poller-test-" });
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

function createMockFileGrantStore(): FileGrantStore & { writeCalls: number } {
  const mock = {
    writeCalls: 0,
    queryFileGrants() {
      return Promise.resolve(
        new Map<
          string,
          { grant: Grant; modelId: string; instanceName: string }
        >(),
      );
    },
    ensureDefinition(_instanceName: string) {
      return Promise.resolve(crypto.randomUUID());
    },
    writeGrant(
      _modelId: string,
      _instanceName: string,
      _grant: Grant,
    ) {
      mock.writeCalls++;
      return Promise.resolve();
    },
  };
  return mock;
}

function createMockLoader(): {
  loader: PolicySnapshotLoader;
  loadCalls: number;
  reset: () => void;
} {
  const state = { loadCalls: 0 };
  const loader = {
    load() {
      state.loadCalls++;
      return Promise.resolve(
        undefined as unknown as ReturnType<PolicySnapshotLoader["load"]>,
      );
    },
  } as unknown as PolicySnapshotLoader;
  return {
    loader,
    get loadCalls() {
      return state.loadCalls;
    },
    reset() {
      state.loadCalls = 0;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

Deno.test("GrantsDirectoryPoller: start and stop lifecycle", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 60_000,
    });

    await poller.start();
    await poller.stop();
  });
});

Deno.test("GrantsDirectoryPoller: detects new file and triggers reconcile + load", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();

    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls > 0, true, "load() should have been called");
    assertEquals(store.writeCalls > 0, true, "grants should have been written");
  });
});

Deno.test("GrantsDirectoryPoller: detects modified file content", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();
    store.writeCalls = 0;

    const modifiedYaml =
      `grants:\n  - subject: "user:sarah"\n    effect: allow\n    actions: [read]\n    resource: "data:*"`;
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), modifiedYaml);

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls > 0, true, "load() should have been called");
  });
});

Deno.test("GrantsDirectoryPoller: detects removed file", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();

    await Deno.remove(join(grantsDir, "team.yaml"));

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls > 0, true, "load() should have been called");
  });
});

Deno.test("GrantsDirectoryPoller: unchanged files produce no reconcile", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();
    store.writeCalls = 0;

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls, 0, "load() should not have been called");
    assertEquals(store.writeCalls, 0, "no grants should have been written");
  });
});

Deno.test("GrantsDirectoryPoller: external grants file changes detected", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const externalFile = join(dir, "external-grants.yaml");
    await Deno.writeTextFile(externalFile, VALID_GRANT_YAML);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsFile: externalFile,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();

    const modifiedYaml =
      `grants:\n  - subject: "user:sarah"\n    effect: deny\n    actions: [run]\n    resource: "workflow:*"`;
    await Deno.writeTextFile(externalFile, modifiedYaml);

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls > 0, true, "load() should have been called");
  });
});

Deno.test("GrantsDirectoryPoller: handles missing grants directory gracefully", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "nonexistent-grants");

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    await delay(150);
    await poller.stop();
  });
});

Deno.test("GrantsDirectoryPoller: ignores non-YAML files", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "readme.txt"), "not a grant file");

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();

    await Deno.writeTextFile(
      join(grantsDir, "readme.txt"),
      "modified non-yaml",
    );

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls, 0, "load() should not have been called");
  });
});

Deno.test("GrantsDirectoryPoller: ignores dot-prefixed files", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();

    await Deno.writeTextFile(
      join(grantsDir, ".hidden.yaml"),
      VALID_GRANT_YAML,
    );

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls, 0, "load() should not have been called");
  });
});

Deno.test("GrantsDirectoryPoller: external grants dir changes detected", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const extDir = join(dir, "ext-grants");
    await ensureDir(extDir);
    await Deno.writeTextFile(join(extDir, "team.yaml"), VALID_GRANT_YAML);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsDir: extDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();

    const modifiedYaml =
      `grants:\n  - subject: "user:sarah"\n    effect: deny\n    actions: [run]\n    resource: "workflow:*"`;
    await Deno.writeTextFile(join(extDir, "team.yaml"), modifiedYaml);

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls > 0, true, "load() should have been called");
  });
});

Deno.test("GrantsDirectoryPoller: new file in external grants dir triggers reconcile", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const extDir = join(dir, "ext-grants");
    await ensureDir(extDir);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsDir: extDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();
    store.writeCalls = 0;

    await Deno.writeTextFile(join(extDir, "new-team.yaml"), VALID_GRANT_YAML);

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls > 0, true, "load() should have been called");
    assertEquals(store.writeCalls > 0, true, "grants should have been written");
  });
});

Deno.test("GrantsDirectoryPoller: unchanged external grants dir produces no reconcile", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const extDir = join(dir, "ext-grants");
    await ensureDir(extDir);
    await Deno.writeTextFile(join(extDir, "team.yaml"), VALID_GRANT_YAML);

    const store = createMockFileGrantStore();
    const mock = createMockLoader();

    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsDir: extDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 50,
    });

    await poller.start();
    mock.reset();
    store.writeCalls = 0;

    await delay(200);
    await poller.stop();

    assertEquals(mock.loadCalls, 0, "load() should not have been called");
    assertEquals(store.writeCalls, 0, "no grants should have been written");
  });
});

const DENY_GRANT_YAML =
  `grants:\n  - subject: "user:alice"\n    effect: deny\n    actions: [run]\n    resource: "workflow:@acme/secret-*"`;

interface StoredGrant {
  grant: Grant;
  modelId: string;
  instanceName: string;
}

function storedGrant(
  modelId: string,
  source: string,
  overrides: Partial<Grant> = {},
): StoredGrant {
  return {
    modelId,
    instanceName: `inst-${modelId}`,
    grant: {
      id: crypto.randomUUID(),
      subject: { kind: "user", name: "adam" },
      effect: "allow",
      actions: ["run"],
      resource: { kind: "workflow", pattern: "*" },
      state: "active",
      source,
      createdBy: { kind: "user", id: "system" },
      createdAt: "2026-01-01T00:00:00Z",
      ...overrides,
    },
  };
}

const aliceDeny: Partial<Grant> = {
  subject: { kind: "user", name: "alice" },
  effect: "deny",
  resource: { kind: "workflow", pattern: "@acme/secret-*" },
};

function createStatefulStore(seed: StoredGrant[]): FileGrantStore & {
  written: Map<string, Grant>;
} {
  const grants = new Map(seed.map((g) => [g.modelId, g]));
  const written = new Map<string, Grant>();
  return {
    written,
    queryFileGrants() {
      return Promise.resolve(new Map(grants));
    },
    ensureDefinition(_instanceName: string) {
      return Promise.resolve(crypto.randomUUID());
    },
    writeGrant(modelId: string, instanceName: string, grant: Grant) {
      written.set(modelId, grant);
      grants.set(modelId, { grant, modelId, instanceName });
      return Promise.resolve();
    },
  };
}

async function reconcileOnce(
  options: {
    grantsDir: string;
    externalGrantsFile?: string;
    externalGrantsDir?: string;
    store: FileGrantStore;
    validateCondition?: typeof validateGrantCondition;
    commitReconcile?: (
      reconcile: () => Promise<void>,
    ) => Promise<void | "deferred">;
  },
  change: () => Promise<void>,
  until?: () => boolean,
): Promise<void> {
  const mock = createMockLoader();
  const poller = new GrantsDirectoryPoller({
    grantsDir: options.grantsDir,
    externalGrantsFile: options.externalGrantsFile,
    externalGrantsDir: options.externalGrantsDir,
    validateCondition: options.validateCondition,
    fileGrantStore: options.store,
    policySnapshotLoader: mock.loader,
    pollIntervalMs: 20,
    commitReconcile: options.commitReconcile,
  });
  await poller.start();
  try {
    await change();
    await waitFor(until ?? (() => mock.loadCalls >= 1), "a reconcile");
  } finally {
    await poller.stop();
  }
}

Deno.test("GrantsDirectoryPoller: keeps the grants of a file with invalid YAML while other files reconcile", async () => {
  // a mis-indented deny file must not revoke its deny
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "deny.yaml"), DENY_GRANT_YAML);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:deny.yaml", aliceDeny),
      storedGrant("team-1", "file:team.yaml"),
    ]);

    await reconcileOnce({ grantsDir, store }, async () => {
      await Deno.writeTextFile(
        join(grantsDir, "deny.yaml"),
        `${DENY_GRANT_YAML}\n  - subject: "user:bob"\n   effect: deny`,
      );
      await Deno.writeTextFile(
        join(grantsDir, "team.yaml"),
        VALID_GRANT_YAML.replace("user:adam", "user:bob"),
      );
    }, () => store.written.get("team-1")?.state === "revoked");

    assertEquals(store.written.has("deny-1"), false);
    assertEquals(store.written.get("team-1")?.state, "revoked");
  });
});

Deno.test("GrantsDirectoryPoller: keeps all grants of a file with a run condition whose types cannot evaluate", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "deny.yaml"), DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:deny.yaml", aliceDeny),
    ]);

    await reconcileOnce({
      grantsDir,
      store,
      validateCondition: validateGrantCondition,
    }, async () => {
      await Deno.writeTextFile(
        join(grantsDir, "deny.yaml"),
        `${DENY_GRANT_YAML}\n  - subject: "user:bob"\n    effect: deny\n    actions: [approve]\n    resource: "workflow:*"\n    condition: "!run.initiator.sub"`,
      );
    });

    assertEquals(store.written.size, 0);
  });
});

Deno.test("GrantsDirectoryPoller: keeps all grants of a file with one schema-invalid entry", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "deny.yaml"), DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:deny.yaml", aliceDeny),
    ]);

    await reconcileOnce({ grantsDir, store }, async () => {
      await Deno.writeTextFile(
        join(grantsDir, "deny.yaml"),
        `${DENY_GRANT_YAML}\n  - subject: "user:bob"\n    effect: deny\n    actions: [runn]\n    resource: "workflow:*"`,
      );
    });

    assertEquals(store.written.size, 0);
  });
});

Deno.test({
  name: "GrantsDirectoryPoller: keeps the grants of a file it cannot read",
  // chmod has no effect on Windows, and root can read a 000 file.
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const denyPath = join(grantsDir, "deny.yaml");
      await Deno.writeTextFile(denyPath, DENY_GRANT_YAML);
      const store = createStatefulStore([
        storedGrant("deny-1", "file:deny.yaml", aliceDeny),
      ]);

      try {
        await reconcileOnce({ grantsDir, store }, async () => {
          await Deno.chmod(denyPath, 0o000);
        });
      } finally {
        await Deno.chmod(denyPath, 0o644);
      }

      assertEquals(store.written.size, 0);
    });
  },
});

Deno.test("GrantsDirectoryPoller: still revokes the grants of a deleted file", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "deny.yaml"), DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:deny.yaml", aliceDeny),
    ]);

    await reconcileOnce({ grantsDir, store }, async () => {
      await Deno.remove(join(grantsDir, "deny.yaml"));
    });

    assertEquals(store.written.get("deny-1")?.state, "revoked");
  });
});

Deno.test("GrantsDirectoryPoller: keeps the grants of a missing --grants-dir, as startup refuses it", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    const externalDir = join(dir, "external");
    await ensureDir(grantsDir);
    await ensureDir(externalDir);
    const externalFile = join(externalDir, "deny.yaml");
    await Deno.writeTextFile(externalFile, DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-dir/deny.yaml", aliceDeny),
    ]);

    await reconcileOnce(
      { grantsDir, externalGrantsDir: externalDir, store },
      async () => {
        await Deno.rename(externalDir, join(dir, "unmounted"));
      },
    );

    assertEquals(store.written.size, 0);
  });
});

Deno.test("GrantsDirectoryPoller: revokes the grants of a --grants-dir that comes back empty after going missing", async () => {
  // Missing keeps the grants; the remount without the file must still revoke
  // them, so missing and empty cannot look the same to change detection.
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    const externalDir = join(dir, "external");
    await ensureDir(grantsDir);
    await ensureDir(externalDir);
    const externalFile = join(externalDir, "deny.yaml");
    await Deno.writeTextFile(externalFile, DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-dir/deny.yaml", aliceDeny),
    ]);
    const mock = createMockLoader();
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsDir: externalDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 20,
    });
    await poller.start();
    try {
      await Deno.remove(externalDir, { recursive: true });
      await waitFor(() => mock.loadCalls >= 1, "the unmount reconcile");
      assertEquals(store.written.size, 0);

      await ensureDir(externalDir);
      await waitFor(
        () => store.written.get("deny-1")?.state === "revoked",
        "the empty remount to revoke the deny",
      );
    } finally {
      await poller.stop();
    }
  });
});

Deno.test("GrantsDirectoryPoller: keeps the grants of a deleted --grants-file, as startup refuses it", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const externalFile = join(dir, "grants-file.yaml");
    await Deno.writeTextFile(externalFile, DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-file", aliceDeny),
    ]);

    await reconcileOnce(
      { grantsDir, externalGrantsFile: externalFile, store },
      async () => {
        await Deno.remove(externalFile);
      },
    );

    assertEquals(store.written.size, 0);
  });
});

Deno.test("GrantsDirectoryPoller: keeps the grants of a --grants-file with invalid YAML", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const externalFile = join(dir, "grants-file.yaml");
    await Deno.writeTextFile(externalFile, DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-file", aliceDeny),
    ]);

    await reconcileOnce(
      { grantsDir, externalGrantsFile: externalFile, store },
      async () => {
        await Deno.writeTextFile(externalFile, "grants: [\n");
      },
    );

    assertEquals(store.written.size, 0);
  });
});

Deno.test("GrantsDirectoryPoller: revokes the grants of an emptied --grants-file, as before", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const externalFile = join(dir, "grants-file.yaml");
    await Deno.writeTextFile(externalFile, DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-file", aliceDeny),
    ]);

    await reconcileOnce(
      { grantsDir, externalGrantsFile: externalFile, store },
      async () => {
        await Deno.writeTextFile(externalFile, "");
      },
      () => store.written.get("deny-1")?.state === "revoked",
    );

    assertEquals(store.written.get("deny-1")?.state, "revoked");
  });
});

Deno.test("GrantsDirectoryPoller: revokes the grants of an emptied --grants-dir file, as before", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    const externalDir = join(dir, "external");
    await ensureDir(grantsDir);
    await ensureDir(externalDir);
    const externalFile = join(externalDir, "deny.yaml");
    await Deno.writeTextFile(externalFile, DENY_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-dir/deny.yaml", aliceDeny),
    ]);

    await reconcileOnce(
      { grantsDir, externalGrantsDir: externalDir, store },
      async () => {
        await Deno.writeTextFile(externalFile, "  \n");
      },
      () => store.written.get("deny-1")?.state === "revoked",
    );

    assertEquals(store.written.get("deny-1")?.state, "revoked");
  });
});

// Both kinds of external source a truncate-then-write can catch mid-edit
// (swamp-club#4272).
const EXTERNAL_SOURCES = [
  {
    kind: "--grants-file",
    source: "file:grants-file",
    setup: async (dir: string) => {
      const path = join(dir, "grants-file.yaml");
      await Deno.writeTextFile(path, DENY_GRANT_YAML);
      return { path, options: { externalGrantsFile: path } };
    },
  },
  {
    kind: "--grants-dir",
    source: "file:grants-dir/deny.yaml",
    setup: async (dir: string) => {
      const externalGrantsDir = join(dir, "external");
      await ensureDir(externalGrantsDir);
      const path = join(externalGrantsDir, "deny.yaml");
      await Deno.writeTextFile(path, DENY_GRANT_YAML);
      return { path, options: { externalGrantsDir } };
    },
  },
];

for (const { kind, source, setup } of EXTERNAL_SOURCES) {
  Deno.test(`GrantsDirectoryPoller: a ${kind} file rewritten after one empty read keeps its grants, and its next empty read is held again`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      let commits = 0;
      let writtenAtThirdCommit: boolean | undefined;
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 20,
        commitReconcile: async (reconcile) => {
          await reconcile();
          commits++;
          if (commits === 1) {
            // The writer finishes before the next poll can look again.
            await atomicWriteTextFile(path, DENY_GRANT_YAML);
          } else if (commits === 3) {
            writtenAtThirdCommit = store.written.has("deny-1");
          }
        },
      });
      await poller.start();
      try {
        await atomicWriteTextFile(path, "");
        await waitFor(() => commits >= 2, "the poll after the rewrite");
        assertEquals(store.written.has("deny-1"), false);

        await atomicWriteTextFile(path, "");
        await waitFor(() => commits >= 3, "the next empty read");
        assertEquals(writtenAtThirdCommit, false);
      } finally {
        await poller.stop();
      }
    });
  });

  Deno.test(`GrantsDirectoryPoller: a file deleted during the hold of a ${kind} file gets its grant back when both return to their old bytes`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const teamPath = join(grantsDir, "team.yaml");
      await Deno.writeTextFile(teamPath, VALID_GRANT_YAML);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([]);
      const teamState = () =>
        [...store.written.values()]
          .find((g) => g.source === "file:team.yaml")?.state;
      let restored = false;
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 20,
        commitReconcile: async (reconcile) => {
          await reconcile();
          if (!restored && teamState() === "revoked") {
            restored = true;
            await atomicWriteTextFile(path, DENY_GRANT_YAML);
            await atomicWriteTextFile(teamPath, VALID_GRANT_YAML);
          }
        },
      });
      // Stores the grants of both files, as a startup reconcile would.
      await poller.reconcileNow();
      await poller.start();
      try {
        await atomicWriteTextFile(path, "");
        await Deno.remove(teamPath);
        await waitFor(
          () => restored && teamState() === "active",
          "the deleted file's grant to return",
        );
      } finally {
        await poller.stop();
      }
    });
  });

  Deno.test(`GrantsDirectoryPoller: an emptied ${kind} file is revoked on the second poll, not the first, while other files still reconcile`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
        storedGrant("team-1", "file:team.yaml"),
      ]);
      // Started so that holds apply; each reconcileNow then acts as one poll.
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
      });
      await poller.start();
      try {
        await atomicWriteTextFile(path, "");
        await poller.reconcileNow();
        assertEquals(store.written.has("deny-1"), false);
        // team.yaml no longer exists, so its grant is revoked during the hold.
        assertEquals(store.written.get("team-1")?.state, "revoked");

        await poller.reconcileNow();
        assertEquals(store.written.get("deny-1")?.state, "revoked");
      } finally {
        await poller.stop();
      }
    });
  });

  Deno.test(`GrantsDirectoryPoller: a follower's deferred poll counts as the first empty read of a ${kind} file`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      let leads = false;
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
        commitReconcile: async (reconcile) => {
          if (!leads) return "deferred";
          await reconcile();
        },
      });
      await poller.start();
      try {
        await atomicWriteTextFile(path, "");
        await poller.reconcileNow();
        assertEquals(store.written.size, 0);

        leads = true;
        await poller.reconcileNow();
        assertEquals(store.written.get("deny-1")?.state, "revoked");
      } finally {
        await poller.stop();
      }
    });
  });

  Deno.test(`GrantsDirectoryPoller: after pause, a reconcile revokes an emptied ${kind} file at once, as no later poll would`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
      });
      await poller.start();
      await poller.pause();
      await atomicWriteTextFile(path, "");
      const outcome = await poller.reconcileNow();
      assertEquals(outcome.status, "reconciled");
      assertEquals(store.written.get("deny-1")?.state, "revoked");
    });
  });

  Deno.test(`GrantsDirectoryPoller: started again after pause, it holds a first empty read of a ${kind} file and reports it held`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
      });
      await poller.start();
      await poller.pause();
      await poller.start();
      try {
        await atomicWriteTextFile(path, "");
        const outcome = await poller.reconcileNow();
        assertEquals(store.written.has("deny-1"), false);
        assertEquals(outcome.held.map((h) => h.source), [
          source.replace(/^file:/, ""),
        ]);
      } finally {
        await poller.stop();
      }
    });
  });

  Deno.test(`GrantsDirectoryPoller: start after close does nothing, so a ${kind} file emptied then is not held`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
      });
      await poller.close();
      await poller.start();
      await atomicWriteTextFile(path, "");
      await poller.reconcileNow();
      assertEquals(store.written.get("deny-1")?.state, "revoked");
    });
  });

  Deno.test(`GrantsDirectoryPoller: a reconcile after stop still holds a first empty read of a ${kind} file, as a poll in flight at shutdown would`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
      });
      await poller.start();
      await poller.stop();
      await atomicWriteTextFile(path, "");
      await poller.reconcileNow();
      assertEquals(store.written.has("deny-1"), false);
    });
  });

  Deno.test(`GrantsDirectoryPoller: reconcileNow on a poller never started revokes an emptied ${kind} file at once, as no later poll would`, async () => {
    await withTempDir(async (dir) => {
      const grantsDir = join(dir, "grants");
      await ensureDir(grantsDir);
      const { path, options } = await setup(dir);
      await Deno.writeTextFile(path, "");
      const store = createStatefulStore([
        storedGrant("deny-1", source, aliceDeny),
      ]);
      // Never started: a node in manual reload mode that takes the lead.
      const poller = new GrantsDirectoryPoller({
        grantsDir,
        ...options,
        fileGrantStore: store,
        policySnapshotLoader: createMockLoader().loader,
        pollIntervalMs: 3_600_000,
      });
      await poller.reconcileNow();
      assertEquals(store.written.get("deny-1")?.state, "revoked");
    });
  });
}

Deno.test("GrantsDirectoryPoller: runs store writes and the snapshot reload inside commitReconcile", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const store = createStatefulStore([]);
    let insideUnit = false;
    let writesOutsideUnit = 0;
    let units = 0;
    const trackingStore: FileGrantStore = {
      ...store,
      writeGrant(modelId, instanceName, grant) {
        if (!insideUnit) writesOutsideUnit++;
        return store.writeGrant(modelId, instanceName, grant);
      },
    };

    await reconcileOnce(
      {
        grantsDir,
        store: trackingStore,
        commitReconcile: async (reconcile) => {
          units++;
          insideUnit = true;
          try {
            await reconcile();
          } finally {
            insideUnit = false;
          }
        },
      },
      async () => {
        // Atomic: this test stops at the first reconcile, and a truncated file
        // would make that one with no writes.
        await atomicWriteTextFile(
          join(grantsDir, "team.yaml"),
          VALID_GRANT_YAML,
        );
      },
    );

    assert(units >= 1);
    assertEquals(store.written.size, 1);
    assertEquals(writesOutsideUnit, 0);
  });
});

Deno.test("GrantsDirectoryPoller: each poll cycle is the root of its own trace", async () => {
  await withTempDir(async (grantsDir) => {
    const mock = createMockLoader();
    await withCapturedSpans(async (spans) => {
      // Started under an active span, as serve starts it under swamp.cli.
      await withSpan("swamp.cli", {}, async () => {
        const poller = new GrantsDirectoryPoller({
          grantsDir,
          fileGrantStore: createMockFileGrantStore(),
          policySnapshotLoader: mock.loader,
          pollIntervalMs: 30,
        });
        await poller.start();
        await waitFor(
          () => spans.filter((s) => s.name === "swamp.serve.poll").length >= 2,
          "two poll cycles",
        );
        await poller.stop();
      });

      assertPollCycleRoots(
        spans,
        "grants_directory",
        findSpan(spans, "swamp.cli"),
      );
    });
  });
});

function recordingFileGrantStore(
  existing: { grant: Grant; modelId: string; instanceName: string }[] = [],
) {
  const written: Grant[] = [];
  const store: FileGrantStore = {
    queryFileGrants: () =>
      Promise.resolve(new Map(existing.map((e) => [e.modelId, e]))),
    ensureDefinition: () => Promise.resolve(crypto.randomUUID()),
    writeGrant: (_modelId, _instanceName, grant) => {
      written.push(grant);
      return Promise.resolve();
    },
  };
  return { store, written };
}

function tableResolver(table: Record<string, string>) {
  const requests: UsernameResolutionRequest[] = [];
  const resolver: GrantUsernameResolver = {
    resolve(request) {
      requests.push(request);
      return Promise.resolve(
        new Map<string, UsernameLookup>(
          request.names.map((name) => [
            name,
            Object.hasOwn(table, name)
              ? { status: "resolved", sub: table[name] }
              : { status: "unresolved", message: "not found" },
          ]),
        ),
      );
    },
  };
  return { resolver, requests };
}

const USERNAME_GRANT_YAML =
  `grants:\n  - subject: "username:alice"\n    effect: deny\n    actions: [run]\n    resource: "workflow:*"`;

Deno.test("GrantsDirectoryPoller: a username subject is stored as user:<sub> (swamp-club#3123)", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const { store, written } = recordingFileGrantStore();
    const mock = createMockLoader();
    const { resolver } = tableResolver({ alice: "sub-alice" });
    const resolvedNames: Record<string, string>[] = [];
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 20,
      usernameResolver: resolver,
      onUsernamesResolved: (names) => resolvedNames.push({ ...names }),
    });
    await poller.start();
    try {
      await Deno.writeTextFile(
        join(grantsDir, "team.yaml"),
        USERNAME_GRANT_YAML,
      );
      await waitFor(() => written.length > 0, "the username grant is written");
    } finally {
      await poller.stop();
    }
    assertEquals(written[0].subject, { kind: "user", name: "sub-alice" });
    assertEquals(written[0].effect, "deny");
    assertEquals(resolvedNames.at(-1), { "sub-alice": "alice" });
  });
});

Deno.test("GrantsDirectoryPoller: an unresolved username holds its file back with stored grants unchanged", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    // team.yaml already has a stored deny; the edited file names a username
    // that does not resolve, so that deny must stay active.
    const storedDeny: Grant = {
      id: "g-1",
      subject: { kind: "user", name: "sub-old" },
      effect: "deny",
      actions: ["run"],
      resource: { kind: "workflow", pattern: "*" },
      state: "active",
      source: "file:team.yaml",
      createdBy: { kind: "user", id: "system" },
      createdAt: new Date().toISOString(),
    };
    const { store, written } = recordingFileGrantStore([
      { grant: storedDeny, modelId: "m-1", instanceName: "grant-file-1" },
    ]);
    const mock = createMockLoader();
    const { resolver, requests } = tableResolver({});
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 20,
      usernameResolver: resolver,
    });
    await poller.start();
    try {
      await Deno.writeTextFile(
        join(grantsDir, "team.yaml"),
        `grants:\n  - subject: "username:mallory"\n    effect: deny\n    actions: [run]\n    resource: "workflow:*"`,
      );
      await waitFor(() => mock.loadCalls > 0, "the reload reconciles");
    } finally {
      await poller.stop();
    }
    assertEquals(written, [], "the held-back file's deny was not revoked");
    // The held-back file still names its username, so its pin is kept.
    assertEquals(requests.at(-1), { names: ["mallory"], complete: true });
  });
});

Deno.test("GrantsDirectoryPoller: a file held back for a parse error makes the resolve incomplete", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const { store } = recordingFileGrantStore();
    const mock = createMockLoader();
    const { resolver, requests } = tableResolver({ alice: "sub-alice" });
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 20,
      usernameResolver: resolver,
    });
    await poller.start();
    try {
      await Deno.writeTextFile(join(grantsDir, "broken.yaml"), "grants: [");
      await Deno.writeTextFile(
        join(grantsDir, "team.yaml"),
        USERNAME_GRANT_YAML,
      );
      await waitFor(
        () => requests.length > 0 && mock.loadCalls > 0,
        "the reload resolves and reconciles",
      );
    } finally {
      await poller.stop();
    }
    assertEquals(requests.at(-1)?.complete, false);
  });
});

Deno.test("GrantsDirectoryPoller: without a resolver a username file is held back", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const { store, written } = recordingFileGrantStore();
    const mock = createMockLoader();
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 20,
    });
    await poller.start();
    try {
      await Deno.writeTextFile(
        join(grantsDir, "team.yaml"),
        USERNAME_GRANT_YAML,
      );
      await waitFor(() => mock.loadCalls > 0, "the reload reconciles");
    } finally {
      await poller.stop();
    }
    assertEquals(written, []);
  });
});

Deno.test("GrantsDirectoryPoller: a deferred reconcile applies nothing and is tried again at the next poll (swamp-club#4096)", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const store = createMockFileGrantStore();
    let leads = false;
    let deferred = 0;
    await reconcileOnce(
      {
        grantsDir,
        store,
        commitReconcile: async (reconcile) => {
          if (!leads) {
            deferred++;
            if (deferred >= 3) leads = true;
            return "deferred";
          }
          await reconcile();
        },
      },
      () => Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML),
      () => store.writeCalls > 0,
    );
    assertEquals(deferred >= 3, true, `deferred ${deferred} time(s)`);
    assertEquals(store.writeCalls > 0, true);
  });
});

Deno.test("GrantsDirectoryPoller: reconcileNow applies the sources as they are now, though no poll saw a change (swamp-club#4096)", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);
    const store = createMockFileGrantStore();
    const mock = createMockLoader();
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      pollIntervalMs: 3_600_000,
    });
    await poller.reconcileNow();
    assertEquals(store.writeCalls > 0, true);
    assertEquals(mock.loadCalls, 1);
  });
});

Deno.test("GrantsDirectoryPoller.setSources: the next reconcile reads the new source and revokes the grants of the one no longer named", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const oldFile = join(dir, "old.yaml");
    await Deno.writeTextFile(oldFile, DENY_GRANT_YAML);
    const newDir = join(dir, "new-grants");
    await ensureDir(newDir);
    await Deno.writeTextFile(join(newDir, "team.yaml"), VALID_GRANT_YAML);
    const store = createStatefulStore([
      storedGrant("deny-1", "file:grants-file", aliceDeny),
    ]);
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsFile: oldFile,
      fileGrantStore: store,
      policySnapshotLoader: createMockLoader().loader,
      pollIntervalMs: 3_600_000,
    });
    await poller.setSources({ externalGrantsDir: newDir });
    const outcome = await poller.reconcileNow();
    assertEquals(outcome, { status: "reconciled", held: [] });
    assertEquals(store.written.get("deny-1")?.state, "revoked");
    const created = [...store.written.values()].filter((g) =>
      g.source === "file:grants-dir/team.yaml"
    );
    assertEquals(created.length, 1);
    assertEquals(created[0].state, "active");
  });
});

Deno.test("GrantsDirectoryPoller.reconcileNow: reports a source it held back, a deferred commit and a failure", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    const file = join(dir, "grants-file.yaml");
    await Deno.writeTextFile(file, "grants: [not: valid");
    let commit: "run" | "defer" | "throw" = "run";
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsFile: file,
      fileGrantStore: createStatefulStore([]),
      policySnapshotLoader: createMockLoader().loader,
      pollIntervalMs: 3_600_000,
      commitReconcile: async (reconcile) => {
        if (commit === "defer") return "deferred";
        if (commit === "throw") throw new Error("sync gate closed");
        await reconcile();
      },
    });
    const held = await poller.reconcileNow();
    assertEquals(held.status, "reconciled");
    assertEquals(held.held.map((h) => h.source), ["grants-file"]);

    await Deno.writeTextFile(file, VALID_GRANT_YAML);
    commit = "defer";
    assertEquals(await poller.reconcileNow(), {
      status: "deferred",
      held: [],
    });
    commit = "throw";
    const failed = await poller.reconcileNow();
    assertEquals(failed.status, "failed");
    assertEquals(failed.error, "sync gate closed");
    commit = "run";
    assertEquals(await poller.reconcileNow(), {
      status: "reconciled",
      held: [],
    });
  });
});

Deno.test("GrantsDirectoryPoller.reconcileNow: at lead writes through commitReconcile without loading the policy, in the caller's trace", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);
    const store = createMockFileGrantStore();
    const mock = createMockLoader();
    let units = 0;
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: store,
      policySnapshotLoader: mock.loader,
      commitReconcile: async (reconcile) => {
        units++;
        await reconcile();
      },
    });
    await withCapturedSpans(async (spans) => {
      const outcome = await withSpan(
        "swamp.serve.lead.grant_config.reconcile",
        {},
        () => poller.reconcileNow({ lead: true }),
      );
      assertEquals(outcome.status, "reconciled");
      assertEquals(units, 1);
      assertEquals(store.writeCalls, 1);
      assertEquals(mock.loadCalls, 0, "the lead loads the policy itself");
      const caller = findSpan(spans, "swamp.serve.lead.grant_config.reconcile");
      for (
        const name of [
          "swamp.access.grants_reconcile.hash",
          "swamp.access.grants_reconcile.read_sources",
          "swamp.access.grants_reconcile.resolve_usernames",
          "swamp.access.grants_reconcile.write",
        ]
      ) {
        assert(isChildOf(findSpan(spans, name), caller), name);
      }
      assertEquals(
        spans.filter((s) =>
          s.name === "swamp.serve.poll" ||
          s.name === "swamp.access.grants_reconcile.policy_load"
        ).length,
        0,
      );
      const write = findSpan(spans, "swamp.access.grants_reconcile.write");
      assertEquals(
        write.attributes["swamp.access.grants_reconcile.created"],
        1,
      );
      assertEquals(
        findSpan(spans, "swamp.access.grants_reconcile.read_sources")
          .attributes["swamp.access.grants_reconcile.sources"],
        1,
      );
    });
  });
});

Deno.test("GrantsDirectoryPoller.reconcileNow: a reload still loads the policy inside the reconcile's unit, in its own poll cycle", async () => {
  await withTempDir(async (dir) => {
    const grantsDir = join(dir, "grants");
    await ensureDir(grantsDir);
    await Deno.writeTextFile(join(grantsDir, "team.yaml"), VALID_GRANT_YAML);
    const order: string[] = [];
    const loader = {
      load() {
        order.push("load");
        return Promise.resolve(
          undefined as unknown as ReturnType<PolicySnapshotLoader["load"]>,
        );
      },
    } as unknown as PolicySnapshotLoader;
    const poller = new GrantsDirectoryPoller({
      grantsDir,
      fileGrantStore: createMockFileGrantStore(),
      policySnapshotLoader: loader,
      commitReconcile: async (reconcile) => {
        order.push("unit");
        await reconcile();
        order.push("committed");
      },
    });
    await withCapturedSpans(async (spans) => {
      assertEquals((await poller.reconcileNow()).status, "reconciled");
      assertEquals(order, ["unit", "load", "committed"]);
      const cycle = findSpan(spans, "swamp.serve.poll");
      const write = findSpan(spans, "swamp.access.grants_reconcile.write");
      const load = findSpan(spans, "swamp.access.grants_reconcile.policy_load");
      assert(isChildOf(write, cycle));
      assert(isChildOf(load, cycle));
    });
  });
});
