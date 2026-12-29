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
import { dirname, join } from "@std/path";
import { z } from "zod";
import { ensureDir } from "@std/fs";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { configure, type LogRecord } from "@logtape/logtape";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  collectRegisteredPulledSources,
  createExtensionDiscoverer,
  isReloading,
  performServeReload,
  RELOAD_IN_PROGRESS_ERROR,
  reloadAfterExtensionChange,
  reloadPulledExtensions,
  resolveLockfilePath,
  seedPulledTypeSnapshot,
  serveReloadStatus,
} from "./extension_reload.ts";
import {
  ExtensionCatalogStore,
  type ExtensionKind,
} from "../infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../infrastructure/persistence/lockfile_repository.ts";
import {
  bundleNamespace,
  swampPath,
} from "../infrastructure/persistence/paths.ts";
import {
  canonicalizePath,
  realCanonicalPath,
} from "../infrastructure/persistence/canonicalize_path.ts";
import { ExtensionLoader } from "../domain/extensions/extension_loader.ts";
import {
  detachExtensionSources,
  modelKindAdapter,
} from "../domain/extensions/model_kind_adapter.ts";
import { installZodGlobal } from "../domain/models/bundle.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { DenoRuntime } from "../domain/runtime/deno_runtime.ts";
import { vaultTypeRegistry } from "../domain/vaults/vault_type_registry.ts";
import { datastoreTypeRegistry } from "../domain/datastore/datastore_type_registry.ts";
import { reportRegistry } from "../domain/reports/report_registry.ts";
import "../domain/vaults/vault_types.ts";
import "../domain/datastore/datastore_types.ts";
import "../domain/reports/builtin/mod.ts";
import { pulledExtensionsLock } from "../infrastructure/persistence/pulled_extensions_lock.ts";
import { RepoMarkerRepository } from "../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import "../domain/models/models.ts";

Deno.test("isReloading: returns false when no reload is in progress", () => {
  assertEquals(isReloading(), false);
});

