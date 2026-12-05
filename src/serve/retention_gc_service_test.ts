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

import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  DEFAULT_RETENTION_GC_BUDGET_MS,
  RetentionGcService,
  type RetentionPassControl,
} from "./retention_gc_service.ts";
import { GcMutex } from "./gc_mutex.ts";
import {
  type RetentionConfig,
  RetentionPolicy,
} from "../domain/retention/retention_policy.ts";
import type { RetentionPassResult } from "../libswamp/retention/pass.ts";
import { ControlPlaneRetentionWatermarkRepository } from "../infrastructure/persistence/control_plane_retention_watermark_repository.ts";
import { FileSystemControlPlaneStore } from "../infrastructure/persistence/fs_control_plane_store.ts";

const NOW = new Date("2026-10-15T10:30:00.000Z");

function passResult(): RetentionPassResult {
  return { startedAt: NOW.toISOString(), kinds: [], complete: true };
}

function service(
  config: RetentionConfig,
  options: {
    mutex?: GcMutex;
    passes?: number[];
    onPass?: (r: RetentionPassResult) => void;
    watermarks?: ControlPlaneRetentionWatermarkRepository;
    instanceId?: string;
    runPass?: (control: RetentionPassControl) => Promise<RetentionPassResult>;
    hasRunOverrides?: () => Promise<boolean>;
  } = {},
): RetentionGcService {
  const passes = options.passes ?? [];
  return new RetentionGcService({
    intervalMs: 3_600_000,
    instanceId: options.instanceId ?? "serve-a",
    mutex: options.mutex ?? new GcMutex(),
    watermarks: options.watermarks,
    readPolicy: () => Promise.resolve(RetentionPolicy.fromConfig(config)),
    ...(options.hasRunOverrides
      ? { hasRunOverrides: options.hasRunOverrides }
      : {}),
    runPass: (_policy, control) => {
      passes.push(passes.length);
      return options.runPass?.(control) ?? Promise.resolve(passResult());
    },
    onPass: options.onPass,
    now: () => NOW,
  });
}

Deno.test("RetentionGcService.runOnce: without automatic runs only declared version limits", async () => {
  const kinds: (readonly string[])[] = [];
  const result = await service({ retention: "30d" }, {
    runPass: (control) => {
      kinds.push(control.kinds);
      return Promise.resolve(passResult());
    },
  }).runOnce();
  assertEquals(result?.complete, true);
  assertEquals(kinds, [["versionLimits"]]);
});

Deno.test("RetentionGcService.runOnce: runs no pass with nothing to enforce", async () => {
  const passes: number[] = [];
  assertEquals(
    await service({ retention: "30d", versionLimits: false }, { passes })
      .runOnce(),
    undefined,
  );
  assertEquals(
    await service({ automatic: true, versionLimits: false }, { passes })
      .runOnce(),
    undefined,
  );
  assertEquals(passes, []);
});

Deno.test("RetentionGcService.runOnce: with automatic on passes every kind with a retention", async () => {
  const kinds: (readonly string[])[] = [];
  await service({ automatic: true, workflowRuns: "7d" }, {
    runPass: (control) => {
      kinds.push(control.kinds);
      return Promise.resolve(passResult());
    },
  }).runOnce();
  assertEquals(kinds, [[
    "workflowRuns",
    "evaluatedSnapshots",
    "versionLimits",
  ]]);
});

Deno.test("RetentionGcService.runOnce: runs a pass and reports it", async () => {
  const passes: number[] = [];
  const seen: RetentionPassResult[] = [];
  const result = await service(
    { automatic: true, retention: "30d" },
    { passes, onPass: (r) => seen.push(r) },
  ).runOnce();
  assertEquals(result?.complete, true);
  assertEquals(passes.length, 1);
  assertEquals(seen.length, 1);
});

