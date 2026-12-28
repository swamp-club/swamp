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

/** an event source goes from the author's repo through a registry to doctor */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { getLogger } from "@logtape/logtape";
import { requireInitializedRepoReadOnly } from "../src/cli/repo_context.ts";
import { resolveExtensionFiles } from "../src/cli/resolve_extension_files.ts";
import type { SourceEvent } from "../src/domain/event_sources/event_source.ts";
import { eventSourceTypeRegistry } from "../src/domain/event_sources/event_source_type_registry.ts";
import { extractContentMetadata } from "../src/domain/extensions/extension_content_extractor.ts";
import { eventSourceKindAdapter } from "../src/domain/extensions/event_source_kind_adapter.ts";
import { ExtensionLoader } from "../src/domain/extensions/extension_loader.ts";
import { analyzeExtensionSafety } from "../src/domain/extensions/extension_safety_analyzer.ts";
import { evaluateExtensionTypeTrust } from "../src/domain/extensions/extension_type_trust.ts";
import { bundleExtension } from "../src/domain/models/bundle.ts";
import { computeChecksum } from "../src/domain/models/checksum.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { ExtensionApiClient } from "../src/infrastructure/http/extension_api_client.ts";
import { ExtensionCatalogStore } from "../src/infrastructure/persistence/extension_catalog_store.ts";
import { ExtensionRepository } from "../src/infrastructure/persistence/extension_repository.ts";
import { LockfileRepository } from "../src/infrastructure/persistence/lockfile_repository.ts";
import { DenoInfoModuleGraphReader } from "../src/infrastructure/runtime/deno_info_module_graph_reader.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { doctorExtensions } from "../src/libswamp/extensions/doctor.ts";
import { buildAggregateState } from "../src/libswamp/extensions/doctor_aggregate.ts";
import { enumeratePulledExtensionDirs } from "../src/libswamp/extensions/enumerate_pulled.ts";
import { emptyArchiveIndex } from "../src/libswamp/extensions/extension_tree_index_test_helpers.ts";
import {
  createExtensionPullDeps,
  installExtension,
} from "../src/libswamp/extensions/pull.ts";
import {
  extensionPush,
  extensionPushPrepare,
  type ExtensionPushPrepareDeps,
} from "../src/libswamp/extensions/push.ts";
import { ReconcileFromDiskService } from "../src/libswamp/extensions/reconcile_from_disk_service.ts";
import { RemoveExtensionService } from "../src/libswamp/extensions/remove_extension_service.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { collect } from "../src/libswamp/testing.ts";

const VERSION = "2026.12.28.1";
const SWAMP_VERSION = "20261228.120000.0";
const logger = getLogger(["test"]);

const denoRuntime: DenoRuntime = {
  ensureDeno: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
};

const pushDeps: ExtensionPushPrepareDeps = {
  loadCredentials: () => Promise.resolve(null),
  fetchCollectives: () =>
    Promise.resolve({ collectives: ["test"], entitlements: undefined }),
  findPublishedVersion: () => Promise.resolve(null),
  extractContentMetadata,
  analyzeExtensionSafety,
  checkExtensionQuality: () => Promise.resolve({ passed: true, issues: [] }),
  extractDependencySpecifiers: () => Promise.resolve([]),
  checkDependencyTrust: () =>
    Promise.resolve({ errors: [], warnings: [], audited: [], passed: true }),
  checkReviewRules: () =>
    Promise.resolve({ errors: [], warnings: [], passed: true }),
  indexArchive: emptyArchiveIndex,
  bundleEntryPoint: bundleExtension,
  ensureDenoPath: () => Promise.resolve(Deno.execPath()),
  getDenoEnv: () => Deno.env.toObject(),
  getLatestVersionDetail: () => Promise.resolve(null),
};