Deno.test("resolveLockfilePath: returns path ending in upstream_extensions.json", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp.yaml"),
      "version: 1\n",
    );
    const result = await resolveLockfilePath(tmpDir);
    assertStringIncludes(result, "upstream_extensions.json");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: succeeds with no-op for missing lockfile", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
    );
    assertEquals(result.success, true);
    assertEquals(result.reloadedCount, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: returns zero count for empty lockfile", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const lockfilePath = join(tmpDir, "upstream_extensions.json");
    await Deno.writeTextFile(lockfilePath, "{}");
    const catalogDbPath = join(tmpDir, ".swamp", "_extension_catalog.db");
    await Deno.writeTextFile(catalogDbPath, "");
    const result = await performServeReload(tmpDir, lockfilePath);
    assertEquals(result.success, true);
    assertEquals(result.reloadedCount, 0);
    assertEquals(result.errors.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: resets isReloading flag after failure", async () => {
  assertEquals(isReloading(), false);
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await performServeReload(tmpDir, join(tmpDir, "missing.json"));
    assertEquals(isReloading(), false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("serveReloadStatus: maps success, busy and failure", () => {
  assertEquals(
    serveReloadStatus({ success: true, reloadedCount: 0, errors: ["soft"] }),
    "ok",
  );
  assertEquals(
    serveReloadStatus({
      success: false,
      reloadedCount: 0,
      errors: [RELOAD_IN_PROGRESS_ERROR],
    }),
    "busy",
  );
  assertEquals(
    serveReloadStatus({
      success: false,
      reloadedCount: 0,
      errors: ["Hot-reload failed: boom"],
    }),
    "failed",
  );
});

Deno.test("performServeReload: an overlapping reload maps to busy", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const lockfilePath = join(tmpDir, "missing.json");
    let entered!: () => void;
    const enteredDiscoverer = new Promise<void>((r) => entered = r);
    let release!: () => void;
    const released = new Promise<void>((r) => release = r);
    const first = performServeReload(tmpDir, lockfilePath, {
      extensionDiscoverer: async () => {
        entered();
        await released;
        return 0;
      },
    });
    await enteredDiscoverer;
    const second = await performServeReload(tmpDir, lockfilePath);
    release();
    const firstResult = await first;

    assertEquals(serveReloadStatus(second), "busy");
    assertEquals(serveReloadStatus(firstResult), "ok");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("reloadAfterExtensionChange: reloads when no reload is running", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    let discovered = 0;
    const result = await reloadAfterExtensionChange(
      tmpDir,
      join(tmpDir, "missing.json"),
      {
        extensionDiscoverer: () => {
          discovered++;
          return Promise.resolve(2);
        },
      },
    );
    assertEquals(serveReloadStatus(result), "ok");
    assertEquals(result.reloadedCount, 2);
    assertEquals(discovered, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("reloadAfterExtensionChange: waits for a running reload, then reloads again instead of answering busy", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const lockfilePath = join(tmpDir, "missing.json");
    let entered!: () => void;
    const enteredDiscoverer = new Promise<void>((r) => entered = r);
    let release!: () => void;
    const released = new Promise<void>((r) => release = r);
    const first = performServeReload(tmpDir, lockfilePath, {
      extensionDiscoverer: async () => {
        entered();
        await released;
        return 0;
      },
    });
    await enteredDiscoverer;

    let followUpRuns = 0;
    const options = {
      extensionDiscoverer: () => {
        followUpRuns++;
        return Promise.resolve(1);
      },
    };
    const a = reloadAfterExtensionChange(tmpDir, lockfilePath, options);
    const b = reloadAfterExtensionChange(tmpDir, lockfilePath, options);
    assertEquals(followUpRuns, 0);
    release();
    await first;
    const [aResult, bResult] = await Promise.all([a, b]);

    assertEquals(serveReloadStatus(aResult), "ok");
    assertEquals(serveReloadStatus(bResult), "ok");
    assertEquals(aResult.reloadedCount, 1);
    assertEquals(followUpRuns, 1);
    assertEquals(isReloading(), false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("reloadAfterExtensionChange: a caller arriving after the queued reload started gets a reload of its own", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const lockfilePath = join(tmpDir, "missing.json");
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((r) => releaseFirst = r);
    let firstEntered!: () => void;
    const firstStarted = new Promise<void>((r) => firstEntered = r);
    const first = performServeReload(tmpDir, lockfilePath, {
      extensionDiscoverer: async () => {
        firstEntered();
        await firstReleased;
        return 0;
      },
    });
    await firstStarted;

    let releaseQueued!: () => void;
    const queuedReleased = new Promise<void>((r) => releaseQueued = r);
    let queuedEntered!: () => void;
    const queuedStarted = new Promise<void>((r) => queuedEntered = r);
    const queued = reloadAfterExtensionChange(tmpDir, lockfilePath, {
      extensionDiscoverer: async () => {
        queuedEntered();
        await queuedReleased;
        return 0;
      },
    });
    releaseFirst();
    await first;
    await queuedStarted;

    let lateRuns = 0;
    const late = reloadAfterExtensionChange(tmpDir, lockfilePath, {
      extensionDiscoverer: () => {
        lateRuns++;
        return Promise.resolve(0);
      },
    });
    releaseQueued();
    await queued;
    const lateResult = await late;

    assertEquals(serveReloadStatus(lateResult), "ok");
    assertEquals(lateRuns, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("reloadAfterExtensionChange: a failed queued reload does not block the next one", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const lockfilePath = join(tmpDir, "missing.json");
    let entered!: () => void;
    const enteredDiscoverer = new Promise<void>((r) => entered = r);
    let release!: () => void;
    const released = new Promise<void>((r) => release = r);
    const first = performServeReload(tmpDir, lockfilePath, {
      extensionDiscoverer: async () => {
        entered();
        await released;
        return 0;
      },
    });
    await enteredDiscoverer;
    const failing = reloadAfterExtensionChange(tmpDir, lockfilePath, {
      workflowReloader: () => Promise.reject(new Error("boom")),
    });
    release();
    await first;
    const failed = await failing;
    assertStringIncludes(failed.errors[0], "boom");

    let runs = 0;
    const next = await reloadAfterExtensionChange(tmpDir, lockfilePath, {
      extensionDiscoverer: () => {
        runs++;
        return Promise.resolve(0);
      },
    });
    assertEquals(serveReloadStatus(next), "ok");
    assertEquals(runs, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: calls triggerOverrideUpdater with overrides from serve.yaml", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `triggers:\n  my-workflow:\n    schedule: "0 3 * * *"\n`,
    );

    let receivedOverrides: ReadonlyMap<string, unknown> | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        triggerOverrideUpdater: (overrides) => {
          receivedOverrides = overrides;
          return Promise.resolve(overrides.size);
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(result.triggerOverridesChanged, 1);
    assertEquals(receivedOverrides?.size, 1);
    const entry = receivedOverrides?.get("my-workflow") as
      | { schedule?: string }
      | undefined;
    assertEquals(entry?.schedule, "0 3 * * *");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: reads trigger overrides and webhooks from configPath, not .swamp/serve.yaml", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `triggers:\n  my-workflow:\n    schedule: "0 5 * * *"\n`,
    );
    const configPath = join(tmpDir, "cfg", "serve.yaml");
    await Deno.mkdir(join(tmpDir, "cfg"));
    await Deno.writeTextFile(
      configPath,
      [
        "triggers:",
        "  my-workflow:",
        '    schedule: "44 10 * * *"',
        "    inputs:",
        "      target: production",
        "webhooks:",
        "  - route: /hooks/deploy",
        "    workflow: deploy",
        "    secret: s3cret",
        "",
      ].join("\n"),
    );

    let receivedOverrides: ReadonlyMap<string, unknown> | undefined;
    let receivedWebhooks: readonly unknown[] | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        configPath,
        triggerOverrideUpdater: (overrides) => {
          receivedOverrides = overrides;
          return Promise.resolve(overrides.size);
        },
        webhookUpdater: (configs) => {
          receivedWebhooks = configs;
          return Promise.resolve({
            changed: configs.length,
            warnings: [],
            errors: [],
          });
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(receivedOverrides?.get("my-workflow"), {
      schedule: "44 10 * * *",
      inputs: { target: "production" },
    });
    assertEquals(receivedWebhooks?.length, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: keeps configPath overrides when .swamp/serve.yaml is absent", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const configPath = join(tmpDir, "serve.yaml");
    await Deno.writeTextFile(
      configPath,
      `triggers:\n  my-workflow:\n    schedule: "21 7 * * *"\n`,
    );

    let receivedOverrides: ReadonlyMap<string, unknown> | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        configPath,
        triggerOverrideUpdater: (overrides) => {
          receivedOverrides = overrides;
          return Promise.resolve(overrides.size);
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(receivedOverrides?.size, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: passes empty map when serve.yaml has no triggers", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `port: 8080\n`,
    );

    let receivedOverrides: ReadonlyMap<string, unknown> | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        triggerOverrideUpdater: (overrides) => {
          receivedOverrides = overrides;
          return Promise.resolve(overrides.size);
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(result.triggerOverridesChanged, 0);
    assertEquals(receivedOverrides?.size, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: calls workflowReloader and includes count in response", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });

    let reloaderCalled = false;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        workflowReloader: () => {
          reloaderCalled = true;
          return Promise.resolve(4);
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(reloaderCalled, true);
    assertEquals(result.workflowsReloaded, 4);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: workflowReloader error is soft failure", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        workflowReloader: () =>
          Promise.reject(new Error("workflow scan failed")),
      },
    );

    assertEquals(result.success, true);
    assertStringIncludes(result.errors[0], "Failed to reload workflows");
    assertStringIncludes(result.errors[0], "workflow scan failed");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: trigger override updater error is soft failure", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `triggers:\n  my-wf:\n    schedule: "0 3 * * *"\n`,
    );

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        triggerOverrideUpdater: () =>
          Promise.reject(new Error("scheduler broke")),
      },
    );

    assertEquals(result.success, true);
    assertStringIncludes(
      result.errors[0],
      "Failed to reload trigger overrides",
    );
    assertStringIncludes(result.errors[0], "scheduler broke");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: calls extensionDiscoverer and adds count to reloadedCount", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });

    let discovererCalled = false;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        extensionDiscoverer: () => {
          discovererCalled = true;
          return Promise.resolve(3);
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(discovererCalled, true);
    assertEquals(result.reloadedCount, 3);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: extensionDiscoverer error is soft failure", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        extensionDiscoverer: () =>
          Promise.reject(new Error("discovery failed")),
      },
    );

    assertEquals(result.success, true);
    assertStringIncludes(
      result.errors[0],
      "Failed to discover new extensions",
    );
    assertStringIncludes(result.errors[0], "discovery failed");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: calls webhookUpdater with configs from serve.yaml", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `webhooks:\n  - route: /hooks/gh\n    workflow: deploy\n    secret: s3cret\n`,
    );

    let receivedConfigs:
      | readonly import("./serve_config.ts").WebhookConfigEntry[]
      | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: (configs) => {
          receivedConfigs = configs;
          return Promise.resolve({
            changed: configs.length,
            warnings: [],
            errors: [],
          });
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(result.webhooksReloaded, 1);
    assertEquals(receivedConfigs?.length, 1);
    assertEquals(receivedConfigs?.[0].route, "/hooks/gh");
    assertEquals(receivedConfigs?.[0].workflow, "deploy");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: passes what started the reload to webhookUpdater", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(join(tmpDir, ".swamp", "serve.yaml"), "{}\n");

    let received: import("./webhook_reload.ts").WebhookApplyContext | undefined;
    await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: (_configs, context) => {
          received = context;
          return Promise.resolve({ changed: 0, warnings: [], errors: [] });
        },
        webhookContext: {
          trigger: "reload",
          principal: { kind: "user", id: "ada" },
        },
      },
    );

    assertEquals(received, {
      trigger: "reload",
      principal: { kind: "user", id: "ada" },
    });
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: hands the refreshed trust list over before the webhook routes are parsed", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp.yaml"),
      `swampVersion: "20260101.120000.0"\ninitializedAt: "2026-01-01T00:00:00.000Z"\ntrustedCollectives:\n  - swamp\n  - acme\n`,
    );
    const order: string[] = [];
    let received: readonly string[] | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        trustedCollectivesUpdater: (collectives) => {
          order.push("trust");
          received = collectives;
        },
        webhookUpdater: () => {
          order.push("webhooks");
          return Promise.resolve({ changed: 0, warnings: [], errors: [] });
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(order, ["trust", "webhooks"]);
    assertEquals(received, ["swamp", "acme"]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: passes empty array when serve.yaml has no webhooks", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `port: 8080\n`,
    );

    let receivedConfigs:
      | readonly import("./serve_config.ts").WebhookConfigEntry[]
      | undefined;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: (configs) => {
          receivedConfigs = configs;
          return Promise.resolve({
            changed: configs.length,
            warnings: [],
            errors: [],
          });
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(result.webhooksReloaded, 0);
    assertEquals(receivedConfigs?.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: carries webhook warnings into the response", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `webhooks:\n  - route: /hooks/gh\n    workflow: deploy\n    secret: s\n`,
    );

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: () =>
          Promise.resolve({
            changed: 0,
            warnings: ["routes are fixed"],
            errors: [],
          }),
      },
    );

    assertEquals(result.success, true);
    assertEquals(result.webhooksReloaded, 0);
    assertEquals(result.warnings, ["routes are fixed"]);
    assertEquals(result.errors, []);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: reports refused route files as errors and still succeeds", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `port: 8080\n`,
    );

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: () =>
          Promise.resolve({
            changed: 1,
            warnings: [],
            errors: ["Refused webhook route file bad.yaml: no"],
          }),
      },
    );

    assertEquals(result.success, true);
    assertEquals(result.webhooksReloaded, 1);
    assertEquals(result.errors, ["Refused webhook route file bad.yaml: no"]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: omits warnings when there are none", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `port: 8080\n`,
    );

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: () =>
          Promise.resolve({ changed: 0, warnings: [], errors: [] }),
      },
    );

    assertEquals(result.success, true);
    assertEquals("warnings" in result, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: webhookUpdater error is soft failure", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `webhooks:\n  - route: /hooks/gh\n    workflow: deploy\n    secret: s\n`,
    );

    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: () => Promise.reject(new Error("parse failed")),
      },
    );

    assertEquals(result.success, true);
    assertStringIncludes(
      result.errors[0],
      "Failed to reload webhook config",
    );
    assertStringIncludes(result.errors[0], "parse failed");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

async function reloadWithWebhooksYaml(
  webhooksYaml: string,
  configPath?: string,
): Promise<{
  result: Awaited<ReturnType<typeof performServeReload>>;
  updaterCalls: number;
  configFile: string;
}> {
  const tmpDir = await Deno.makeTempDir();
  try {
    const configFile = configPath === undefined
      ? join(tmpDir, ".swamp", "serve.yaml")
      : join(tmpDir, configPath);
    await Deno.mkdir(dirname(configFile), { recursive: true });
    await Deno.writeTextFile(configFile, `webhooks:${webhooksYaml}\n`);
    let updaterCalls = 0;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookUpdater: (configs) => {
          updaterCalls++;
          return Promise.resolve({
            changed: configs.length,
            warnings: [],
            errors: [],
          });
        },
        ...(configPath === undefined ? {} : { configPath: configFile }),
      },
    );
    return { result, updaterCalls, configFile };
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("performServeReload: refuses webhook entries boot would refuse without calling the updater", async () => {
  const cases: Array<[string, string]> = [
    [
      `\n  - route: hooks/gh\n    workflow: deploy\n    secret: s\n`,
      "route must start with '/'",
    ],
    [
      `\n  - route: /hooks/gh\n    workflow: deploy\n    secret: s\n    scheme: generic\n`,
      "generic scheme requires a header name",
    ],
    [
      `\n  - route: /hooks/gh\n    workflow: deploy\n    secret: s\n    scheme: nonsense\n`,
      "scheme must be one of",
    ],
  ];
  for (const [yaml, reason] of cases) {
    const { result, updaterCalls } = await reloadWithWebhooksYaml(yaml);
    assertEquals(updaterCalls, 0);
    assertEquals(result.webhooksReloaded, 0);
    assertEquals(result.errors.length, 1);
    assertStringIncludes(result.errors[0], "Failed to reload webhook config");
    assertStringIncludes(result.errors[0], "Invalid webhook at index 0");
    assertStringIncludes(result.errors[0], reason);
  }
});