Deno.test("RetentionGcService.runOnce: skips while a manual gc holds the mutex", async () => {
  const mutex = new GcMutex();
  const passes: number[] = [];
  let release!: () => void;
  const manual = mutex.run(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  const result = await service(
    { automatic: true, retention: "30d" },
    { mutex, passes },
  ).runOnce();
  assertEquals(result, undefined);
  assertEquals(passes, []);
  release();
  await manual;
});

Deno.test("RetentionGcService.runOnce: one of two serves on a datastore runs each hour", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const store = new FileSystemControlPlaneStore(dir);
    const passes: number[] = [];
    const config = { automatic: true, retention: "30d" };
    const a = service(config, {
      passes,
      instanceId: "a",
      watermarks: new ControlPlaneRetentionWatermarkRepository(store),
    });
    const b = service(config, {
      passes,
      instanceId: "b",
      watermarks: new ControlPlaneRetentionWatermarkRepository(store),
    });
    await Promise.all([a.runOnce(), b.runOnce()]);
    assertEquals(passes.length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("RetentionGcService.runOnce: a busy mutex leaves the hour unclaimed", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const store = new FileSystemControlPlaneStore(dir);
    const mutex = new GcMutex();
    const passes: number[] = [];
    const config = { automatic: true, retention: "30d" };
    let release!: () => void;
    const manual = mutex.run(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const busy = service(config, {
      mutex,
      passes,
      instanceId: "busy",
      watermarks: new ControlPlaneRetentionWatermarkRepository(store),
    });
    assertEquals(await busy.runOnce(), undefined);
    release();
    await manual;
    const other = service(config, {
      passes,
      instanceId: "other",
      watermarks: new ControlPlaneRetentionWatermarkRepository(store),
    });
    assertEquals((await other.runOnce())?.complete, true);
    assertEquals(passes.length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

Deno.test("RetentionGcService.runOnce: a pass gets the budget and sees a manual gc waiting", async () => {
  const mutex = new GcMutex();
  const seen: Array<[number, boolean, boolean]> = [];
  let manual: Promise<void> | undefined;
  const svc = service({ automatic: true, retention: "30d" }, {
    mutex,
    runPass: (control) => {
      seen.push([
        control.budgetMs,
        control.manualGcWaiting(),
        control.isStopping(),
      ]);
      manual = mutex.run(() => Promise.resolve());
      seen.push([
        control.budgetMs,
        control.manualGcWaiting(),
        control.isStopping(),
      ]);
      return Promise.resolve(passResult());
    },
  });
  await svc.runOnce();
  await manual;
  assertEquals(seen, [
    [DEFAULT_RETENTION_GC_BUDGET_MS, false, false],
    [DEFAULT_RETENTION_GC_BUDGET_MS, true, false],
  ]);
});

Deno.test("RetentionGcService.dispose: aborts the signal a running pass was handed (swamp-club#4327)", async () => {
  let given: AbortSignal | undefined;
  const svc = service({ automatic: true, retention: "30d" }, {
    runPass: (control) => {
      given = control.signal;
      return new Promise((resolve) =>
        control.signal.addEventListener("abort", () => resolve(passResult()))
      );
    },
  });
  const pass = svc.runOnce();
  await waitFor(() => given !== undefined, "the pass to start");
  assertEquals(given?.aborted, false);
  await svc.dispose();
  assertEquals(given?.aborted, true);
  assertEquals((await pass)?.complete, true);
});

Deno.test("RetentionGcService.runOnce: a workflow's own retention adds the runs kind only with automatic on", async () => {
  const kinds: (readonly string[])[] = [];
  const record = (control: RetentionPassControl) => {
    kinds.push(control.kinds);
    return Promise.resolve(passResult());
  };
  const overrides = () => Promise.resolve(true);
  await service({ automatic: true, versionLimits: false }, {
    runPass: record,
    hasRunOverrides: overrides,
  }).runOnce();
  await service({ retention: "30d", versionLimits: false }, {
    runPass: record,
    hasRunOverrides: overrides,
  }).runOnce();
  assertEquals(kinds, [["workflowRuns"]]);
});

Deno.test("RetentionGcService.runOnce: overrides it cannot read add no runs kind", async () => {
  const passes: number[] = [];
  assertEquals(
    await service({ automatic: true, versionLimits: false }, {
      passes,
      hasRunOverrides: () => Promise.reject(new Error("unreadable workflows")),
    }).runOnce(),
    undefined,
  );
  assertEquals(passes, []);
});
