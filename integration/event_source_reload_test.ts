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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { waitFor, withMockedCommand } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { eventSourceTypeRegistry } from "../src/domain/event_sources/event_source_type_registry.ts";
import { eventSourceKindAdapter } from "../src/domain/extensions/event_source_kind_adapter.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import {
  bundleNamespace,
  swampPath,
} from "../src/infrastructure/persistence/paths.ts";
import { EmbeddedDenoRuntime } from "../src/infrastructure/runtime/embedded_deno_runtime.ts";
import { configuredEventSources } from "../src/serve/event_sources/event_source_config.ts";
import { reloadAfterExtensionChange } from "../src/serve/extension_reload.ts";
import type { MergedServeOptions } from "../src/serve/serve_config.ts";
import {
  eventServe,
  eventSettings,
  orderWorkflow,
  registerUpstreamType,
} from "./event_source_serve_harness.ts";
import { withServeRepo } from "./serve_request_harness.ts";

await initializeLogging({});

const opts = { sanitizeOps: false, sanitizeResources: false };

const copyingBundler = async (_cmd: string, args: string[]) => {
  const out = args[args.indexOf("-o") + 1];
  await Deno.writeTextFile(out, await Deno.readTextFile(args[args.length - 1]));
  return { stdout: "", stderr: "", code: 0 };
};

const sourceCode = (type: string, version: string) => `
import { z } from "npm:zod@4";

export const eventSource = {
  type: "${type}",
  name: "Orders",
  description: "Emits orders",
  configSchema: z.object({ topic: z.string() }),
  create: (config) => ({
    run: ({ signal }) =>
      globalThis[Symbol.for("${type}")]("${version}", config.topic, signal),
  }),
};
`;

/** pulled into the repo and catalogued, as serve finds it when it starts */
async function withPulledSource(
  repoDir: string,
  fn: (pulled: {
    type: string;
    log: string[];
    install: (version: string) => Promise<void>;
    lockfilePath: string;
  }) => Promise<void>,
): Promise<void> {
  const type = `@acme/pulled-${crypto.randomUUID().slice(0, 8)}`;
  const log: string[] = [];
  const hook = Symbol.for(type);
  const globals = globalThis as unknown as Record<symbol, unknown>;
  globals[hook] = async (
    version: string,
    topic: string,
    signal: AbortSignal,
  ) => {
    log.push(`start ${version} ${topic}`);
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true })
    );
    log.push(`end ${version} ${topic}`);
  };
  const modelsDir = join(repoDir, "extensions", "models");
  const lockfilePath = join(modelsDir, "upstream_extensions.json");
  const dir = join(
    swampPath(repoDir, "pulled-extensions"),
    type,
    "eventSources",
  );
  const install = async (version: string) => {
    const code = sourceCode(type, version);
    const bundles = join(
      swampPath(repoDir, "bundles"),
      bundleNamespace(dir, repoDir),
    );
    await ensureDir(dir);
    await ensureDir(bundles);
    await Deno.writeTextFile(join(dir, "orders.ts"), code);
    await Deno.writeTextFile(join(bundles, "orders.js"), code);
  };
  await ensureDir(modelsDir);
  await Deno.writeTextFile(
    lockfilePath,
    JSON.stringify({ [type]: { version: "1.0.0", files: [] } }),
  );
  await install("v1");
  const catalog = new ExtensionCatalogStore(
    swampPath(repoDir, "_extension_catalog.db"),
  );
  try {
    await withMockedCommand(copyingBundler, async () => {
      const loader = new ExtensionLoader(
        new EmbeddedDenoRuntime(),
        eventSourceKindAdapter,
        repoDir,
        undefined,
        new ExtensionRepository({
          catalog,
          lockfileRepository: await LockfileRepository.create(lockfilePath),
          repoRoot: repoDir,
        }),
      );
      eventSourceTypeRegistry.setTypeLoader(async (each) => {
        await loader.loadSingleType(each);
      });
      await reloadAfterExtensionChange(repoDir, lockfilePath);
      await fn({ type, log, install, lockfilePath });
    });
  } finally {
    eventSourceTypeRegistry.clearLoadersForTesting();
    eventSourceTypeRegistry.invalidateType(type);
    delete globals[hook];
    catalog.close();
  }
}