Deno.test("performServeReload: a webhooks value that is not a list is refused rather than clearing the routes", async () => {
  for (const yaml of [" null", "\n  route: /hooks/gh\n"]) {
    const { result, updaterCalls } = await reloadWithWebhooksYaml(yaml);
    assertEquals(updaterCalls, 0);
    assertEquals(result.webhooksReloaded, 0);
    assertStringIncludes(result.errors[0], "Failed to reload webhook config");
    assertStringIncludes(result.errors[0], "expected array");
  }
});

Deno.test("performServeReload: a webhook refusal names the custom config path", async () => {
  const { result, updaterCalls, configFile } = await reloadWithWebhooksYaml(
    `\n  - route: hooks/gh\n    workflow: deploy\n    secret: s\n`,
    join("conf", "custom-serve.yaml"),
  );
  assertEquals(updaterCalls, 0);
  assertStringIncludes(result.errors[0], configFile);
});

Deno.test("performServeReload: shares config read between triggers and webhooks", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, ".swamp", "serve.yaml"),
      `triggers:\n  my-wf:\n    schedule: "0 3 * * *"\nwebhooks:\n  - route: /hooks/a\n    workflow: wf\n    secret: s\n`,
    );

    let triggersCalled = false;
    let webhooksCalled = false;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        triggerOverrideUpdater: (overrides) => {
          triggersCalled = true;
          return Promise.resolve(overrides.size);
        },
        webhookUpdater: (configs) => {
          webhooksCalled = true;
          return Promise.resolve({
            changed: configs.length,
            warnings: [],
            errors: [],
          });
        },
      },
    );

    assertEquals(result.success, true);
    assertEquals(triggersCalled, true);
    assertEquals(webhooksCalled, true);
    assertEquals(result.triggerOverridesChanged, 1);
    assertEquals(result.webhooksReloaded, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

const stubDenoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve("/nonexistent/swamp-test/deno"),
  getDenoEnv: () => Deno.env.toObject(),
};

const pulledModelCode = (typeId: string, description: string) => `
import { z } from "npm:zod@4";

export const model = {
  type: "${typeId}",
  version: "2026.09.26.1",
  globalArguments: z.object({}),
  resources: {
    "data": {
      description: "x",
      schema: z.object({}),
      lifetime: "infinite",
      garbageCollection: 1,
    },
  },
  methods: {
    noop: {
      description: "${description}",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  },
};
`;