/** serves back the archive it was last sent, as the registry does */
function startRegistry(name: string) {
  let archive = new Uint8Array();
  const confirmed: Record<string, unknown>[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    async (req) => {
      const url = new URL(req.url);
      const base = `/api/v1/extensions/${name}`;
      switch (decodeURIComponent(url.pathname)) {
        case "/api/v1/extensions/push":
          await req.body?.cancel();
          return Response.json({
            uploadUrl: `${url.origin}/upload`,
            s3Key: "key",
            extensionId: "id",
          });
        case "/upload":
          archive = new Uint8Array(await req.arrayBuffer());
          return new Response(null);
        case "/api/v1/extensions/confirm":
          confirmed.push(await req.json());
          return Response.json(
            { name, version: VERSION, extensionId: "id", visibility: "public" },
            { status: 201 },
          );
        case base:
          return Response.json({
            name,
            description: "",
            latestVersion: VERSION,
          });
        case `${base}/latest`:
          return Response.json({ latestVersion: VERSION });
        case `${base}@${VERSION}/checksum`:
          return Response.json({ checksum: await computeChecksum(archive) });
        case `${base}@${VERSION}/download`:
          return new Response(null, {
            status: 302,
            headers: { location: `${url.origin}/archive` },
          });
        case "/archive":
          return new Response(archive);
        default:
          return new Response(null, { status: 404 });
      }
    },
  );
  return {
    confirmed,
    url: `http://127.0.0.1:${server.addr.port}`,
    [Symbol.asyncDispose]: () => server.shutdown(),
  };
}

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function withRepos(
  fn: (author: string, consumer: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-event-source-" }),
  );
  try {
    const repos = [join(root, "author"), join(root, "consumer")];
    for (const path of repos) {
      await Deno.mkdir(path);
      const events = await collect(
        repoInit(createLibSwampContext(), createRepoInitDeps(SWAMP_VERSION), {
          path,
          force: false,
          version: SWAMP_VERSION,
          tools: [],
        }),
      );
      assertEquals(events.some((event) => event.kind === "error"), false);
    }
    await fn(repos[0], repos[1]);
  } finally {
    await Deno.remove(root, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

const sourceText = (type: string) =>
  `import { z } from "npm:zod@4";
import { idOf } from "../lib/id.ts";
export const eventSource = {
  type: "${type}",
  name: "Queue",
  description: "Emits the messages of a queue",
  configSchema: z.object({ topic: z.string() }),
  create: (config: { topic: string }) => ({
    run: async (
      { emit }: { emit: (event: unknown) => Promise<void> },
    ) => {
      await emit({ id: idOf(config.topic, 7), body: { total: 3 } });
    },
  }),
};
`;

async function push(
  repo: string,
  registryUrl: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  const manifestPath = join(repo, "manifest.yaml");
  await write(
    manifestPath,
    stringifyYaml({ manifestVersion: 1, version: VERSION, ...manifest }),
  );
  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: repo,
    outputMode: "log",
  });
  const resolved = await resolveExtensionFiles({
    repoDir: repo,
    manifestPath,
    repoContext,
    logger,
    moduleGraphReader: new DenoInfoModuleGraphReader(Deno.execPath()),
  });
  const ctx = createLibSwampContext();
  const prepared = await extensionPushPrepare(ctx, pushDeps, {
    ...resolved,
    repoDir: repo,
    manifestDir: repo,
    dryRun: true,
    registryChecks: "skip",
  });
  const client = new ExtensionApiClient(registryUrl);
  const events = await collect(extensionPush(ctx, {
    loadCredentials: () =>
      Promise.resolve({ serverUrl: registryUrl, apiKey: "test-key" }),
    initiatePush: (_server, metadata, key) =>
      client.initiatePush(metadata, key),
    uploadArchive: (url, archive) => client.uploadArchive(url, archive),
    confirmPush: (_server, metadata, key) => client.confirmPush(metadata, key),
    getExtensionVisibility: () => Promise.resolve({ isPrivate: false }),
  }, prepared));
  assertEquals(events.at(-1)?.kind, "completed");
}

async function pull(
  repo: string,
  registryUrl: string,
  name: string,
): Promise<string> {
  const lockfilePath = join(repo, "upstream_extensions.json");
  const deps = await createExtensionPullDeps(
    registryUrl,
    lockfilePath,
    [],
    repo,
  );
  await installExtension({ name, version: null }, {
    getExtension: deps.getExtension,
    downloadArchive: deps.downloadArchive,
    getChecksum: deps.getChecksum,
    lockfileRepository: deps.lockfileRepository,
    skillsDirs: [],
    repoDir: repo,
    force: false,
    installPolicy: null,
    alreadyPulled: new Set(),
    depth: 0,
    runningSwampVersion: SWAMP_VERSION,
  });
  return lockfilePath;
}

function eventSourceLoader(
  repoDir: string,
  repository?: ExtensionRepository,
): ExtensionLoader {
  return new ExtensionLoader(
    denoRuntime,
    eventSourceKindAdapter,
    repoDir,
    undefined,
    repository,
  );
}

Deno.test("event source extension: pushed to a registry, pulled, listed by doctor, run and removed", async () => {
  const name = `@test/queue-${crypto.randomUUID().slice(0, 8)}`;
  await using registry = startRegistry(name);
  await withRepos(async (author, consumer) => {
    await write(
      join(author, "extensions", "lib", "id.ts"),
      "export const idOf = (topic: string, n: number) => `${topic}:${n}`;\n",
    );
    await write(
      join(author, "extensions", "eventSources", "queue.ts"),
      sourceText(name),
    );
    await push(author, registry.url, {
      name,
      minSwampVersion: "20261228.000000.0",
      eventSources: ["queue.ts"],
    });
    const { contentMetadata } = registry.confirmed[0] as {
      contentMetadata: Record<string, unknown>;
    };
    assertEquals(contentMetadata.eventSources, [{
      fileName: "queue.ts",
      type: name,
      name: "Queue",
      description: "Emits the messages of a queue",
    }]);

    const lockfilePath = await pull(consumer, registry.url, name);
    const root = join(consumer, ".swamp", "pulled-extensions", name);
    for (const file of ["eventSources/queue.ts", "lib/id.ts"]) {
      assert((await Deno.stat(join(root, file))).isFile, file);
    }

    const lockfileRepository = await LockfileRepository.create(lockfilePath);
    const catalog = new ExtensionCatalogStore(
      join(consumer, ".swamp", "_extension_catalog.db"),
    );
    const repository = new ExtensionRepository({
      catalog,
      lockfileRepository,
      repoRoot: consumer,
    });
    try {
      await new ReconcileFromDiskService({
        denoRuntime,
        repository,
        lockfileRepository,
        repoDir: consumer,
      }).execute();
      assertEquals(catalog.isPopulated("eventSource"), true);

      const loader = eventSourceLoader(consumer, repository);
      eventSourceTypeRegistry.setTypeLoader(async (type) => {
        await loader.loadSingleType(type);
      });
      const events = await collect(doctorExtensions({
        registries: [{
          registry: "eventSource",
          resetLoadedFlag: () => {},
          ensureLoaded: async () => {
            const { failed } = await loader.buildIndex(
              join(consumer, "extensions", "eventSources"),
              {
                additionalDirs: await enumeratePulledExtensionDirs(
                  lockfilePath,
                  consumer,
                  "eventSources",
                ),
                indexOnly: true,
              },
            );
            assertEquals(failed, []);
          },
        }],
        lockfileRepository,
        repoDir: consumer,
        skillsDirs: [],
        abortSignal: new AbortController().signal,
        buildAggregateState: () =>
          buildAggregateState({
            extensions: repository.loadAll(),
            repoDir: consumer,
          }),
      }));
      const completed = events.at(-1);
      assert(completed?.kind === "completed");
      assertEquals(completed.report.registries.eventSource?.status, "pass");
      assertEquals(completed.report.orphanFiles, []);
      assertEquals(
        completed.report.aggregateState?.sourceDetails.map((s) => s.kind),
        ["eventSource"],
      );

      await eventSourceTypeRegistry.ensureTypeLoaded(name);
      const info = eventSourceTypeRegistry.get(name);
      assert(info);
      assertEquals(info.origin, { kind: "pulled", extensionName: name });
      assertEquals(evaluateExtensionTypeTrust(name, info.origin, []), {
        trusted: false,
        collective: "test",
      });
      assertEquals(
        evaluateExtensionTypeTrust(name, info.origin, ["test"]).trusted,
        true,
      );

      const emitted: SourceEvent[] = [];
      const source = await info.create({ topic: "orders" });
      await source.run({
        emit: (event) => {
          emitted.push(event);
          return Promise.resolve();
        },
        signal: new AbortController().signal,
      });
      assertEquals(emitted, [{ id: "orders:7", body: { total: 3 } }]);

      await new RemoveExtensionService({
        repository,
        lockfileRepository,
        repoDir: consumer,
      }).execute(name);
      assertEquals(lockfileRepository.getEntry(name), null);
      assertEquals(
        await Deno.stat(join(root, "eventSources")).catch(() => null),
        null,
      );
    } finally {
      eventSourceTypeRegistry.invalidateType(name);
      catalog.close();
    }
  });
});

Deno.test("event source extension: a local type is trusted, and a bad export is refused naming the field", async () => {
  const type = `@test/local-${crypto.randomUUID().slice(0, 8)}`;
  await withRepos(async (repo) => {
    const dir = join(repo, "extensions", "eventSources");
    await write(
      join(repo, "extensions", "lib", "id.ts"),
      "export const idOf = (topic: string, n: number) => `${topic}:${n}`;\n",
    );
    await write(join(dir, "good.ts"), sourceText(type));
    await write(
      join(dir, "bad.ts"),
      `export const eventSource = {
  type: "${type}-bad",
  name: "Bad",
  description: "Has no factory",
  create: "queue",
};
`,
    );
    try {
      const { failed } = await eventSourceLoader(repo).load(dir);
      assertEquals(failed.map((f) => f.file), ["bad.ts"]);
      assertStringIncludes(failed[0].error, "create");
      assertStringIncludes(failed[0].error, "must be a function");
      const info = eventSourceTypeRegistry.get(type);
      assertEquals(info?.origin, { kind: "local" });
      assertEquals(
        evaluateExtensionTypeTrust(type, info?.origin, []).trusted,
        true,
      );
    } finally {
      eventSourceTypeRegistry.invalidateType(type);
    }
  });
});

Deno.test("event source extension: the metadata pushed for an extension without event sources does not name them", async () => {
  const name = `@test/plain-${crypto.randomUUID().slice(0, 8)}`;
  await using registry = startRegistry(name);
  await withRepos(async (author) => {
    await write(
      join(author, "extensions", "webhooks", "hook.ts"),
      `export const webhook = {
  type: "${name}",
  name: "Hook",
  description: "Accepts a call",
  createHandler: () => ({ handle: () => ({ accept: true }) }),
};
`,
    );
    await push(author, registry.url, { name, webhooks: ["hook.ts"] });
    assertEquals(registry.confirmed.length, 1);
    assertStringIncludes(JSON.stringify(registry.confirmed[0]), "webhooks");
    assertEquals(
      JSON.stringify(registry.confirmed[0]).includes("eventSources"),
      false,
    );
  });
});