Deno.test({
  name:
    "event source reload: an unchanged source keeps running, and one whose code, config, trust or entry changed is stopped before anything takes its place",
  ...opts,
  fn: () =>
    withServeRepo((repo) =>
      withPulledSource(repo.repoDir, async (pulled) => {
        const { type, log } = pulled;
        const workflow = await orderWorkflow(repo);
        const settingsFor = (topic: string) =>
          eventSettings(repo.repoDir, [{
            type,
            workflow: workflow.name,
            config: { topic },
          }]);
        let settings: MergedServeOptions = await settingsFor("a");
        await using serve = eventServe(repo, settings);
        const reload = () =>
          reloadAfterExtensionChange(repo.repoDir, pulled.lockfilePath, {
            eventSourceReloader: () =>
              serve.host.reconcile(configuredEventSources(settings)),
          });
        serve.host.lead();
        await waitFor(() => log.length === 1, "the source starts");

        const before = eventSourceTypeRegistry.get(type)?.create;
        const unchanged = await reload();
        assertEquals(unchanged.success, true);
        assertEquals(unchanged.eventSources, 1);
        assertEquals(eventSourceTypeRegistry.get(type)?.create, before);
        assertEquals(log, ["start v1 a"]);

        await pulled.install("v2");
        await reload();
        await waitFor(() => log.length === 3, "the new code starts");
        assertEquals(log.splice(0), ["start v1 a", "end v1 a", "start v2 a"]);

        settings = await settingsFor("b");
        await reload();
        await waitFor(() => log.length === 2, "the new config starts");
        assertEquals(log.splice(0), ["end v2 a", "start v2 b"]);

        serve.trusted = [];
        settings = await settingsFor("c");
        const untrusted = await reload();
        assertEquals(untrusted.eventSources, 0);
        assertStringIncludes(
          untrusted.warnings?.join() ?? "",
          "does not trust",
        );
        assertEquals(log.splice(0), ["end v2 b"]);

        serve.trusted = ["acme"];
        await reload();
        await waitFor(() => log.length === 1, "a stopped source starts again");
        assertEquals(log.splice(0), ["start v2 c"]);

        settings = await eventSettings(repo.repoDir, []);
        assertEquals((await reload()).eventSources, 0);
        assertEquals(log, ["end v2 c"]);
        assertEquals(serve.host.status(), []);
      })
    ),
});

Deno.test({
  name:
    "event source reload: a source that gave up leaves its event upstream, and an unchanged entry starts it again",
  ...opts,
  fn: () =>
    withServeRepo(async (repo) => {
      const workflow = await orderWorkflow(repo);
      let isStream = true;
      let runs = 0;
      using source = registerUpstreamType((inner) => ({
        run: async (context) => {
          runs++;
          if (isStream) {
            throw Object.assign(new Error("the queue is a stream"), {
              stopSource: true,
            });
          }
          await inner.run(context);
        },
      }));
      const settings = await eventSettings(repo.repoDir, [{
        type: source.type,
        workflow: workflow.name,
      }]);
      await using serve = eventServe(repo, settings);
      source.upstream.publish({ total: 1 }, { orderId: "o-1" });
      serve.host.lead();
      await waitFor(
        () => serve.host.status()[0].state === "stopped",
        "the source stops",
      );
      assertEquals([runs, source.upstream.acknowledged()], [1, 0]);

      isStream = false;
      await serve.host.reconcile(configuredEventSources(settings));
      await waitFor(
        () => source.upstream.acknowledged() === 1,
        "the event is acknowledged after the reload",
      );
      assertEquals(runs, 2);
    }),
});