async function withPulledRepo(
  extensionNames: readonly string[],
  fn: (args: {
    repoDir: string;
    lockfilePath: string;
    catalog: ExtensionCatalogStore;
    stage: (
      extName: string,
      fileBase: string,
      code: string,
    ) => Promise<string>;
  }) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_2355_reload_" });
  await ensureDir(join(repoDir, "extensions", "models"));
  const lockfilePath = join(
    repoDir,
    "extensions",
    "models",
    "upstream_extensions.json",
  );
  await Deno.writeTextFile(
    lockfilePath,
    JSON.stringify(
      Object.fromEntries(
        extensionNames.map((n) => [n, { version: "1.0.0", files: [] }]),
      ),
    ),
  );
  await ensureDir(swampPath(repoDir));
  const catalog = new ExtensionCatalogStore(
    swampPath(repoDir, "_extension_catalog.db"),
  );
  // Writes a source plus a matching pre-built bundle, as a sync delivers
  // both, so no load path has to spawn `deno bundle`.
  const stage = async (extName: string, fileBase: string, code: string) => {
    const modelsDir = join(
      swampPath(repoDir, "pulled-extensions"),
      extName,
      "models",
    );
    await ensureDir(modelsDir);
    const sourcePath = join(modelsDir, `${fileBase}.ts`);
    await Deno.writeTextFile(sourcePath, code);
    const bundleDir = join(
      swampPath(repoDir, "bundles"),
      bundleNamespace(modelsDir, repoDir),
    );
    await ensureDir(bundleDir);
    await Deno.writeTextFile(join(bundleDir, `${fileBase}.js`), code);
    return sourcePath;
  };
  try {
    await fn({ repoDir, lockfilePath, catalog, stage });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

const copyingBundler = async (_cmd: string, args: string[]) => {
  const out = args[args.indexOf("-o") + 1];
  await Deno.writeTextFile(out, await Deno.readTextFile(args[args.length - 1]));
  return { stdout: "", stderr: "", code: 0 };
};

Deno.test("reloadPulledExtensions: catalogues an uncatalogued pulled extension and hot-reloads its next version", async () => {
  const id = crypto.randomUUID();
  const extName = `@test/synced-${id}`;
  const typeId = `@test/synced-model-${id}`;
  await withPulledRepo([extName], async ({ repoDir, lockfilePath, stage }) => {
    const sourcePath = await stage(
      extName,
      "noop",
      pulledModelCode(typeId, "noop v1"),
    );
    const typeCatalog = new ExtensionCatalogStore(
      swampPath(repoDir, "_extension_catalog.db"),
    );
    const repository = new ExtensionRepository({
      catalog: typeCatalog,
      lockfileRepository: await LockfileRepository.create(lockfilePath),
      repoRoot: repoDir,
    });
    const typeLoader = new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      repoDir,
      undefined,
      repository,
    );
    modelRegistry.setTypeLoader((type, lazy) =>
      typeLoader.loadSingleType(type, lazy)
    );
    try {
      const first = await reloadPulledExtensions(
        repoDir,
        lockfilePath,
        undefined,
        stubDenoRuntime,
      );
      assertEquals(
        first,
        1,
        "the synced type is registered on the first reload",
      );
      assertEquals(
        modelRegistry.get(typeId)?.methods.noop.description,
        "noop v1",
      );

      await stage(extName, "noop", pulledModelCode(typeId, "noop v2"));
      const { calls } = await withMockedCommand(
        copyingBundler,
        () =>
          reloadPulledExtensions(
            repoDir,
            lockfilePath,
            undefined,
            stubDenoRuntime,
          ),
      );

      assertEquals(
        calls.filter((c) => c.args.includes(canonicalizePath(sourcePath)))
          .length,
        1,
        "the changed source is rebundled by the catalog pass",
      );
      assertEquals(
        modelRegistry.get(typeId)?.methods.noop.description,
        "noop v2",
        "the registered definition must be the new version",
      );
      assertEquals(
        modelRegistry.typesProvidedByExtension(extName).map((t) =>
          t.normalized
        ),
        [typeId],
        "the reloaded type names the extension that provides it (swamp-club#3819)",
      );
    } finally {
      modelRegistry.clearLoadersForTesting();
      modelRegistry.invalidateType(typeId);
      typeCatalog.close();
    }
  });
});

Deno.test("collectRegisteredPulledSources: returns only registered rows of the adapter's kind under the lockfile prefixes", async () => {
  const id = crypto.randomUUID();
  const extName = `@test/rows-${id}`;
  const otherExt = `@test/not-in-lockfile-${id}`;
  await withPulledRepo([extName], ({ repoDir, catalog }) => {
    const pulledRoot = swampPath(repoDir, "pulled-extensions");
    const row = (
      ext: string,
      file: string,
      kind: ExtensionKind,
      type: string,
    ) => {
      const sourcePath = canonicalizePath(join(pulledRoot, ext, file));
      catalog.upsert({
        type_normalized: type,
        kind,
        bundle_path: "",
        source_path: sourcePath,
        version: "",
        description: "",
        extends_type: kind === "extension" ? type : "",
        source_mtime: "",
        source_fingerprint: "",
      });
      return sourcePath;
    };
    const registered = row(extName, "models/a.ts", "model", `${extName}/a`);
    row(extName, "models/b.ts", "model", `${extName}/unregistered`);
    row(extName, "vaults/c.ts", "vault", `${extName}/c`);
    row(extName, "models/d.ts", "extension", `${extName}/a`);
    row(otherExt, "models/e.ts", "model", `${otherExt}/e`);

    const registeredTypes = new Set([
      `${extName}/a`,
      `${extName}/c`,
      `${otherExt}/e`,
    ]);
    const adapter = {
      ...modelKindAdapter,
      hasType: (type: string) => registeredTypes.has(type),
    };

    assertEquals(
      [...collectRegisteredPulledSources(
        catalog,
        pulledRoot,
        [extName],
        adapter,
      )],
      [registered],
    );
    return Promise.resolve();
  });
});

Deno.test("createExtensionDiscoverer: skips catalogued registered sources before import and still discovers new ones", async () => {
  const id = crypto.randomUUID();
  const knownExt = `@test/known-${id}`;
  const newExt = `@test/new-${id}`;
  const knownType = `@test/known-model-${id}`;
  const newType = `@test/new-model-${id}`;
  const importedFlag = `__swamp2355_imported_${id.replaceAll("-", "_")}`;
  await withPulledRepo(
    [knownExt, newExt],
    async ({ repoDir, lockfilePath, catalog, stage }) => {
      const knownPath = await stage(
        knownExt,
        "known",
        `globalThis.${importedFlag} = true;\n` +
          pulledModelCode(knownType, "known"),
      );
      await stage(newExt, "fresh", pulledModelCode(newType, "fresh"));
      catalog.upsert({
        type_normalized: knownType,
        kind: "model",
        bundle_path: "",
        source_path: canonicalizePath(knownPath),
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });
      modelRegistry.registerLazy({
        type: ModelType.create(knownType),
        bundlePath: "",
        sourcePath: knownPath,
        version: "",
      });
      try {
        const discover = createExtensionDiscoverer({
          lockfilePath,
          repoDir,
          denoRuntime: stubDenoRuntime,
        });

        const discovered = await discover();

        assertEquals(
          (globalThis as Record<string, unknown>)[importedFlag],
          undefined,
          "a catalogued source with a registered type must not be imported",
        );
        assertEquals(discovered, 1, "the uncatalogued source is discovered");
        assertEquals(modelRegistry.has(newType), true);
      } finally {
        modelRegistry.invalidateType(knownType);
        modelRegistry.invalidateType(newType);
        delete (globalThis as Record<string, unknown>)[importedFlag];
      }
    },
  );
});

Deno.test("reloadPulledExtensions: catalogues an uncatalogued extension whose name differs from a catalogued sibling only by _", async () => {
  const id = crypto.randomUUID().replaceAll("-", "");
  const hyphenExt = `@test/sib-${id}`;
  const underscoreExt = `@test/sib_${id}`;
  const hyphenType = `@test/sib-model-${id}`;
  const underscoreType = `@test/sib_model-${id}`;
  await withPulledRepo(
    [hyphenExt, underscoreExt],
    async ({ repoDir, lockfilePath, catalog, stage }) => {
      const hyphenPath = await stage(
        hyphenExt,
        "noop",
        pulledModelCode(hyphenType, "hyphen"),
      );
      await stage(
        underscoreExt,
        "noop",
        pulledModelCode(underscoreType, "underscore"),
      );
      // Only the hyphenated sibling is catalogued. An unescaped LIKE on
      // the underscore extension's prefix would match its rows.
      catalog.upsert({
        type_normalized: hyphenType,
        kind: "model",
        bundle_path: "",
        source_path: canonicalizePath(hyphenPath),
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });
      try {
        await reloadPulledExtensions(
          repoDir,
          lockfilePath,
          undefined,
          stubDenoRuntime,
        );

        const underscoreRows = catalog.findBySourcePathPrefix(
          canonicalizePath(
            join(swampPath(repoDir, "pulled-extensions"), underscoreExt) + "/",
          ),
        );
        assertEquals(
          underscoreRows.map((r) => r.type_normalized),
          [underscoreType],
          "the underscore extension must be catalogued",
        );
      } finally {
        modelRegistry.invalidateType(hyphenType);
        modelRegistry.invalidateType(underscoreType);
      }
    },
  );
});

Deno.test("reloadPulledExtensions: does not re-bundle a catalogued row whose source was deleted (swamp-club#2490)", async () => {
  const id = crypto.randomUUID();
  const extName = `@test/deleted-source-${id}`;
  await withPulledRepo(
    [extName],
    async ({ repoDir, lockfilePath, catalog, stage }) => {
      const modelsDir = join(
        swampPath(repoDir, "pulled-extensions"),
        extName,
        "models",
      );
      const bundleDir = join(
        swampPath(repoDir, "bundles"),
        bundleNamespace(modelsDir, repoDir),
      );
      const row = (sourcePath: string, bundlePath: string) => ({
        type_normalized: "",
        kind: "model" as const,
        bundle_path: bundlePath,
        source_path: canonicalizePath(sourcePath),
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "fingerprint-that-does-not-match",
      });
      const changedPath = await stage(
        extName,
        "changed",
        pulledModelCode(`${extName}/changed`, "changed"),
      );
      catalog.upsert(row(changedPath, join(bundleDir, "changed.js")));
      const deletedPath = join(modelsDir, "deleted.ts");
      const deletedBundle = join(bundleDir, "deleted.js");
      catalog.upsert(row(deletedPath, deletedBundle));

      // The catalog stores canonical paths, which the bundler receives.
      const bundles = (args: string[], sourcePath: string) =>
        args.some((a) => canonicalizePath(a) === canonicalizePath(sourcePath));

      const captured: LogRecord[] = [];
      await configure({
        sinks: { capture: (record: LogRecord) => captured.push(record) },
        loggers: [
          {
            category: ["serve", "reload"],
            lowestLevel: "warning",
            sinks: ["capture"],
          },
          { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
        ],
        reset: true,
      });
      try {
        const { calls } = await withMockedCommand(
          copyingBundler,
          () =>
            reloadPulledExtensions(
              repoDir,
              lockfilePath,
              undefined,
              stubDenoRuntime,
            ),
        );

        assertEquals(
          calls.filter((c) => bundles(c.args, changedPath)).length,
          1,
          "control: the changed source is re-bundled",
        );
        assertEquals(
          calls.filter((c) => bundles(c.args, deletedPath)).length,
          0,
          "the deleted source is not re-bundled",
        );
        const rebundleWarnings = captured.filter((r) =>
          r.message.map((p) => String(p)).join("").includes(
            "failed to re-bundle",
          )
        );
        assertEquals(rebundleWarnings, []);
        assertEquals(
          await Deno.stat(deletedBundle).then(() => true, () => false),
          false,
          "no bundle is written for the deleted source",
        );
      } finally {
        await initializeLogging({ _reset: true });
      }
    },
  );
});

async function withReloadedPulledModel(
  fn: (args: {
    repoDir: string;
    lockfilePath: string;
    catalog: ExtensionCatalogStore;
    extName: string;
    typeId: string;
    sourcePath: string;
    pulledDir: string;
  }) => Promise<void>,
): Promise<void> {
  const id = crypto.randomUUID();
  const extName = `@test/removed-${id}`;
  const typeId = `@test/removed-model-${id}`;
  await withPulledRepo([extName], async (repo) => {
    const sourcePath = await repo.stage(
      extName,
      "noop",
      pulledModelCode(typeId, "noop"),
    );
    const typeCatalog = new ExtensionCatalogStore(
      swampPath(repo.repoDir, "_extension_catalog.db"),
    );
    const typeLoader = new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      repo.repoDir,
      undefined,
      new ExtensionRepository({
        catalog: typeCatalog,
        lockfileRepository: await LockfileRepository.create(
          repo.lockfilePath,
        ),
        repoRoot: repo.repoDir,
      }),
    );
    modelRegistry.setTypeLoader((type, lazy) =>
      typeLoader.loadSingleType(type, lazy)
    );
    try {
      assertEquals(
        await reloadPulledExtensions(
          repo.repoDir,
          repo.lockfilePath,
          undefined,
          stubDenoRuntime,
        ),
        1,
      );
      assertEquals(modelRegistry.has(typeId), true, "registered by the pull");
      await fn({
        ...repo,
        extName,
        typeId,
        sourcePath,
        pulledDir: canonicalizePath(
          join(swampPath(repo.repoDir, "pulled-extensions"), extName) + "/",
        ),
      });
    } finally {
      modelRegistry.clearLoadersForTesting();
      modelRegistry.invalidateType(typeId);
      typeCatalog.close();
    }
  });
}

const removeLockfileEntries = (lockfilePath: string) =>
  Deno.writeTextFile(lockfilePath, JSON.stringify({}));

const reload = (repoDir: string, lockfilePath: string) =>
  reloadPulledExtensions(repoDir, lockfilePath, undefined, stubDenoRuntime);

Deno.test("reloadPulledExtensions: a peer unregisters an extension removed from the lockfile and retires its rows (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async (
      { repoDir, lockfilePath, catalog, typeId, sourcePath, pulledDir },
    ) => {
      assertEquals(catalog.findBySourcePathPrefix(pulledDir).length > 0, true);

      await removeLockfileEntries(lockfilePath);
      await reload(repoDir, lockfilePath);

      assertEquals(modelRegistry.has(typeId), false, "type unregistered");
      assertEquals(
        catalog.findBySourcePathPrefix(pulledDir),
        [],
        "the peer's rows are retired",
      );
      assertEquals(
        await Deno.stat(sourcePath).then(() => true, () => false),
        true,
        "the peer's source files stay (swamp-club#2612)",
      );
    },
  );
});

Deno.test("reloadPulledExtensions: the instance that ran rm unregisters the type from its snapshot (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async (
      { repoDir, lockfilePath, catalog, typeId, sourcePath, pulledDir },
    ) => {
      catalog.removeBySourcePrefix(pulledDir);
      await Deno.remove(sourcePath);
      await removeLockfileEntries(lockfilePath);

      await reload(repoDir, lockfilePath);

      assertEquals(modelRegistry.has(typeId), false);
    },
  );
});

Deno.test("reloadPulledExtensions: keeps a removed extension's type that a local source still provides (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async ({ repoDir, lockfilePath, catalog, typeId }) => {
      catalog.upsert({
        type_normalized: typeId,
        kind: "model",
        bundle_path: "",
        source_path: canonicalizePath(
          join(repoDir, "extensions", "models", "local.ts"),
        ),
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });

      await removeLockfileEntries(lockfilePath);
      await reload(repoDir, lockfilePath);

      assertEquals(modelRegistry.has(typeId), true);
    },
  );
});

Deno.test("reloadPulledExtensions: keeps an extension re-installed before the sweep takes the lock (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async ({ repoDir, lockfilePath, catalog, extName, typeId, pulledDir }) => {
      const installed = await Deno.readTextFile(lockfilePath);
      await removeLockfileEntries(lockfilePath);
      const withLock = pulledExtensionsLock.withLock.bind(pulledExtensionsLock);
      pulledExtensionsLock.withLock = async <T>(
        dir: string,
        fn: () => Promise<T>,
      ): Promise<T> => {
        await Deno.writeTextFile(lockfilePath, installed);
        return await withLock(dir, fn);
      };
      try {
        await reload(repoDir, lockfilePath);
      } finally {
        pulledExtensionsLock.withLock = withLock;
      }

      assertEquals(modelRegistry.has(typeId), true, `${extName} stays`);
      assertEquals(catalog.findBySourcePathPrefix(pulledDir).length > 0, true);
    },
  );
});

Deno.test("reloadPulledExtensions: retries a removed extension whose sweep failed on the next reload (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async (
      { repoDir, lockfilePath, catalog, typeId, sourcePath, pulledDir },
    ) => {
      catalog.removeBySourcePrefix(pulledDir);
      await Deno.remove(sourcePath);
      await removeLockfileEntries(lockfilePath);
      const withLock = pulledExtensionsLock.withLock.bind(pulledExtensionsLock);
      pulledExtensionsLock.withLock = () =>
        Promise.reject(new Error("lock timeout"));
      try {
        await reload(repoDir, lockfilePath);
      } finally {
        pulledExtensionsLock.withLock = withLock;
      }
      assertEquals(modelRegistry.has(typeId), true, "failed sweep keeps it");

      await reload(repoDir, lockfilePath);

      assertEquals(modelRegistry.has(typeId), false, "retried and removed");
    },
  );
});

Deno.test("reloadPulledExtensions: keeps an extension only the transitional in-repo lockfile records (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async ({ repoDir, lockfilePath, catalog, extName, typeId, pulledDir }) => {
      await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
        swampVersion: "0.1.0",
        initializedAt: "2026-01-01T00:00:00.000Z",
        tools: [],
        datastore: { type: "@swamp/s3-datastore", managedConfig: true },
      });
      await ensureDir(swampPath(repoDir, "config"));
      await Deno.writeTextFile(
        swampPath(repoDir, "config", "upstream_extensions.json"),
        await Deno.readTextFile(lockfilePath),
      );
      await removeLockfileEntries(lockfilePath);

      await withMockedEnv(
        { SWAMP_DATASTORE: undefined },
        () => reload(repoDir, lockfilePath),
      );

      assertEquals(modelRegistry.has(typeId), true, `${extName} stays`);
      assertEquals(catalog.findBySourcePathPrefix(pulledDir).length > 0, true);
    },
  );
});

Deno.test("seedPulledTypeSnapshot: a vault type registered at boot is unregistered once its extension is removed (swamp-club#2742)", async () => {
  const id = crypto.randomUUID();
  const extName = `@test/removed-vault-${id}`;
  const vaultType = `@test/removed-vault-type-${id}`;
  await withPulledRepo(
    [extName],
    async ({ repoDir, lockfilePath, catalog }) => {
      const pulledDir = join(swampPath(repoDir, "pulled-extensions"), extName);
      const sourcePath = canonicalizePath(join(pulledDir, "vaults", "v.ts"));
      catalog.upsert({
        type_normalized: vaultType,
        kind: "vault",
        bundle_path: "",
        source_path: sourcePath,
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });
      vaultTypeRegistry.registerLazy({
        type: vaultType,
        bundlePath: "",
        sourcePath,
        version: "",
      });
      try {
        await seedPulledTypeSnapshot(repoDir, lockfilePath);
        catalog.removeBySourcePrefix(canonicalizePath(pulledDir + "/"));
        await removeLockfileEntries(lockfilePath);

        await reload(repoDir, lockfilePath);

        assertEquals(vaultTypeRegistry.has(vaultType), false);
      } finally {
        vaultTypeRegistry.invalidateType(vaultType);
      }
    },
  );
});

Deno.test("reloadPulledExtensions: a missing lockfile skips the sweep instead of removing every extension (swamp-club#2742)", async () => {
  await withReloadedPulledModel(
    async ({ repoDir, lockfilePath, catalog, typeId, pulledDir }) => {
      const installed = await Deno.readTextFile(lockfilePath);
      await Deno.remove(lockfilePath);

      await reload(repoDir, lockfilePath);

      assertEquals(modelRegistry.has(typeId), true, "kept while missing");
      assertEquals(catalog.findBySourcePathPrefix(pulledDir).length > 0, true);

      await Deno.writeTextFile(lockfilePath, installed);
      await reload(repoDir, lockfilePath);
      assertEquals(modelRegistry.has(typeId), true);
    },
  );
});

Deno.test("reloadPulledExtensions: retries types whose rows were retired before the sweep failed (swamp-club#2742)", async () => {
  const id = crypto.randomUUID();
  const extName = `@test/orphan-${id}`;
  const typeId = `@test/orphan-model-${id}`;
  // A peer whose rows name an extension the lockfile no longer lists and
  // the snapshot never recorded: only the retired rows know its types.
  await withPulledRepo([], async ({ repoDir, lockfilePath, catalog }) => {
    const pulledDir = join(swampPath(repoDir, "pulled-extensions"), extName);
    const sourcePath = canonicalizePath(join(pulledDir, "models", "m.ts"));
    catalog.upsert({
      type_normalized: typeId,
      kind: "model",
      bundle_path: "",
      source_path: sourcePath,
      version: "",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "",
    });
    catalog.updateExtensionIdentity(sourcePath, extName, "1.0.0");
    modelRegistry.registerLazy({
      type: ModelType.create(typeId),
      bundlePath: "",
      sourcePath,
      version: "",
    });
    try {
      const findAllByType = ExtensionCatalogStore.prototype.findAllByType;
      ExtensionCatalogStore.prototype.findAllByType = () => {
        throw new Error("catalog read failed");
      };
      try {
        await reload(repoDir, lockfilePath);
      } finally {
        ExtensionCatalogStore.prototype.findAllByType = findAllByType;
      }
      assertEquals(
        catalog.findBySourcePathPrefix(canonicalizePath(pulledDir + "/")),
        [],
        "rows retired",
      );
      assertEquals(modelRegistry.has(typeId), true, "failed before unregister");

      await reload(repoDir, lockfilePath);

      assertEquals(modelRegistry.has(typeId), false, "retried from the rows");
    } finally {
      modelRegistry.invalidateType(typeId);
    }
  });
});

Deno.test("seedPulledTypeSnapshot: records extensions only the transitional in-repo lockfile lists (swamp-club#2742)", async () => {
  const id = crypto.randomUUID();
  const extName = `@test/auto-${id}`;
  const typeId = `@test/auto-model-${id}`;
  await withPulledRepo([], async ({ repoDir, lockfilePath, catalog }) => {
    await new RepoMarkerRepository().write(RepoPath.create(repoDir), {
      swampVersion: "0.1.0",
      initializedAt: "2026-01-01T00:00:00.000Z",
      tools: [],
      datastore: { type: "@swamp/s3-datastore", managedConfig: true },
    });
    const localLockfile = swampPath(
      repoDir,
      "config",
      "upstream_extensions.json",
    );
    await ensureDir(swampPath(repoDir, "config"));
    await Deno.writeTextFile(
      localLockfile,
      JSON.stringify({ [extName]: { version: "1.0.0", files: [] } }),
    );
    const pulledDir = join(swampPath(repoDir, "pulled-extensions"), extName);
    const sourcePath = canonicalizePath(join(pulledDir, "models", "m.ts"));
    catalog.upsert({
      type_normalized: typeId,
      kind: "model",
      bundle_path: "",
      source_path: sourcePath,
      version: "",
      description: "",
      extends_type: "",
      source_mtime: "",
      source_fingerprint: "",
    });
    modelRegistry.registerLazy({
      type: ModelType.create(typeId),
      bundlePath: "",
      sourcePath,
      version: "",
    });
    try {
      await withMockedEnv({ SWAMP_DATASTORE: undefined }, async () => {
        await seedPulledTypeSnapshot(repoDir, lockfilePath);
        catalog.removeBySourcePrefix(canonicalizePath(pulledDir + "/"));
        await Deno.writeTextFile(localLockfile, JSON.stringify({}));

        await reload(repoDir, lockfilePath);
      });

      assertEquals(modelRegistry.has(typeId), false);
    } finally {
      modelRegistry.invalidateType(typeId);
    }
  });
});

Deno.test("reloadPulledExtensions: never sweeps local or source-mounted extensions missing from the lockfile (swamp-club#2742)", async () => {
  const id = crypto.randomUUID();
  const mountDir = await Deno.makeTempDir({ prefix: "swamp_2742_mount_" });
  await withPulledRepo([], async ({ repoDir, lockfilePath, catalog }) => {
    const extensions = [
      {
        name: `@acme/tools-${id}`,
        source: join(repoDir, "extensions", "models", "tool.ts"),
      },
      {
        name: `@acme/sub-${id}`,
        source: join(repoDir, "extensions", "models", "sub", "tool.ts"),
      },
      {
        name: `@acme/mounted-${id}`,
        source: join(mountDir, "models", "tool.ts"),
      },
    ].map(({ name, source }) => ({
      name,
      sourcePath: canonicalizePath(source),
      typeId: `${name}/model`,
    }));
    for (const { name, sourcePath, typeId } of extensions) {
      catalog.upsert({
        type_normalized: typeId,
        kind: "model",
        bundle_path: "",
        source_path: sourcePath,
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });
      catalog.updateExtensionIdentity(sourcePath, name, "1.0.0");
      modelRegistry.registerLazy({
        type: ModelType.create(typeId),
        bundlePath: "",
        sourcePath,
        version: "",
      });
    }
    try {
      await reload(repoDir, lockfilePath);

      for (const { name, sourcePath, typeId } of extensions) {
        assertEquals(modelRegistry.has(typeId), true, `${name} registered`);
        assertEquals(
          catalog.findBySourcePath(sourcePath) !== undefined,
          true,
          `${name} rows kept`,
        );
      }
    } finally {
      for (const { typeId } of extensions) modelRegistry.invalidateType(typeId);
      if (Deno.build.os === "windows") {
        await Deno.remove(mountDir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(mountDir, { recursive: true });
      }
    }
  });
});

Deno.test("seedPulledTypeSnapshot: a later call adds rows catalogued after the first and keeps what the first recorded (swamp-club#2742)", async () => {
  const id = crypto.randomUUID();
  const late = { ext: `@test/late-${id}`, type: `@test/late-model-${id}` };
  const early = { ext: `@test/early-${id}`, type: `@test/early-model-${id}` };
  await withPulledRepo(
    [late.ext, early.ext],
    async ({ repoDir, lockfilePath, catalog }) => {
      const pulledRoot = swampPath(repoDir, "pulled-extensions");
      const addRow = ({ ext, type }: { ext: string; type: string }) => {
        const sourcePath = canonicalizePath(
          join(pulledRoot, ext, "models", "m.ts"),
        );
        catalog.upsert({
          type_normalized: type,
          kind: "model",
          bundle_path: "",
          source_path: sourcePath,
          version: "",
          description: "",
          extends_type: "",
          source_mtime: "",
          source_fingerprint: "",
        });
        modelRegistry.registerLazy({
          type: ModelType.create(type),
          bundlePath: "",
          sourcePath,
          version: "",
        });
      };
      const dropRows = (ext: string) =>
        catalog.removeBySourcePrefix(
          canonicalizePath(join(pulledRoot, ext) + "/"),
        );
      try {
        addRow(early);
        await seedPulledTypeSnapshot(repoDir, lockfilePath);
        addRow(late);
        dropRows(early.ext);
        await seedPulledTypeSnapshot(repoDir, lockfilePath);

        dropRows(late.ext);
        await removeLockfileEntries(lockfilePath);
        await reload(repoDir, lockfilePath);

        assertEquals(modelRegistry.has(late.type), false, "recorded late");
        assertEquals(modelRegistry.has(early.type), false, "kept from boot");
      } finally {
        modelRegistry.invalidateType(late.type);
        modelRegistry.invalidateType(early.type);
      }
    },
  );
});

const addOnCode = (type: string, method: string, description: string) => `
export const extension = {
  type: "${type}",
  methods: [{
    ${method}: {
      description: "${description}",
      arguments: globalThis.__swamp_zod.z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  }],
};
`;

async function withAttachedAddOns(
  baseType: string,
  addOns: ReadonlyArray<{ ext: string; method: string; description: string }>,
  fn: (args: {
    repoDir: string;
    lockfilePath: string;
    catalog: ExtensionCatalogStore;
    stage: (
      extName: string,
      fileBase: string,
      code: string,
    ) => Promise<string>;
    sourceOf: (ext: string) => string;
    pulledDir: (ext: string) => string;
  }) => Promise<void>,
  options: { attachFirst?: boolean } = {},
): Promise<void> {
  installZodGlobal();
  await withPulledRepo(addOns.map((a) => a.ext), async (repo) => {
    const sources = new Map<string, string>();
    const pulledDir = (ext: string) =>
      canonicalizePath(
        join(swampPath(repo.repoDir, "pulled-extensions"), ext) + "/",
      );
    for (const { ext, method, description } of addOns) {
      const sourcePath = canonicalizePath(
        await repo.stage(
          ext,
          "addon",
          addOnCode(baseType, method, description),
        ),
      );
      sources.set(ext, sourcePath);
      const modelsDir = join(
        swampPath(repo.repoDir, "pulled-extensions"),
        ext,
        "models",
      );
      repo.catalog.upsert({
        type_normalized: baseType,
        kind: "extension",
        bundle_path: join(
          swampPath(repo.repoDir, "bundles"),
          bundleNamespace(modelsDir, repo.repoDir),
          "addon.js",
        ),
        source_path: sourcePath,
        version: "",
        description: "",
        extends_type: baseType,
        source_mtime: "",
        source_fingerprint: "",
      });
    }
    const loader = new ExtensionLoader(
      stubDenoRuntime,
      modelKindAdapter,
      repo.repoDir,
      undefined,
      new ExtensionRepository({
        catalog: repo.catalog,
        lockfileRepository: await LockfileRepository.create(
          repo.lockfilePath,
        ),
        repoRoot: repo.repoDir,
      }),
    );
    try {
      if (options.attachFirst ?? true) {
        await loader.attachPendingExtensionsForType(baseType);
      }
      await reload(repo.repoDir, repo.lockfilePath);
      await fn({
        ...repo,
        sourceOf: (ext) => sources.get(ext)!,
        pulledDir,
      });
    } finally {
      detachExtensionSources(
        baseType,
        (p) => addOns.some(({ ext }) => p.startsWith(pulledDir(ext))),
      );
    }
  });
}

const methodOn = (type: string, method: string) =>
  Object.hasOwn(modelRegistry.get(type)?.methods ?? {}, method)
    ? modelRegistry.get(type)!.methods[method].description
    : undefined;

Deno.test("reloadPulledExtensions: a peer detaches a removed add-on's method from a built-in type (swamp-club#2745)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const ext = `@test/addon-${id}`;
  const method = `added_${id.replaceAll("-", "_")}`;
  await withAttachedAddOns(
    "command/shell",
    [{ ext, method, description: "added" }],
    async ({ repoDir, lockfilePath, catalog, pulledDir }) => {
      assertEquals(methodOn("command/shell", method), "added");
      const baseMethods = Object.keys(
        modelRegistry.get("command/shell")!.methods,
      )
        .filter((m) => m !== method);

      await removeLockfileEntries(lockfilePath);
      await reload(repoDir, lockfilePath);

      assertEquals(methodOn("command/shell", method), undefined);
      assertEquals(
        Object.keys(modelRegistry.get("command/shell")!.methods),
        baseMethods,
        "the built-in type and its own methods stay",
      );
      assertEquals(catalog.findBySourcePathPrefix(pulledDir(ext)), []);
    },
  );
});

Deno.test("reloadPulledExtensions: the instance that ran rm detaches a removed add-on's method from a built-in type (swamp-club#2745)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const ext = `@test/addon-${id}`;
  const method = `added_${id.replaceAll("-", "_")}`;
  await withAttachedAddOns(
    "command/shell",
    [{ ext, method, description: "added" }],
    async ({ repoDir, lockfilePath, catalog, sourceOf, pulledDir }) => {
      catalog.removeBySourcePrefix(pulledDir(ext));
      await Deno.remove(sourceOf(ext));
      await removeLockfileEntries(lockfilePath);

      await reload(repoDir, lockfilePath);

      assertEquals(methodOn("command/shell", method), undefined);
      assertEquals(modelRegistry.has("command/shell"), true);
    },
  );
});

Deno.test("reloadPulledExtensions: a surviving add-on keeps its method and reclaims one the removed add-on had won (swamp-club#2745)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  // Between pulled sources the smaller path wins, so `a-` beats `z-`.
  const removed = `@test/a-addon-${id}`;
  const kept = `@test/z-addon-${id}`;
  const shared = `shared_${id.replaceAll("-", "_")}`;
  await withAttachedAddOns(
    "command/shell",
    [
      { ext: removed, method: shared, description: "from removed" },
      { ext: kept, method: shared, description: "from kept" },
    ],
    async ({ repoDir, lockfilePath }) => {
      assertEquals(methodOn("command/shell", shared), "from removed");

      await Deno.writeTextFile(
        lockfilePath,
        JSON.stringify({ [kept]: { version: "1.0.0", files: [] } }),
      );
      await reload(repoDir, lockfilePath);

      assertEquals(methodOn("command/shell", shared), "from kept");
    },
  );
});

Deno.test("reloadPulledExtensions: attaches an add-on pulled into a running serve to a built-in type (swamp-club#2846)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const ext = `@test/addon-${id}`;
  const method = `pulled_${id.replaceAll("-", "_")}`;
  await withAttachedAddOns(
    "command/shell",
    [{ ext, method, description: "pulled" }],
    async ({ repoDir, lockfilePath }) => {
      assertEquals(methodOn("command/shell", method), "pulled");

      await reload(repoDir, lockfilePath);
      assertEquals(methodOn("command/shell", method), "pulled");
      assertEquals(
        Object.hasOwn(modelRegistry.get("command/shell")!.methods, "execute"),
        true,
      );
    },
    { attachFirst: false },
  );
});

Deno.test("reloadPulledExtensions: attaches a pulled add-on when serve reaches the repo through a symlink (swamp-club#2846)", async () => {
  // Directory symlinks need elevated rights on Windows.
  if (Deno.build.os === "windows") return;
  installZodGlobal();
  const id = crypto.randomUUID().slice(0, 8);
  const ext = `@test/addon-${id}`;
  const method = `pulled_${id.replaceAll("-", "_")}`;
  await withPulledRepo([ext], async ({ repoDir, stage, catalog }) => {
    const sourcePath = await stage(
      ext,
      "addon",
      addOnCode("command/shell", method, "pulled"),
    );
    const modelsDir = join(
      swampPath(repoDir, "pulled-extensions"),
      ext,
      "models",
    );
    // The loader stores the symlink-resolved source path.
    catalog.upsert({
      type_normalized: "command/shell",
      kind: "extension",
      bundle_path: join(
        swampPath(repoDir, "bundles"),
        bundleNamespace(modelsDir, repoDir),
        "addon.js",
      ),
      source_path: realCanonicalPath(sourcePath),
      version: "",
      description: "",
      extends_type: "command/shell",
      source_mtime: "",
      source_fingerprint: "",
    });
    const link = `${repoDir}-link`;
    await Deno.symlink(repoDir, link, { type: "dir" });
    try {
      await reloadPulledExtensions(
        repoDir,
        join(repoDir, "extensions", "models", "upstream_extensions.json"),
        swampPath(link, "pulled-extensions"),
        stubDenoRuntime,
      );

      assertEquals(methodOn("command/shell", method), "pulled");
    } finally {
      detachExtensionSources(
        "command/shell",
        (p) => p.includes(join(ext, "models")),
      );
      await Deno.remove(link);
    }
  });
});

Deno.test("reloadPulledExtensions: never attaches a pulled add-on to a control-plane type (swamp-club#2846)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const ext = `@test/addon-${id}`;
  const method = `pulled_${id.replaceAll("-", "_")}`;
  const before = Object.keys(modelRegistry.get("swamp/grant")!.methods);
  await withAttachedAddOns(
    "swamp/grant",
    [{ ext, method, description: "pulled" }],
    async ({ repoDir, lockfilePath }) => {
      await reload(repoDir, lockfilePath);

      assertEquals(methodOn("swamp/grant", method), undefined);
      assertEquals(
        Object.keys(modelRegistry.get("swamp/grant")!.methods),
        before,
      );
    },
    { attachFirst: false },
  );
});

Deno.test("reloadPulledExtensions: detaches a removed add-on's method from a local model type (swamp-club#2745)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const localType = `@local/addon-base-${id}`;
  const ext = `@test/addon-${id}`;
  const method = `added_${id.replaceAll("-", "_")}`;
  modelRegistry.register({
    type: ModelType.create(localType),
    version: "2026.09.26.1",
    methods: {
      own: {
        description: "own",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  });
  try {
    await withAttachedAddOns(
      localType,
      [{ ext, method, description: "added" }],
      async ({ repoDir, lockfilePath }) => {
        assertEquals(methodOn(localType, method), "added");

        await removeLockfileEntries(lockfilePath);
        await reload(repoDir, lockfilePath);

        assertEquals(methodOn(localType, method), undefined);
        assertEquals(methodOn(localType, "own"), "own");
      },
    );
  } finally {
    modelRegistry.invalidateType(localType);
  }
});

/**
 * puts back any built-in entry fn replaced or removed: the registries are
 * process-global, and a built-in is never cleaned up with invalidateType alone
 */
async function restoringBuiltIns(fn: () => Promise<void>): Promise<void> {
  const models = ["command/shell", "swamp/grant"].map((type) => ({
    type,
    def: modelRegistry.get(type)!,
  }));
  const vault = vaultTypeRegistry.get("local_encryption")!;
  const datastore = datastoreTypeRegistry.get("filesystem")!;
  const report = reportRegistry.get("@swamp/method-summary")!;
  try {
    await fn();
  } finally {
    for (const { type, def } of models) {
      if (modelRegistry.get(type) !== def) {
        modelRegistry.invalidateType(type);
        modelRegistry.register(def);
      }
    }
    if (vaultTypeRegistry.get("local_encryption") !== vault) {
      vaultTypeRegistry.invalidateType("local_encryption");
      vaultTypeRegistry.register(vault);
    }
    if (datastoreTypeRegistry.get("filesystem") !== datastore) {
      datastoreTypeRegistry.invalidateType("filesystem");
      datastoreTypeRegistry.register(datastore);
    }
    if (reportRegistry.get("@swamp/method-summary") !== report) {
      reportRegistry.invalidateType("@swamp/method-summary");
      reportRegistry.register("@swamp/method-summary", report);
    }
  }
}

const writeLockfile = (lockfilePath: string, names: readonly string[]) =>
  Deno.writeTextFile(
    lockfilePath,
    JSON.stringify(
      Object.fromEntries(
        names.map((n) => [n, { version: "1.0.0", files: [] }]),
      ),
    ),
  );

for (const removal of ["a peer", "the instance that ran rm"] as const) {
  Deno.test(`reloadPulledExtensions: a pulled command/shell never replaces the built-in or its add-on, and ${removal} keeps the built-in after removal (swamp-club#2746)`, async () => {
    const id = crypto.randomUUID().slice(0, 8);
    const addOn = `@test/shell-addon-${id}`;
    const shadow = `@test/shell-shadow-${id}`;
    const method = `pulled_${id.replaceAll("-", "_")}`;
    await restoringBuiltIns(() =>
      withAttachedAddOns(
        "command/shell",
        [{ ext: addOn, method, description: "pulled add-on" }],
        async ({ repoDir, lockfilePath, catalog, stage, pulledDir }) => {
          // Attaching an add-on rebuilds the definition object, so the
          // built-in is recognised by its own execute method.
          const builtInExecute = modelRegistry.get("command/shell")!.methods
            .execute;
          const isBuiltIn = () =>
            modelRegistry.get("command/shell")?.methods.execute ===
              builtInExecute;
          assertEquals(methodOn("command/shell", method), "pulled add-on");

          await writeLockfile(lockfilePath, [addOn, shadow]);
          const shadowSource = await stage(
            shadow,
            "shell",
            pulledModelCode("command/shell", "shadow"),
          );
          await withMockedCommand(
            copyingBundler,
            () => reload(repoDir, lockfilePath),
          );

          assertEquals(isBuiltIn(), true, "built-in kept after reload");
          assertEquals(methodOn("command/shell", "noop"), undefined);
          assertEquals(methodOn("command/shell", method), "pulled add-on");

          if (removal === "the instance that ran rm") {
            catalog.removeBySourcePrefix(pulledDir(shadow));
            await Deno.remove(shadowSource);
          }
          await writeLockfile(lockfilePath, [addOn]);
          await reload(repoDir, lockfilePath);

          assertEquals(isBuiltIn(), true, "built-in kept after removal");
          assertEquals(methodOn("command/shell", method), "pulled add-on");
        },
      )
    );
  });
}

Deno.test("reloadPulledExtensions: pulled rows named like a built-in vault, datastore, report or control-plane type never replace or remove it (swamp-club#2746)", async () => {
  const ext = `@test/builtin-shadow-${crypto.randomUUID().slice(0, 8)}`;
  const current = () => ({
    grant: modelRegistry.get("swamp/grant"),
    vault: vaultTypeRegistry.get("local_encryption"),
    datastore: datastoreTypeRegistry.get("filesystem"),
    report: reportRegistry.get("@swamp/method-summary"),
  });
  await restoringBuiltIns(() =>
    withPulledRepo([ext], async ({ repoDir, lockfilePath, catalog }) => {
      const before = current();
      const rows: ReadonlyArray<[ExtensionKind, string, string]> = [
        ["model", "models", "swamp/grant"],
        ["vault", "vaults", "local_encryption"],
        ["datastore", "datastores", "filesystem"],
        ["report", "reports", "@swamp/method-summary"],
      ];
      for (const [kind, kindDir, type] of rows) {
        const dir = join(swampPath(repoDir, "pulled-extensions"), ext, kindDir);
        await ensureDir(dir);
        const sourcePath = join(dir, `${kind}.ts`);
        await Deno.writeTextFile(sourcePath, "export const x = 1;\n");
        const bundlePath = join(swampPath(repoDir, "bundles"), `${kind}.js`);
        await ensureDir(join(bundlePath, ".."));
        await Deno.writeTextFile(bundlePath, "export const x = 1;\n");
        catalog.upsert({
          type_normalized: type,
          kind,
          bundle_path: bundlePath,
          source_path: canonicalizePath(sourcePath),
          version: "",
          description: "",
          extends_type: "",
          source_mtime: "",
          source_fingerprint: "",
        });
      }

      await withMockedCommand(
        copyingBundler,
        () => reload(repoDir, lockfilePath),
      );
      assertEquals(current(), before, "kept after reload");

      await removeLockfileEntries(lockfilePath);
      await reload(repoDir, lockfilePath);
      assertEquals(current(), before, "kept after removal");
    })
  );
});

Deno.test("reloadPulledExtensions: a malformed row type fails only that row, not the reload (swamp-club#2746)", async () => {
  const id = crypto.randomUUID().slice(0, 8);
  const ext = `@test/malformed-${id}`;
  const okType = `@test/ok-${id}`;
  await withPulledRepo([ext], async ({ repoDir, lockfilePath, catalog }) => {
    const modelsDir = join(
      swampPath(repoDir, "pulled-extensions"),
      ext,
      "models",
    );
    await ensureDir(modelsDir);
    const bundleDir = join(
      swampPath(repoDir, "bundles"),
      bundleNamespace(modelsDir, repoDir),
    );
    await ensureDir(bundleDir);
    for (const [file, type] of [["a-bad", "   "], ["b-ok", okType]]) {
      const sourcePath = join(modelsDir, `${file}.ts`);
      const code = pulledModelCode(okType, file);
      await Deno.writeTextFile(sourcePath, code);
      await Deno.writeTextFile(join(bundleDir, `${file}.js`), code);
      catalog.upsert({
        type_normalized: type,
        kind: "model",
        bundle_path: join(bundleDir, `${file}.js`),
        source_path: canonicalizePath(sourcePath),
        version: "",
        description: "",
        extends_type: "",
        source_mtime: "",
        source_fingerprint: "",
      });
    }
    try {
      await withMockedCommand(
        copyingBundler,
        () => reload(repoDir, lockfilePath),
      );

      assertEquals(modelRegistry.has(okType), true);
    } finally {
      modelRegistry.invalidateType(okType);
    }
  });
});

Deno.test("performServeReload: explicitly refreshes local source types before acknowledging, forcing the pass", async () => {
  const tmpDir = await Deno.makeTempDir();
  let refreshed = 0;
  let forced: boolean | undefined;
  modelRegistry.setSourceRefresher((options) => {
    refreshed++;
    forced = options?.force;
    return Promise.resolve(0);
  });
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "missing.json"),
    );
    assertEquals(result.success, true);
    assertEquals(refreshed, 1);
    assertEquals(forced, true);
  } finally {
    modelRegistry.setSourceRefresher(null);
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: counts the local types the refresh reloaded with the discovered extensions", async () => {
  const tmpDir = await Deno.makeTempDir();
  modelRegistry.setSourceRefresher(() => Promise.resolve(2));
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "missing.json"),
      { extensionDiscoverer: () => Promise.resolve(1) },
    );
    assertEquals(result.success, true);
    assertEquals(result.reloadedCount, 3);
  } finally {
    modelRegistry.setSourceRefresher(null);
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: a failed local source refresh refuses acceptance", async () => {
  const tmpDir = await Deno.makeTempDir();
  let discovered = 0;
  modelRegistry.setSourceRefresher(() =>
    Promise.reject(new Error("local source unavailable"))
  );
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "missing.json"),
      {
        extensionDiscoverer: () => {
          discovered++;
          return Promise.resolve(1);
        },
      },
    );
    assertEquals(result.success, false);
    assertEquals(result.reloadedCount, 1);
    assertEquals(discovered, 1);
    assertEquals(
      result.errors.some((error) => error.includes("local source unavailable")),
      true,
    );
  } finally {
    modelRegistry.setSourceRefresher(null);
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: the settings reloader's validated config drives triggers, and its report is returned", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const seen: string[] = [];
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        settingsReloader: () =>
          Promise.resolve({
            config: { triggers: { sweep: { schedule: "0 3 * * *" } } },
            report: {
              applied: ["max-concurrent-runs"],
              needsRestart: [{
                setting: "port",
                reason: "needs a new process",
              }],
              overridden: [],
            },
          }),
        triggerOverrideUpdater: (overrides) => {
          seen.push(...overrides.keys());
          return Promise.resolve(overrides.size);
        },
      },
    );
    assertEquals(result.success, true);
    assertEquals(seen, ["sweep"]);
    assertEquals(result.triggerOverridesChanged, 1);
    assertEquals(result.settings?.applied, ["max-concurrent-runs"]);
    assertEquals(result.settings?.needsRestart[0].setting, "port");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: a refused config file changes no setting, trigger, webhook or audit sink", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    let triggers = 0, webhooks = 0, audit = 0;
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        settingsReloader: () =>
          Promise.reject(
            new Error(
              "--max-concurrent-runs must be a positive integer, got 0",
            ),
          ),
        triggerOverrideUpdater: () => {
          triggers++;
          return Promise.resolve(0);
        },
        webhookUpdater: () => {
          webhooks++;
          return Promise.resolve({ changed: 0, warnings: [], errors: [] });
        },
        auditSinkReloader: () => {
          audit++;
          return Promise.resolve(1);
        },
      },
    );
    assertEquals([triggers, webhooks, audit], [0, 0, 0]);
    assertEquals(result.settings, undefined);
    assertEquals(result.configRejected, true);
    assertStringIncludes(
      result.errors[0],
      "Serve config not applied, nothing changed",
    );
    assertStringIncludes(result.errors[0], "positive integer");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: audit sinks reload on every path that passes them, and a failure keeps the old sinks", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const ok = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      { auditSinkReloader: () => Promise.resolve(2) },
    );
    assertEquals(ok.auditSinks, 2);
    const failed = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      { auditSinkReloader: () => Promise.reject(new Error("bad sink url")) },
    );
    assertEquals(failed.auditSinks, undefined);
    assertStringIncludes(failed.errors.join("\n"), "keeping the existing ones");
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: the settings reloader hears who asked, its follow-up warnings are reported, and sinks rebuild from the file it validated", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const contexts: unknown[] = [];
    const sinkConfigs: unknown[] = [];
    const validated = { dashboard: true };
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        webhookContext: { trigger: "reload", client: "cli" },
        settingsReloader: (context) => {
          contexts.push(context);
          return Promise.resolve({
            config: validated,
            report: {
              applied: ["dashboard"],
              needsRestart: [],
              overridden: [],
            },
            followUp: () =>
              Promise.resolve(["re-registration did not complete"]),
          });
        },
        auditSinkReloader: (config) => {
          sinkConfigs.push(config);
          return Promise.resolve(1);
        },
      },
    );
    assertEquals(result.success, true);
    assertEquals(contexts, [{ trigger: "reload", client: "cli" }]);
    assertEquals(sinkConfigs, [validated]);
    assertEquals(result.warnings, ["re-registration did not complete"]);
    assertEquals(result.configRejected, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: reports the settings as they stand after the follow-up, which can take one out of applied", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    let report = {
      applied: ["auth.admins"],
      needsRestart: [] as { setting: string; reason: string }[],
      overridden: [],
    };
    const result = await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        settingsReloader: () =>
          Promise.resolve({
            config: null,
            get report() {
              return report;
            },
            followUp: () => {
              report = {
                applied: [],
                needsRestart: [{
                  setting: "auth.admins",
                  reason: "not applied",
                }],
                overridden: [],
              };
              return Promise.resolve([]);
            },
          }),
      },
    );
    assertEquals(result.settings?.applied, []);
    assertEquals(result.settings?.needsRestart, [
      { setting: "auth.admins", reason: "not applied" },
    ]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: without a settings reloader the sink rebuild reads the file itself", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const sinkConfigs: unknown[] = [];
    await performServeReload(
      tmpDir,
      join(tmpDir, "nonexistent_lockfile.json"),
      {
        auditSinkReloader: (config) => {
          sinkConfigs.push(config);
          return Promise.resolve(1);
        },
      },
    );
    assertEquals(sinkConfigs, [undefined]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: calls onReloaded once each reload has ended, failed or not, and not for one refused as busy", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(tmpDir, ".swamp"), { recursive: true });
    const reloading: boolean[] = [];
    const options = { onReloaded: () => reloading.push(isReloading()) };
    const missing = join(tmpDir, "missing.json");
    const running = performServeReload(tmpDir, missing, options);
    const busy = await performServeReload(tmpDir, missing, options);
    assertEquals(serveReloadStatus(busy), "busy");
    await running;
    assertEquals(reloading, [false]);
    const failed = await performServeReload(tmpDir, missing, {
      ...options,
      settingsReloader: () => Promise.reject(new Error("bad serve.yaml")),
    });
    assertEquals(failed.errors.length > 0, true);
    assertEquals(reloading, [false, false]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("performServeReload: event sources reload last, their warnings are reported, and a refused config leaves them alone", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const order: string[] = [];
    const reload = (refuse: boolean) =>
      performServeReload(tmpDir, join(tmpDir, "nonexistent_lockfile.json"), {
        settingsReloader: () =>
          refuse ? Promise.reject(new Error("bad")) : Promise.resolve({
            config: null,
            report: { applied: [], needsRestart: [], overridden: [] },
            followUp: () => {
              order.push("follow-up");
              return Promise.resolve([]);
            },
          }),
        auditSinkReloader: () => {
          order.push("audit sinks");
          return Promise.resolve(0);
        },
        eventSourceReloader: () => {
          order.push("event sources");
          return Promise.resolve({ active: 2, warnings: ["one is stopped"] });
        },
      });
    const ok = await reload(false);
    assertEquals(order, ["follow-up", "audit sinks", "event sources"]);
    assertEquals(ok.eventSources, 2);
    assertEquals(ok.warnings, ["one is stopped"]);
    const refused = await reload(true);
    assertEquals(refused.eventSources, undefined);
    assertEquals(order.length, 3);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});
