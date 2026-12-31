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

import { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { CapabilityService } from "./capability_service.ts";
import { DataPlaneClient } from "../worker/data_plane_client.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../infrastructure/tracing/span_test_helpers.ts";
import { withServerSpan } from "../infrastructure/tracing/mod.ts";
import { join } from "@std/path";
import { z } from "zod";
import {
  currentVaultAccess,
  RunVaultAccess,
} from "../domain/vaults/run_vault_access.ts";
import {
  DataPlane,
  dataPlaneOperation,
  type WorkerReads,
} from "./data_plane.ts";
import {
  CONTENT_REF_STAMPED,
  MAX_WORKER_READ_BODY_BYTES,
  WRITE_OPEN_FROM_HEADER,
  WRITE_SEQ_HEADER,
} from "../domain/remote/protocol.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  CONTENT_REF_TAG,
  type ContentRef,
  readRef,
  serializeContentRef,
} from "../domain/data/log_content_ref.ts";
import { type ActiveDispatch, DispatchRegistry } from "./dispatch_registry.ts";
import { SourceRuns } from "./source_runs.ts";
import { channelPair } from "../domain/remote/channel_pair_test_helpers.ts";
import { BundleRegistry, hashAssetBytes } from "./bundle_registry.ts";
import { grantModel } from "../domain/models/access/grant_model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { ResourceSizePolicy } from "../domain/data/resource_size_policy.ts";
import type { ModelDefinition } from "../domain/models/model.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type { UnifiedDataRepository } from "../domain/data/repositories.ts";
import type { Data } from "../domain/data/data.ts";
import { assertKindContinues } from "../domain/data/data_kind.ts";
import { SHELL_MODEL_TYPE } from "../domain/models/command/shell/shell_model.ts";
import { generateDataId } from "../domain/data/data_id.ts";
import { SOLO_NAMESPACE } from "../domain/data/namespace.ts";
import { InMemoryUnifiedDataRepository } from "../infrastructure/persistence/in_memory_data_repository.ts";
import { CatalogStore } from "../infrastructure/persistence/catalog_store.ts";
import {
  writePlainLog,
  writeReferencedRun,
} from "../domain/data/referenced_log_test_helpers.ts";
import { CompositeUnifiedDataRepository } from "../domain/data/composite_data_repository.ts";
import { createEphemeralStore } from "../infrastructure/persistence/ephemeral_store.ts";
import {
  signalChange,
  type UnscopedChange,
  useUnscopedChangeReporterForTesting,
} from "../infrastructure/persistence/unit_of_work_scope.ts";

const MODEL_TYPE = ModelType.create("swamp/data-plane-test");

interface StoredEntry {
  content: Uint8Array;
  data: Record<string, unknown>;
  version: number;
  lifetime?: string;
  saved?: Data;
}

function createInMemoryRepo(tempDir: string): {
  repo: UnifiedDataRepository;
  stored: Map<string, StoredEntry>;
} {
  const stored = new Map<string, StoredEntry>();
  const pending = new Map<string, { key: string; path: string }>();
  const versionCounters = new Map<string, number>();

  // Keyed by the normalized type, as the real store is (`type_normalized`).
  const keyOf = (type: unknown, modelId: string, name: string) =>
    `${
      type instanceof ModelType ? type.normalized : String(type)
    }/${modelId}/${name}`;
  const nextVersion = (key: string) => {
    const v = (versionCounters.get(key) ?? 0) + 1;
    versionCounters.set(key, v);
    return v;
  };

  const repo = {
    namespace: SOLO_NAMESPACE,
    findAllGlobal: () => Promise.resolve([]),
    findByName: (
      type: unknown,
      modelId: string,
      dataName: string,
      _version?: number,
    ) => {
      const entry = stored.get(keyOf(type, modelId, dataName));
      if (!entry) return Promise.resolve(null);
      return Promise.resolve(
        {
          id: entry.data.id,
          name: dataName,
          version: entry.version,
          contentType: "application/octet-stream",
          size: entry.content.length,
          tags: {},
          checksum: "test",
        } as unknown as Data,
      );
    },
    findById: () => Promise.resolve(null),
    listVersions: () => Promise.resolve([1]),
    findAllForModel: () => Promise.resolve([]),
    save: (type: unknown, modelId: string, data: Data, content: Uint8Array) => {
      const key = keyOf(type, modelId, data.name);
      const version = nextVersion(key);
      stored.set(key, {
        content,
        data: { id: data.id, name: data.name },
        version,
        lifetime: data.lifetime,
        saved: data,
      });
      return Promise.resolve({ version });
    },
    append: () => Promise.resolve(),
    stream: async function* (
      type: unknown,
      modelId: string,
      dataName: string,
    ) {
      const entry = stored.get(keyOf(type, modelId, dataName));
      if (entry) yield entry.content;
    },
    getContent: () => Promise.resolve(null),
    delete: () => Promise.resolve(),
    removeLatestMarker: () => Promise.resolve(),
    nextId: () => generateDataId(),
    getPath: () => "",
    getContentPath: () => "",
    collectGarbage: () =>
      Promise.resolve({ versionsRemoved: 0, bytesReclaimed: 0 }),
    allocateVersion: async (type: unknown, modelId: string, data: Data) => {
      const key = keyOf(type, modelId, data.name);
      const version = nextVersion(key);
      const path = join(tempDir, `${crypto.randomUUID()}.part`);
      await Deno.writeFile(path, new Uint8Array());
      pending.set(`${key}@${version}`, { key, path });
      return { version, contentPath: path, priorVersions: [] };
    },
    finalizeVersion: async (
      type: unknown,
      modelId: string,
      data: Data,
      version: number,
    ) => {
      const key = keyOf(type, modelId, data.name);
      const entry = pending.get(`${key}@${version}`)!;
      const content = await Deno.readFile(entry.path);
      stored.set(key, {
        content,
        data: { id: data.id, name: data.name },
        version,
        saved: data,
      });
      return { size: content.length, checksum: "test" };
    },
    getLatestVersionSync: () => null,
    findByNameSync: () => null,
    listVersionsSync: () => [],
    getContentSync: () => null,
    findAllForModelSync: () => [],
    findAllGlobalSync: () => [],
    findByTaggedName: () => Promise.resolve([]),
    rename: () => {
      throw new Error("not implemented");
    },
  } as unknown as UnifiedDataRepository;

  return { repo, stored };
}

const modelDef: ModelDefinition = {
  type: MODEL_TYPE,
  version: "2026.06.09.1",
  resources: {
    "result": {
      description: "test resource",
      schema: z.object({ value: z.string() }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  files: {
    "log": {
      description: "test log",
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 5,
      streaming: true,
    },
    "kept": {
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 5,
      maskSecrets: false,
    },
  },
  methods: {},
};

function activeDispatch(workerName = "w1"): ActiveDispatch {
  return {
    workerName,
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef,
    modelType: MODEL_TYPE,
    modelId: "m-1",
    methodName: "run",
    definitionName: "test-def",
    definitionTags: {},
  };
}

interface Harness {
  plane: DataPlane;
  repo: UnifiedDataRepository;
  stored: Map<string, StoredEntry>;
  dispatches: DispatchRegistry;
  bundles: BundleRegistry;
  firstWrites: string[];
  tempDir: string;
  scopesAtSave: (RunVaultAccess | undefined)[];
  workerReadCalls: { verb: string; workerName: string; params: unknown }[];
}

async function* pagesOf(...pages: unknown[][]): AsyncGenerator<unknown[]> {
  yield* pages;
}

// deno-lint-ignore require-yield
async function* refusedPages(error: Error): AsyncGenerator<unknown[]> {
  throw error;
}

async function withHarness(
  fn: (h: Harness) => Promise<void>,
  options: {
    markDirty?: (path?: string) => Promise<void>;
    onVault?: (
      h: { dispatches: DispatchRegistry; plane: DataPlane },
    ) => void | Promise<void>;
    workerReads?: Partial<WorkerReads>;
    sizePolicy?: ResourceSizePolicy;
    repo?: UnifiedDataRepository;
    sourceRuns?: SourceRuns;
  } = {},
): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "swamp-data-plane-test" });
  try {
    const fake = createInMemoryRepo(tempDir);
    const repo = options.repo ?? fake.repo;
    const stored = fake.stored;
    const sizePolicy = options.sizePolicy;
    if (sizePolicy !== undefined) {
      repo.resolveResourceSizePolicy = () => Promise.resolve(sizePolicy);
    }
    const markDirty = options.markDirty;
    if (markDirty !== undefined) {
      const save = repo.save.bind(repo);
      repo.save = (async (...args: Parameters<typeof repo.save>) => {
        await signalChange(markDirty, { kind: "write", path: args[2].name });
        return await save(...args);
      }) as typeof repo.save;
    }
    const scopesAtSave: (RunVaultAccess | undefined)[] = [];
    const recordScope = repo.save.bind(repo);
    repo.save = ((...args: Parameters<typeof repo.save>) => {
      scopesAtSave.push(currentVaultAccess());
      return recordScope(...args);
    }) as typeof repo.save;
    const dispatches = new DispatchRegistry();
    const bundles = new BundleRegistry();
    const firstWrites: string[] = [];
    const workerReadCalls: Harness["workerReadCalls"] = [];
    const workerReads: WorkerReads = {
      streamQueryData: (workerName, params) => {
        workerReadCalls.push({ verb: "queryData", workerName, params });
        return options.workerReads?.streamQueryData?.(workerName, params) ??
          pagesOf();
      },
      streamOutputList: (workerName, params) => {
        workerReadCalls.push({ verb: "readOutput", workerName, params });
        return options.workerReads?.streamOutputList?.(workerName, params) ??
          pagesOf();
      },
    };
    const plane = new DataPlane({
      repoDir: tempDir,
      repoContext: {
        unifiedDataRepo: repo,
        markDirty,
      } as unknown as RepositoryContext,
      sessions: {
        verify: (c) => c === "good-credential" ? { workerId: "w1" } : null,
      },
      dispatches,
      bundles,
      sourceRuns: options.sourceRuns,
      workerReads,
      onFirstWrite: (d) => {
        firstWrites.push(d.dispatchId);
        return Promise.resolve();
      },
      // The writer only touches the vault for sensitive-field specs, which
      // these tests do not declare — an empty stub satisfies the wiring.
      createVaultService: async () => {
        await options.onVault?.({ dispatches, plane });
        return {} as unknown as import("../domain/vaults/vault_service.ts").VaultService;
      },
    });
    await fn({
      plane,
      repo,
      stored,
      dispatches,
      bundles,
      firstWrites,
      tempDir,
      scopesAtSave,
      workerReadCalls,
    });
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
}

function request(
  path: string,
  init?: RequestInit & { credential?: string | null },
): Request {
  const headers = new Headers(init?.headers);
  const credential = init?.credential === undefined
    ? "good-credential"
    : init.credential;
  if (credential !== null) {
    headers.set("authorization", `Bearer ${credential}`);
  }
  return new Request(`http://dataplane${path}`, { ...init, headers });
}

Deno.test("DataPlane: unrelated routes fall through as null", async () => {
  await withHarness(async (h) => {
    assertEquals(await h.plane.handle(request("/health")), null);
    assertEquals(await h.plane.handle(request("/")), null);
  });
});

Deno.test("DataPlane: requests without a valid credential are rejected", async () => {
  await withHarness(async (h) => {
    const noAuth = await h.plane.handle(
      request("/data/x/y/z/1", { credential: null }),
    );
    assertEquals(noAuth?.status, 401);
    const badAuth = await h.plane.handle(
      request("/data/x/y/z/1", { credential: "wrong" }),
    );
    assertEquals(badAuth?.status, 401);
  });
});

Deno.test("DataPlane: artifact read round-trips with a strong ETag", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const content = new TextEncoder().encode("artifact-bytes");
    h.stored.set(`${MODEL_TYPE.normalized}/m-1/out-main`, {
      content,
      data: { id: "data-1", name: "out-main" },
      version: 3,
    });

    const path = `/data/${
      encodeURIComponent(MODEL_TYPE.normalized)
    }/m-1/out-main/3`;
    const response = await h.plane.handle(request(path));
    assertEquals(response?.status, 200);
    assertEquals(await response?.text(), "artifact-bytes");
    const etag = response?.headers.get("etag");
    assertEquals(etag, '"data-1-v3"');

    const cached = await h.plane.handle(
      request(path, { headers: { "if-none-match": etag! } }),
    );
    assertEquals(cached?.status, 304);
  });
});

Deno.test("DataPlane: reading a missing artifact is a 404", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      request(`/data/${encodeURIComponent(MODEL_TYPE.normalized)}/m-1/nope/1`),
    );
    assertEquals(response?.status, 404);
  });
});

Deno.test("DataPlane: artifact bytes are held to the dispatch's behavior type (swamp-club#3528)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const otherBytes = "other-behavior-bytes";
    h.stored.set("other/behavior/m-2/out-main", {
      content: new TextEncoder().encode(otherBytes),
      data: { id: "data-2", name: "out-main" },
      version: 1,
    });
    h.stored.set(`${MODEL_TYPE.normalized}/m-1/out-main`, {
      content: new TextEncoder().encode("own-bytes"),
      data: { id: "data-1", name: "out-main" },
      version: 1,
    });

    // Another behavior type's bytes are refused before the lookup: no ETag,
    // none of the bytes, and the phrase getData uses for the same refusal.
    const otherPath = `/data/${
      encodeURIComponent("other/behavior")
    }/m-2/out-main/1`;
    const refused = await h.plane.handle(request(otherPath));
    assertEquals(refused?.status, 403);
    assertEquals(refused?.headers.get("etag"), null);
    const body = await refused!.text();
    assertStringIncludes(
      body,
      "Behavior type 'other/behavior' is outside the active dispatch scope",
    );
    assertEquals(body.includes(otherBytes), false);

    // The ETag branch sits behind the same check: a conditional probe with
    // the record's own ETag is refused, never answered 304.
    const probed = await h.plane.handle(
      request(otherPath, { headers: { "if-none-match": '"data-2-v1"' } }),
    );
    assertEquals(probed?.status, 403);
    await probed?.body?.cancel();

    // The comparison is on the ModelType normalized form: a spelling it
    // folds reads as the dispatch's own type...
    const folded = await h.plane.handle(
      request(
        `/data/${encodeURIComponent("SWAMP::Data-Plane-Test")}/m-1/out-main/1`,
      ),
    );
    assertEquals(folded?.status, 200);
    assertEquals(await folded?.text(), "own-bytes");

    // ...while the @ user-namespace prefix it keeps names another type.
    const namespaced = await h.plane.handle(
      request(
        `/data/${encodeURIComponent("@swamp/data-plane-test")}/m-1/out-main/1`,
      ),
    );
    assertEquals(namespaced?.status, 403);
    await namespaced?.body?.cancel();
  });
});

Deno.test("DataPlane: an artifact read with no resolvable dispatch is refused (swamp-club#3528)", async () => {
  await withHarness(async (h) => {
    h.stored.set(`${MODEL_TYPE.normalized}/m-1/out-main`, {
      content: new TextEncoder().encode("own-bytes"),
      data: { id: "data-1", name: "out-main" },
      version: 1,
    });
    const path = `/data/${
      encodeURIComponent(MODEL_TYPE.normalized)
    }/m-1/out-main/1`;

    const none = await h.plane.handle(request(path));
    assertEquals(none?.status, 400);
    assertStringIncludes(await none!.text(), "no active dispatch");

    // Several dispatches under a worker-level credential: the server cannot
    // tell which one the read belongs to.
    h.dispatches.register(activeDispatch());
    h.dispatches.register({
      ...activeDispatch(),
      dispatchId: "d-2",
      leaseId: "l-2",
    });
    const ambiguous = await h.plane.handle(request(path));
    assertEquals(ambiguous?.status, 400);
    assertStringIncludes(
      await ambiguous!.text(),
      "dispatch credential required",
    );
  });
});

Deno.test("DataPlane: control-plane record bytes read as missing, in any spelling (swamp-club#3129)", async () => {
  await withHarness(async (h) => {
    h.stored.set("@swamp/grant/m-g/grant", {
      content: new TextEncoder().encode("grant-bytes"),
      data: { id: "data-g", name: "grant" },
      version: 1,
    });
    h.dispatches.register(activeDispatch());
    for (const type of ["@swamp/grant", "swamp/grant", "@@swamp/grant"]) {
      const response = await h.plane.handle(
        request(`/data/${encodeURIComponent(type)}/m-g/grant/1`),
      );
      assertEquals(response?.status, 404, type);
      assertStringIncludes(await response!.text(), "No data 'grant' version 1");
      assertEquals(response?.headers.get("etag"), null);
    }
  });
});

Deno.test("DataPlane: a fleet-probe dispatch reads its own records, but no other control-plane type", async () => {
  await withHarness(async (h) => {
    h.stored.set("swamp/fleet-probe/m-p/probe-result", {
      content: new TextEncoder().encode("probe-bytes"),
      data: { id: "data-p", name: "probe-result" },
      version: 1,
    });
    h.stored.set("@swamp/grant/m-g/grant", {
      content: new TextEncoder().encode("grant-bytes"),
      data: { id: "data-g", name: "grant" },
      version: 1,
    });
    h.dispatches.register({
      ...activeDispatch(),
      modelType: ModelType.create("swamp/fleet-probe"),
      modelId: "m-p",
    });
    const probe = await h.plane.handle(
      request(
        `/data/${encodeURIComponent("swamp/fleet-probe")}/m-p/probe-result/1`,
      ),
    );
    assertEquals(probe?.status, 200);
    assertEquals(await probe?.text(), "probe-bytes");
    const grant = await h.plane.handle(
      request(`/data/${encodeURIComponent("@swamp/grant")}/m-g/grant/1`),
    );
    assertEquals(grant?.status, 404);
    await grant?.body?.cancel();
  });
});

Deno.test("DataPlane: without a dispatch, fleet-probe records read as missing", async () => {
  await withHarness(async (h) => {
    h.stored.set("swamp/fleet-probe/m-p/probe-result", {
      content: new TextEncoder().encode("probe-bytes"),
      data: { id: "data-p", name: "probe-result" },
      version: 1,
    });
    const response = await h.plane.handle(
      request(
        `/data/${encodeURIComponent("swamp/fleet-probe")}/m-p/probe-result/1`,
      ),
    );
    assertEquals(response?.status, 404);
    await response?.body?.cancel();
  });
});

Deno.test("DataPlane: writes without an active dispatch are refused", async () => {
  await withHarness(async (h) => {
    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(response?.status, 400);
    assertStringIncludes(await response!.text(), "lease-scoped");
  });
});

Deno.test("DataPlane: a worker cannot choose the creator of a dispatched grant", async () => {
  await withHarness(async (h) => {
    h.dispatches.register({
      ...activeDispatch(),
      modelDef: grantModel,
      modelType: grantModel.type,
      methodName: "create",
      initiatedBy: "user:caller",
      tagOverrides: { initiatedBy: "user:other" },
    });
    const response = await h.plane.handle(request("/data/resource", {
      method: "POST",
      body: JSON.stringify({
        specName: "grant",
        name: "grant-main",
        data: {
          id: crypto.randomUUID(),
          subject: { kind: "user", name: "probe" },
          effect: "allow",
          actions: ["read"],
          resource: { kind: "model", pattern: "*" },
          state: "active",
          source: "method",
          createdBy: { kind: "user", id: "local" },
          createdAt: new Date().toISOString(),
        },
      }),
    }));
    assertEquals(response?.status, 200);
    const entry = h.stored.get(`${grantModel.type.normalized}/m-1/grant-main`)!;
    const saved = JSON.parse(new TextDecoder().decode(entry.content));
    assertEquals(saved.createdBy, { kind: "user", id: "caller" });
  });
});

Deno.test("DataPlane: resource writes flow through declared-spec enforcement", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    const ok = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(ok?.status, 200);
    const handle = await ok!.json();
    assertEquals(handle.specName, "result");
    assertEquals(handle.version, 1);
    assertEquals(h.firstWrites, ["d-1"]);

    const undeclared = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "sneaky",
          name: "x",
          data: {},
        }),
      }),
    );
    assertEquals(undeclared?.status, 400);
    assertStringIncludes(
      await undeclared!.text(),
      "Undeclared resource spec",
    );
    assertEquals(h.firstWrites, ["d-1"]);
  });
});

Deno.test("DataPlane: resource write overrides from a worker land on the saved record (swamp-club#3574)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register({
      ...activeDispatch(),
      tagOverrides: { workflow: "wf" },
    });

    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
          overrides: {
            lifetime: "7d",
            garbageCollection: 3,
            // method tags rank below the auto-injected and workflow tags, as
            // for a local write; specName is reserved, so it is refused rather
            // than outranked
            tags: {
              provider: "claude",
              modelName: "forged",
              workflow: "forged",
            },
          },
        }),
      }),
    );
    assertEquals(response?.status, 200);
    await response?.body?.cancel();

    const saved = h.stored.get(`${MODEL_TYPE.normalized}/m-1/result`)!.saved!;
    assertEquals(saved.lifetime, "7d");
    assertEquals(saved.garbageCollection, 3);
    assertEquals(saved.tags.provider, "claude");
    assertEquals(saved.tags.specName, "result");
    assertEquals(saved.tags.modelName, "test-def");
    assertEquals(saved.tags.workflow, "wf");
  });
});

Deno.test("DataPlane: a worker write keeps the behavior's modelName over one from the workflow's tags or --tag", async () => {
  await withHarness(async (h) => {
    h.dispatches.register({
      ...activeDispatch(),
      tagOverrides: { workflow: "wf", modelName: "forged-workflow" },
      runtimeTags: { modelName: "forged-runtime" },
    });

    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(response?.status, 200);
    await response?.body?.cancel();

    const saved = h.stored.get(`${MODEL_TYPE.normalized}/m-1/result`)!.saved!;
    assertEquals(saved.tags.modelName, "test-def");
    assertEquals(saved.tags.workflow, "wf");
  });
});

Deno.test("DataPlane: a worker can mark the resource it writes as deleted", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
          overrides: { lifecycle: "deleted" },
        }),
      }),
    );
    assertEquals(response?.status, 200);
    await response?.body?.cancel();
    const saved = h.stored.get(`${MODEL_TYPE.normalized}/m-1/result`)!.saved!;
    assertEquals(saved.isDeleted, true);
  });
});

Deno.test("DataPlane: a resource write without overrides keeps the spec defaults", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(response?.status, 200);
    await response?.body?.cancel();

    const saved = h.stored.get(`${MODEL_TYPE.normalized}/m-1/result`)!.saved!;
    assertEquals(saved.lifetime, "infinite");
    assertEquals(saved.garbageCollection, 5);
    assertEquals(saved.tags.provider, undefined);
  });
});

Deno.test("DataPlane: malformed resource overrides are refused before anything is written", async () => {
  for (
    const [overrides, field] of [
      [{ tags: { exitCode: 0 } }, "overrides.tags.exitCode"],
      [
        {
          tags: Object.fromEntries(
            Array.from({ length: 100_000 }, (_, i) => [`k${i}`, 0]),
          ),
        },
        "overrides.tags: Too many entries",
      ],
      [{ lifetime: "forever" }, "overrides.lifetime"],
      [{ lifecycle: "active" }, "overrides.lifecycle"],
      [{ garbageCollection: -1 }, "overrides.garbageCollection"],
      ["7d", "overrides"],
    ] as const
  ) {
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());
      const response = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          body: JSON.stringify({
            specName: "result",
            name: "result",
            data: { value: "x" },
            overrides,
          }),
        }),
      );
      assertEquals(response?.status, 400);
      assertStringIncludes(await response!.text(), `Invalid ${field}`);
      assertEquals(h.stored.size, 0);
      assertEquals(h.firstWrites, []);
    });
  }
});

Deno.test("DataPlane: a resource write whose body is past resourceSize.maxBytes is refused before it is parsed", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const body = JSON.stringify({
      specName: "result",
      name: "result",
      data: { value: "x".repeat(200 * 1024) },
    });
    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body,
        headers: { "content-length": String(body.length) },
      }),
    );
    assertEquals(response?.status, 413);
    const text = await response!.text();
    assertStringIncludes(text, "Refused a resource write from ");
    assertStringIncludes(text, "past resourceSize.maxBytes of 1.0 KiB");
    assertStringIncludes(text, "Write less per resource");
    assertEquals(h.stored.size, 0);
  }, {
    sizePolicy: ResourceSizePolicy.create({ warnBytes: 10, maxBytes: 1024 }),
  });
});

Deno.test("DataPlane: a resource write past resourceSize.maxBytes but within the body allowance is refused by the writer", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const body = JSON.stringify({
      specName: "result",
      name: "result",
      data: { value: "x".repeat(2048) },
    });
    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body,
        headers: { "content-length": String(body.length) },
      }),
    );
    assertEquals(h.stored.size, 0);
    assertStringIncludes(await response!.text(), "Refused to write");
  }, {
    sizePolicy: ResourceSizePolicy.create({ warnBytes: 10, maxBytes: 1024 }),
  });
});

Deno.test("DataPlane: file writer overrides sent at open land on the saved file (swamp-club#3574)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({
          specName: "log",
          name: "log",
          overrides: {
            contentType: "application/x-ndjson",
            lifetime: "1h",
            garbageCollection: "2d",
            tags: { probe: "file" },
          },
        }),
      }),
    );
    assertEquals(open?.status, 200);
    const { writerId } = await open!.json();

    const content = await h.plane.handle(
      request(`/data/writers/${writerId}/content`, {
        method: "POST",
        body: "streamed payload",
      }),
    );
    assertEquals(content?.status, 200);
    await content?.body?.cancel();

    const saved = h.stored.get(`${MODEL_TYPE.normalized}/m-1/log`)!.saved!;
    assertEquals(saved.contentType, "application/x-ndjson");
    assertEquals(saved.lifetime, "1h");
    assertEquals(saved.garbageCollection, "2d");
    assertEquals(saved.tags.probe, "file");
    assertEquals(saved.tags.specName, "log");
  });
});

Deno.test("DataPlane: malformed file writer overrides are refused and open no writer", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({
          specName: "log",
          name: "log",
          overrides: { contentType: 5 },
        }),
      }),
    );
    assertEquals(open?.status, 400);
    assertStringIncludes(await open!.text(), "Invalid overrides.contentType");
    assertEquals(h.plane.openWriterCount, 0);
  });
});

Deno.test("DataPlane: a refused file writer open is a 400 naming the reason, and opens nothing (swamp-club#3635)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    for (
      const [body, reason] of [
        [
          {
            specName: "log",
            name: "log",
            overrides: { tags: { "_swamp.sensitiveFields": "*" } },
          },
          "Tag '_swamp.sensitiveFields' from the write overrides of file spec 'log'",
        ],
        [{ specName: "sneaky", name: "x" }, "Undeclared file spec 'sneaky'"],
      ] as const
    ) {
      const open = await h.plane.handle(
        request("/data/writers", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
      assertEquals(open?.status, 400);
      assertStringIncludes(await open!.text(), reason);
    }
    assertEquals(h.plane.openWriterCount, 0);
    assertEquals(h.stored.size, 0);
  });
});

Deno.test("DataPlane: a reserved tag in a resource write is a 400 and saves nothing (swamp-club#3635, swamp-club#3684)", async () => {
  for (const key of ["_swamp.sensitiveFields", "specName"]) {
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());

      const refused = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          body: JSON.stringify({
            specName: "result",
            name: "result",
            data: { value: "x" },
            overrides: { tags: { [key]: "*" } },
          }),
        }),
      );
      assertEquals(refused?.status, 400, key);
      assertStringIncludes(
        await refused!.text(),
        `Tag '${key}' from the write overrides of resource spec 'result'`,
      );
      assertEquals(h.stored.size, 0, key);
    });
  }
});

Deno.test("DataPlane: file writer session — open, durable lines, finalize", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "log" }),
      }),
    );
    assertEquals(open?.status, 200);
    const { writerId } = await open!.json();
    assertEquals(h.plane.openWriterCount, 1);

    const lineOne = await h.plane.handle(
      request(`/data/writers/${writerId}/line`, {
        method: "POST",
        body: "first line",
      }),
    );
    assertEquals(lineOne?.status, 200);
    assertEquals(h.firstWrites, ["d-1"]);

    const lineTwo = await h.plane.handle(
      request(`/data/writers/${writerId}/line`, {
        method: "POST",
        body: "second line",
      }),
    );
    assertEquals(lineTwo?.status, 200);

    const finalize = await h.plane.handle(
      request(`/data/writers/${writerId}/finalize`, { method: "POST" }),
    );
    assertEquals(finalize?.status, 200);
    const handle = await finalize!.json();
    assertEquals(handle.kind, "file");
    assertEquals(h.plane.openWriterCount, 0);

    const key = `${MODEL_TYPE.normalized}/m-1/${handle.name}`;
    const storedText = new TextDecoder().decode(h.stored.get(key)!.content);
    assertEquals(storedText, "first line\nsecond line\n");
  });
});

Deno.test("DataPlane: file writer content streams the body and finalizes", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "log" }),
      }),
    );
    const { writerId } = await open!.json();

    const content = await h.plane.handle(
      request(`/data/writers/${writerId}/content`, {
        method: "POST",
        body: "streamed payload",
      }),
    );
    assertEquals(content?.status, 200);
    const handle = await content!.json();
    assertEquals(handle.size > 0, true);
    assertEquals(h.plane.openWriterCount, 0);
  });
});

Deno.test("DataPlane: writer sessions are scoped to their dispatch and worker", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "log" }),
      }),
    );
    const { writerId } = await open!.json();

    await h.plane.releaseDispatch("d-1");
    assertEquals(h.plane.openWriterCount, 0);
    const late = await h.plane.handle(
      request(`/data/writers/${writerId}/line`, {
        method: "POST",
        body: "too late",
      }),
    );
    assertEquals(late?.status, 404);
  });
});

Deno.test("DataPlane: bundles serve by fingerprint with immutable caching", async () => {
  await withHarness(async (h) => {
    h.bundles.register("fp-abc", { js: "export const x = 1;" });
    const response = await h.plane.handle(request("/bundle/fp-abc"));
    assertEquals(response?.status, 200);
    assertEquals(await response?.text(), "export const x = 1;");
    assertEquals(
      response?.headers.get("cache-control"),
      "immutable, max-age=31536000",
    );

    const missing = await h.plane.handle(request("/bundle/fp-unknown"));
    assertEquals(missing?.status, 404);
  });
});

Deno.test("DataPlane: co-located assets serve from the bundle root only", async () => {
  await withHarness(async (h) => {
    const assetsRoot = join(h.tempDir, "assets");
    await Deno.mkdir(join(assetsRoot, "templates"), { recursive: true });
    await Deno.writeTextFile(
      join(assetsRoot, "templates", "report.html"),
      "<html>",
    );
    h.bundles.register("fp-with-files", {
      js: "export {};",
      filesRoot: assetsRoot,
      additionalFiles: ["templates/report.html"],
    });

    const asset = await h.plane.handle(
      request("/bundle/fp-with-files/file/templates/report.html"),
    );
    assertEquals(asset?.status, 200);
    assertEquals(await asset?.text(), "<html>");

    const traversal = await h.plane.handle(
      request("/bundle/fp-with-files/file/..%2F..%2Fetc%2Fpasswd"),
    );
    assertEquals(traversal?.status, 400);

    const missing = await h.plane.handle(
      request("/bundle/fp-with-files/file/templates/nope.html"),
    );
    assertEquals(missing?.status, 404);
  });
});

Deno.test("DataPlane: DELETE /data/resource deletes resource and returns 204", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    const resp = await h.plane.handle(
      request("/data/resource", {
        method: "DELETE",
        body: JSON.stringify({ name: "stale-data" }),
        headers: { "content-type": "application/json" },
      }),
    );
    assertEquals(resp?.status, 204);
    assertEquals(h.firstWrites, ["d-1"]);
  });
});

Deno.test("DataPlane: DELETE /data/resource rejects missing name", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());

    const resp = await h.plane.handle(
      request("/data/resource", {
        method: "DELETE",
        body: JSON.stringify({}),
        headers: { "content-type": "application/json" },
      }),
    );
    assertEquals(resp?.status, 400);
  });
});

Deno.test("DataPlane: DELETE /data/resource requires active dispatch", async () => {
  await withHarness(async (h) => {
    const resp = await h.plane.handle(
      request("/data/resource", {
        method: "DELETE",
        body: JSON.stringify({ name: "data" }),
        headers: { "content-type": "application/json" },
      }),
    );
    assertEquals(resp?.status, 400);
  });
});

Deno.test("DataPlane: /bundle/{fp}/files lists only declared additionalFiles", async () => {
  await withHarness(async ({ plane, bundles }) => {
    const tempDir = await Deno.makeTempDir({ prefix: "bundle-declared-test" });
    try {
      await Deno.writeTextFile(join(tempDir, "declared.txt"), "ok");
      await Deno.writeTextFile(join(tempDir, "undeclared.txt"), "secret");
      await Deno.writeTextFile(join(tempDir, ".env"), "KEY=val");
      await Deno.mkdir(join(tempDir, ".git"), { recursive: true });
      await Deno.writeTextFile(join(tempDir, ".git", "config"), "repo");
      bundles.register("fp-decl", {
        js: "export {};",
        filesRoot: tempDir,
        additionalFiles: ["declared.txt"],
      });
      const resp = await plane.handle(request("/bundle/fp-decl/files"));
      const body = await resp!.json();
      assertEquals(body.files, ["declared.txt"]);
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("DataPlane: /bundle/{fp}/files returns empty when no additionalFiles declared", async () => {
  await withHarness(async ({ plane, bundles }) => {
    const tempDir = await Deno.makeTempDir({ prefix: "bundle-empty-test" });
    try {
      await Deno.writeTextFile(join(tempDir, "file.txt"), "content");
      bundles.register("fp-empty", {
        js: "export {};",
        filesRoot: tempDir,
      });
      const resp = await plane.handle(request("/bundle/fp-empty/files"));
      const body = await resp!.json();
      assertEquals(body.files, []);
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("DataPlane: /bundle/{fp}/files skips declared files missing on disk", async () => {
  await withHarness(async ({ plane, bundles }) => {
    const tempDir = await Deno.makeTempDir({ prefix: "bundle-missing-test" });
    try {
      await Deno.writeTextFile(join(tempDir, "exists.txt"), "ok");
      bundles.register("fp-miss", {
        js: "export {};",
        filesRoot: tempDir,
        additionalFiles: ["exists.txt", "gone.txt"],
      });
      const resp = await plane.handle(request("/bundle/fp-miss/files"));
      const body = await resp!.json();
      assertEquals(body.files, ["exists.txt"]);
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("DataPlane: an asset changed after its fingerprint was taken is refused, without its path (swamp-club#3594)", async () => {
  await withHarness(async (h) => {
    const assetsRoot = join(h.tempDir, "assets");
    await Deno.mkdir(assetsRoot, { recursive: true });
    const asset = join(assetsRoot, "a.txt");
    await Deno.writeTextFile(asset, "v1");
    h.bundles.register("fp-pinned", {
      js: "export {};",
      filesRoot: assetsRoot,
      additionalFiles: ["a.txt"],
      assetHashes: new Map([
        ["a.txt", await hashAssetBytes(new TextEncoder().encode("v1"))],
      ]),
    });

    const served = await h.plane.handle(
      request("/bundle/fp-pinned/file/a.txt"),
    );
    assertEquals(served?.status, 200);
    assertEquals(await served?.text(), "v1");

    await Deno.writeTextFile(asset, "v2");
    const refused = await h.plane.handle(
      request("/bundle/fp-pinned/file/a.txt"),
    );
    assertEquals(refused?.status, 409);
    const body = await refused!.text();
    assertStringIncludes(body, "a.txt");
    assertEquals(body.includes(assetsRoot), false);
  });
});

Deno.test("DataPlane: /bundle/{fp}/files lists only the assets the fingerprint hashed (swamp-club#3594)", async () => {
  await withHarness(async (h) => {
    const assetsRoot = join(h.tempDir, "assets");
    await Deno.mkdir(assetsRoot, { recursive: true });
    await Deno.writeTextFile(join(assetsRoot, "hashed.txt"), "x");
    // Absent when the fingerprint was taken, present now.
    await Deno.writeTextFile(join(assetsRoot, "late.txt"), "y");
    h.bundles.register("fp-listed", {
      js: "export {};",
      filesRoot: assetsRoot,
      additionalFiles: ["hashed.txt", "late.txt"],
      assetHashes: new Map([
        ["hashed.txt", await hashAssetBytes(new TextEncoder().encode("x"))],
      ]),
    });

    const resp = await h.plane.handle(request("/bundle/fp-listed/files"));
    assertEquals((await resp!.json()).files, ["hashed.txt"]);
  });
});

Deno.test("DataPlane: /bundle/{fp}/file rejects undeclared file access", async () => {
  await withHarness(async ({ plane, bundles }) => {
    const tempDir = await Deno.makeTempDir({ prefix: "bundle-reject-test" });
    try {
      await Deno.writeTextFile(join(tempDir, "declared.txt"), "ok");
      await Deno.writeTextFile(join(tempDir, ".env"), "SECRET=val");
      bundles.register("fp-reject", {
        js: "export {};",
        filesRoot: tempDir,
        additionalFiles: ["declared.txt"],
      });
      const allowed = await plane.handle(
        request("/bundle/fp-reject/file/declared.txt"),
      );
      assertEquals(allowed?.status, 200);
      assertEquals(await allowed?.text(), "ok");

      const denied = await plane.handle(
        request("/bundle/fp-reject/file/.env"),
      );
      assertEquals(denied?.status, 404);
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    }
  });
});

Deno.test("DataPlane: a binaries asset is listed as executable and served byte for byte", async () => {
  await withHarness(async (h) => {
    const assetsRoot = join(h.tempDir, "assets");
    await Deno.mkdir(join(assetsRoot, "layouts"), { recursive: true });
    const svg = new Uint8Array([0x3c, 0xff, 0xfe, 0x00]);
    await Deno.writeTextFile(join(assetsRoot, "layouts", "swamp.json"), "{}");
    await Deno.writeFile(join(assetsRoot, "layouts", "swamp.svg"), svg);
    h.bundles.register("fp-bin", {
      js: "export {};",
      filesRoot: assetsRoot,
      additionalFiles: ["layouts/swamp.json"],
      binaries: ["layouts/swamp.svg"],
      assetHashes: new Map([
        [
          "layouts/swamp.json",
          await hashAssetBytes(new TextEncoder().encode("{}")),
        ],
        ["layouts/swamp.svg", await hashAssetBytes(svg)],
      ]),
    });

    const list = await h.plane.handle(request("/bundle/fp-bin/files"));
    assertEquals(await list!.json(), {
      files: ["layouts/swamp.json", "layouts/swamp.svg"],
      executables: ["layouts/swamp.svg"],
      withheld: [],
    });
    const file = await h.plane.handle(
      request("/bundle/fp-bin/file/layouts/swamp.svg"),
    );
    assertEquals(file?.status, 200);
    assertEquals(new Uint8Array(await file!.arrayBuffer()), svg);
  });
});

Deno.test("DataPlane: an undeclared asset is refused naming both manifest fields, and a declared one the fingerprint did not hash is not shipped", async () => {
  await withHarness(async (h) => {
    const assetsRoot = join(h.tempDir, "assets");
    await Deno.mkdir(assetsRoot, { recursive: true });
    await Deno.writeTextFile(join(assetsRoot, "refused"), "x");
    await Deno.writeTextFile(join(assetsRoot, "undeclared"), "x");
    h.bundles.register("fp-refused", {
      js: "export {};",
      filesRoot: assetsRoot,
      binaries: ["refused"],
      assetHashes: new Map(),
    });

    const undeclared = await h.plane.handle(
      request("/bundle/fp-refused/file/undeclared"),
    );
    assertEquals(undeclared?.status, 404);
    assertEquals(
      (await undeclared!.json()).error,
      "Asset not declared in manifest additionalFiles or binaries",
    );
    const refused = await h.plane.handle(
      request("/bundle/fp-refused/file/refused"),
    );
    assertEquals(refused?.status, 404);
    assertEquals(
      (await refused!.json()).error,
      "Asset not shipped with this bundle",
    );
  });
});

Deno.test("DataPlane: per-dispatch redactor scrubs secrets from written resources", async () => {
  await withHarness(async (h) => {
    const { SecretRedactor } = await import(
      "../domain/secrets/secret_redactor.ts"
    );
    const redactor = new SecretRedactor();
    redactor.addSecret("top-secret-value");
    const d = activeDispatch();
    d.redactor = redactor;
    h.dispatches.register(d);

    const resp = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "output: top-secret-value" },
        }),
      }),
    );
    assertEquals(resp?.status, 200);

    const key = `${MODEL_TYPE.normalized}/m-1/result`;
    const entry = h.stored.get(key);
    const content = JSON.parse(new TextDecoder().decode(entry!.content!));
    assertEquals(content.value, "output: ***");
  });
});

Deno.test("DataPlane: a stored vault value is kept as written, and warned about on the first write of its spec only", async () => {
  await withHarness(async (h) => {
    const { SecretRedactor } = await import(
      "../domain/secrets/secret_redactor.ts"
    );
    const d = activeDispatch();
    d.redactor = new SecretRedactor();
    d.redactor.addShownSecret("us-east-1");
    h.dispatches.register(d);
    const write = async () => {
      const resp = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          body: JSON.stringify({
            specName: "result",
            name: "result",
            data: { value: "in us-east-1" },
          }),
        }),
      );
      assertEquals(resp?.status, 200);
      return (await resp!.json()).vaultValueWarnings;
    };

    const [warning] = await write();
    assertStringIncludes(warning, "unmasked, in value.");
    assertEquals(warning.includes("us-east-1"), false);
    assertEquals(await write(), undefined);

    const entry = h.stored.get(`${MODEL_TYPE.normalized}/m-1/result`);
    const content = JSON.parse(new TextDecoder().decode(entry!.content!));
    assertEquals(content.value, "in us-east-1");
  });
});

Deno.test("DataPlane: dataOutputOverrides on dispatch override resource lifetime", async () => {
  const ephemeralModelDef: ModelDefinition = {
    type: MODEL_TYPE,
    version: "2026.06.09.1",
    resources: {
      "statusResult": {
        description: "ephemeral output",
        schema: z.object({ clean: z.boolean() }),
        lifetime: "ephemeral",
        garbageCollection: 5,
      },
    },
    methods: {},
  };
  for (const lifetime of ["ephemeral", "infinite"] as const) {
    await withHarness(async (h) => {
      const d: ActiveDispatch = {
        workerName: "w1",
        dispatchId: "d-1",
        leaseId: "l-1",
        modelDef: ephemeralModelDef,
        modelType: MODEL_TYPE,
        modelId: "m-1",
        methodName: "status",
        definitionName: "test-def",
        definitionTags: {},
        dataOutputOverrides: [
          { specName: "statusResult", lifetime },
        ],
      };
      h.dispatches.register(d);

      const resp = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          body: JSON.stringify({
            specName: "statusResult",
            name: "status",
            data: { clean: true },
          }),
        }),
      );
      assertEquals(resp?.status, 200);

      const key = `${MODEL_TYPE.normalized}/m-1/status`;
      const entry = h.stored.get(key);
      assertEquals(entry?.lifetime, lifetime);
      assertEquals(
        (await h.plane.writtenVersions("d-1", 1000)).length,
        lifetime === "ephemeral" ? 0 : 1,
      );
    });
  }
});

Deno.test("DataPlane: a dispatch's run repository keeps ephemeral writes out of persistent storage", async () => {
  const mixedModelDef: ModelDefinition = {
    type: MODEL_TYPE,
    version: "2026.06.09.1",
    resources: {
      "transient": {
        description: "ephemeral output",
        schema: z.object({ clean: z.boolean() }),
        lifetime: "ephemeral",
        garbageCollection: 5,
      },
      "durable": {
        description: "durable output",
        schema: z.object({ clean: z.boolean() }),
        lifetime: "infinite",
        garbageCollection: 5,
      },
    },
    methods: {},
  };
  await withHarness(async (h) => {
    const ephemeral = createEphemeralStore(h.repo.namespace);
    try {
      h.dispatches.register({
        workerName: "w1",
        dispatchId: "d-1",
        leaseId: "l-1",
        modelDef: mixedModelDef,
        modelType: MODEL_TYPE,
        modelId: "m-1",
        methodName: "status",
        definitionName: "test-def",
        definitionTags: {},
        dataRepo: new CompositeUnifiedDataRepository(h.repo, ephemeral.repo),
      });

      for (const specName of ["transient", "durable"]) {
        const resp = await h.plane.handle(
          request("/data/resource", {
            method: "POST",
            body: JSON.stringify({
              specName,
              name: specName,
              data: { clean: true },
            }),
          }),
        );
        assertEquals(resp?.status, 200);
      }

      assertEquals(
        h.stored.has(`${MODEL_TYPE.normalized}/m-1/transient`),
        false,
      );
      assert(h.stored.has(`${MODEL_TYPE.normalized}/m-1/durable`));
      const transient = await ephemeral.repo.findByName(
        MODEL_TYPE,
        "m-1",
        "transient",
      );
      assertEquals(transient?.lifetime, "ephemeral");
      assertEquals(
        (await h.plane.writtenVersions("d-1", 1000)).map((v) => v.dataName),
        ["durable"],
      );
    } finally {
      ephemeral.dispose();
    }
  });
});

Deno.test("DataPlane: tagOverrides on dispatch are applied to written resources", async () => {
  await withHarness(async (h) => {
    const d: ActiveDispatch = {
      workerName: "w1",
      dispatchId: "d-1",
      leaseId: "l-1",
      modelDef: modelDef,
      modelType: MODEL_TYPE,
      modelId: "m-1",
      methodName: "run",
      definitionName: "test-def",
      definitionTags: {},
      tagOverrides: {
        workflow: "my-workflow",
        job: "my-job",
        step: "my-step",
      },
    };
    h.dispatches.register(d);

    const resp = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(resp?.status, 200);

    const handle = await resp!.json();
    assertEquals(handle.tags.workflow, "my-workflow");
    assertEquals(handle.tags.job, "my-job");
    assertEquals(handle.tags.step, "my-step");
  });
});

const DISPATCH_TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const DISPATCH_SPAN_ID = "b7ad6b7169203331";

Deno.test("DataPlane: authenticated return path nests under worker write and records persistence independently", async () => {
  await withHarness(async (h) => {
    h.dispatches.register({
      ...activeDispatch(),
      traceHeaders: {
        traceparent: `00-${DISPATCH_TRACE_ID}-${DISPATCH_SPAN_ID}-01`,
      },
    });
    await withCapturedSpans(async (spans) => {
      const workerSpanId = "b7ad6b7169203332";
      const response = await h.plane.handle(
        writeRequest({
          traceparent: `00-${DISPATCH_TRACE_ID}-${workerSpanId}-01`,
          "x-swamp-request-id": crypto.randomUUID(),
        }),
      );
      assertEquals(response?.status, 200);
      const server = findSpan(spans, "swamp.serve.data_plane");
      assertEquals(server.parentSpanId, workerSpanId);
      assertEquals(server.spanContext().traceId, DISPATCH_TRACE_ID);
      const persisted = findSpan(spans, "swamp.serve.data_plane.persist");
      assertEquals(persisted.attributes["swamp.commit.state"], "committed");
      assertEquals(persisted.attributes["swamp.response.delivery"], "unknown");
      assert(isChildOf(persisted, server));
    });
  });
});

function writeRequest(headers?: HeadersInit): Request {
  return request("/data/resource", {
    method: "POST",
    headers,
    body: JSON.stringify({
      specName: "result",
      name: "result",
      data: { value: "x" },
    }),
  });
}

Deno.test("DataPlane: a dispatch's write runs in the trace that dispatched it", async () => {
  await withHarness(async (h) => {
    h.dispatches.register({
      ...activeDispatch(),
      traceHeaders: {
        traceparent: `00-${DISPATCH_TRACE_ID}-${DISPATCH_SPAN_ID}-01`,
      },
    });
    await withCapturedSpans(async (spans) => {
      // The request arrives inside its own root SERVER span, as
      // traceHttpRequests wraps it; a worker-sent traceparent is ignored.
      const response = await withServerSpan(
        "POST /data/*",
        {},
        async () =>
          (await h.plane.handle(writeRequest({
            traceparent:
              "00-11111111111111111111111111111111-2222222222222222-01",
          })))!,
      );
      assertEquals(response.status, 200);

      const span = findSpan(spans, "swamp.serve.data_plane");
      assertEquals(span.spanContext().traceId, DISPATCH_TRACE_ID);
      assertEquals(span.parentSpanId, DISPATCH_SPAN_ID);
      assertEquals(
        span.attributes["swamp.data_plane.operation"],
        "write_resource",
      );
      assertEquals(span.attributes["http.response.status_code"], 200);
    });
  });
});

Deno.test("DataPlane: without dispatch trace headers the work nests under the request span", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    await withCapturedSpans(async (spans) => {
      await withServerSpan(
        "POST /data/*",
        {},
        async () =>
          (await h.plane.handle(writeRequest({
            traceparent:
              "00-11111111111111111111111111111111-2222222222222222-01",
          })))!,
      );

      const span = findSpan(spans, "swamp.serve.data_plane");
      assert(isChildOf(span, findSpan(spans, "POST /data/*")));
    });
  });
});

Deno.test("DataPlane: a resource write splits its lease wait from its persistence in child spans (swamp-club#3755)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    await withCapturedSpans(async (spans) => {
      const first = await h.plane.handle(writeRequest());
      assertEquals(first?.status, 200);

      const request = findSpan(spans, "swamp.serve.data_plane");
      assert(
        isChildOf(
          findSpan(spans, "swamp.serve.data_plane.mark_writes"),
          request,
        ),
      );
      assert(
        isChildOf(findSpan(spans, "swamp.serve.data_plane.persist"), request),
      );

      const second = await h.plane.handle(writeRequest());
      assertEquals(second?.status, 200);
      assertEquals(
        spans.filter((s) => s.name === "swamp.serve.data_plane.mark_writes")
          .length,
        1,
      );
      assertEquals(
        spans.filter((s) => s.name === "swamp.serve.data_plane.persist")
          .length,
        2,
      );
    });
  });
});

Deno.test("dataPlaneOperation: names operations from the route shape only", () => {
  assertEquals(dataPlaneOperation("GET", ["bundle", "fp"]), "fetch_bundle");
  assertEquals(
    dataPlaneOperation("GET", ["data", "t", "m", "n", "1"]),
    "read",
  );
  assertEquals(
    dataPlaneOperation("POST", ["data", "resource"]),
    "write_resource",
  );
  assertEquals(
    dataPlaneOperation("DELETE", ["data", "resource"]),
    "delete_resource",
  );
  assertEquals(dataPlaneOperation("POST", ["data", "writers"]), "open_writer");
  assertEquals(
    dataPlaneOperation("POST", ["data", "writers", "w-1", "finalize"]),
    "writer_finalize",
  );
  assertEquals(
    dataPlaneOperation("POST", ["data", "secrets"]),
    "load_secrets",
  );
  assertEquals(dataPlaneOperation("POST", ["data", "query"]), "query_data");
  assertEquals(
    dataPlaneOperation("POST", ["data", "outputs"]),
    "read_output_list",
  );
  assertEquals(dataPlaneOperation("PUT", ["data", "other"]), "unknown");
});

Deno.test("DataPlane: the secret load route takes no sole-dispatch fallback for a control credential", async () => {
  await withHarness(async (h) => {
    // The worker's only dispatch would answer any other data route.
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      request("/data/secrets", {
        method: "POST",
        body: JSON.stringify({
          references: [{ vaultName: "default", key: "k" }],
        }),
      }),
    );
    assertEquals(response?.status, 401);
    assertEquals(response?.headers.get("cache-control"), "no-store");
    await response?.body?.cancel();
  });
});

Deno.test("DataPlane: writes stage into a root unit over the repository context's hook (swamp-club#3056)", async () => {
  const marks: (string | undefined)[] = [];
  const reports: UnscopedChange[] = [];
  const dispose = useUnscopedChangeReporterForTesting((report) => {
    reports.push(report);
  });
  try {
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());
      const ok = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          body: JSON.stringify({
            specName: "result",
            name: "result",
            data: { value: "x" },
          }),
        }),
      );
      assertEquals(ok?.status, 200);
    }, {
      markDirty: (path) => {
        marks.push(path);
        return Promise.resolve();
      },
    });
  } finally {
    dispose();
  }
  assertEquals(reports, []);
  assertEquals(marks, ["result"]);
});

Deno.test("DataPlane: a dispatch's writes run in the dispatching run's vault scope (swamp-club#2676)", async () => {
  await withHarness(async (h) => {
    const access = RunVaultAccess.create({ allowedVaults: ["roomcontrol"] });
    h.dispatches.register({ ...activeDispatch(), vaultAccess: access });
    const response = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(response?.status, 200);
    assertEquals(h.scopesAtSave.length, 1);
    assertEquals(h.scopesAtSave[0]?.allowedVaults, new Set(["roomcontrol"]));
    assertEquals(currentVaultAccess(), undefined);
  });
});

Deno.test("DataPlane: writtenVersions reports the versions a dispatch's writes finalized, until the dispatch is released (swamp-club#3146)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const write = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(write?.status, 200);
    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "log" }),
      }),
    );
    const { writerId } = await open!.json();
    await h.plane.handle(
      request(`/data/writers/${writerId}/line`, {
        method: "POST",
        body: "a line",
      }),
    );
    const finalize = await h.plane.handle(
      request(`/data/writers/${writerId}/finalize`, { method: "POST" }),
    );
    assertEquals(finalize?.status, 200);

    const versions = await h.plane.writtenVersions("d-1", 1_000);
    assertEquals(
      versions.map((v) => [v.modelType, v.modelId, v.dataName, v.version]),
      [
        [MODEL_TYPE.normalized, "m-1", "result", 1],
        [MODEL_TYPE.normalized, "m-1", "log", 1],
      ],
    );
    // a publish lock tells each write from another clone's of the same number
    // by its data id
    assert(
      versions.every((v) => typeof v.dataId === "string" && v.dataId !== ""),
    );

    await h.plane.releaseDispatch("d-1");
    assertEquals(await h.plane.writtenVersions("d-1", 1_000), []);
  });
});

Deno.test("DataPlane: writtenVersions waits for a write still running before reporting (swamp-club#3146)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "log" }),
      }),
    );
    const { writerId } = await open!.json();
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const streaming = h.plane.handle(
      request(`/data/writers/${writerId}/content`, {
        method: "POST",
        body: body.readable,
      }),
    );
    // Once the writer consumes the first chunk the request is in flight,
    // and it stays so until its body ends.
    const writer = body.writable.getWriter();
    await writer.write(new TextEncoder().encode("payload"));
    const reported = h.plane.writtenVersions("d-1", 10_000);
    await writer.close();
    assertEquals((await streaming)?.status, 200);

    assertEquals((await reported).map((v) => v.dataName), ["log"]);
  });
});

async function writeFileOverPlane(h: Harness, name: string): Promise<void> {
  const open = await h.plane.handle(
    request("/data/writers", {
      method: "POST",
      body: JSON.stringify({ specName: "log", name }),
    }),
  );
  assertEquals(open?.status, 200);
  const { writerId } = await open!.json();
  const content = await h.plane.handle(
    request(`/data/writers/${writerId}/content`, {
      method: "POST",
      body: "file body",
    }),
  );
  assertEquals(content?.status, 200);
}

function writeResourceOverPlane(h: Harness, name: string) {
  return h.plane.handle(
    request("/data/resource", {
      method: "POST",
      body: JSON.stringify({
        specName: "result",
        name,
        data: { value: "resource" },
      }),
    }),
  );
}

Deno.test("DataPlane: a resource under a name the dispatch wrote as a file is a 400 and saves nothing", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    await writeFileOverPlane(h, "x");

    const clash = await writeResourceOverPlane(h, "x");
    assertEquals(clash?.status, 400);
    assertStringIncludes(
      await clash!.text(),
      "Duplicate data instance name 'x' (already written as file 'log' in this run)",
    );
    assertEquals(h.stored.get(`${MODEL_TYPE.normalized}/m-1/x`)?.version, 1);
  });
});

Deno.test("DataPlane: a file writer under a name the dispatch wrote as a resource is refused at open", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    assertEquals((await writeResourceOverPlane(h, "x"))?.status, 200);

    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "x" }),
      }),
    );
    assertEquals(open?.status, 400);
    assertStringIncludes(
      await open!.text(),
      "already written as resource 'result' in this run",
    );
    assertEquals(h.plane.openWriterCount, 0);
    assertEquals(h.stored.get(`${MODEL_TYPE.normalized}/m-1/x`)?.version, 1);
  });
});

Deno.test("DataPlane: a released dispatch's data names no longer clash", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    await writeFileOverPlane(h, "x");

    await h.plane.releaseDispatch("d-1");
    assertEquals((await writeResourceOverPlane(h, "x"))?.status, 200);
  });
});

Deno.test("DataPlane: a later dispatch writing a resource under a name an earlier one wrote as a file gets the repository's refusal as a 400 (swamp-club#4302)", async () => {
  await withHarness(async (h) => {
    let prior: Data | null = null;
    const allocate = h.repo.allocateVersion.bind(h.repo);
    h.repo.allocateVersion = ((...args: Parameters<typeof allocate>) => {
      prior = args[2];
      return allocate(...args);
    }) as typeof allocate;
    const save = h.repo.save.bind(h.repo);
    h.repo.save = ((...args: Parameters<typeof save>) => {
      assertKindContinues(prior, args[2], args[1]);
      return save(...args);
    }) as typeof save;

    h.dispatches.register(activeDispatch());
    await writeFileOverPlane(h, "x");
    await h.plane.releaseDispatch("d-1");

    const clash = await writeResourceOverPlane(h, "x");
    assertEquals(clash?.status, 400);
    assertStringIncludes(
      await clash!.text(),
      "Duplicate data instance name 'x' (version 1 was written as file 'log'",
    );
    assertEquals(h.stored.get(`${MODEL_TYPE.normalized}/m-1/x`)?.version, 1);
  });
});

Deno.test("DataPlane: a dispatch released while its write waits keeps no data name record", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    assertEquals((await writeResourceOverPlane(h, "x"))?.status, 200);

    h.dispatches.register(activeDispatch());
    const open = await h.plane.handle(
      request("/data/writers", {
        method: "POST",
        body: JSON.stringify({ specName: "log", name: "x" }),
      }),
    );
    assertEquals(open?.status, 200);
  }, {
    onVault: async ({ dispatches, plane }) => {
      dispatches.unregister("w1", "d-1");
      await plane.releaseDispatch("d-1");
    },
  });
});

function ndjsonLines(text: string): unknown[] {
  return text.split("\n").filter((line) => line.length > 0).map((line) =>
    JSON.parse(line)
  );
}

function postJson(path: string, body: unknown, credential?: string | null) {
  return request(path, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
    credential,
  });
}

Deno.test("DataPlane: /data/query streams each record then a count trailer", async () => {
  const records = [{ id: "a", n: 1 }, { id: "b", text: "line\nbreak" }];
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", {
        predicate: 'modelName == "x"',
        options: { loadAttributes: true },
      }),
    );
    assertEquals(response?.status, 200);
    assertEquals(
      response?.headers.get("content-type"),
      "application/x-ndjson",
    );
    assertEquals(ndjsonLines(await response!.text()), [
      { item: records[0] },
      { item: records[1] },
      { count: 2 },
    ]);
    assertEquals(h.workerReadCalls, [{
      verb: "queryData",
      workerName: "w1",
      params: {
        predicate: 'modelName == "x"',
        options: { loadAttributes: true },
        dispatchId: "d-1",
      },
    }]);
  }, { workerReads: { streamQueryData: () => pagesOf(records) } });
});

Deno.test("DataPlane: /data/query takes the dispatch from the credential, never the body", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", { predicate: "true", dispatchId: "d-other" }),
    );
    assertEquals(response?.status, 200);
    await response?.body?.cancel();
    assertEquals(
      (h.workerReadCalls[0].params as { dispatchId: string }).dispatchId,
      "d-1",
    );
  });
});

Deno.test("DataPlane: /data/query refuses a request without a session credential", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", { predicate: "true" }, null),
    );
    assertEquals(response?.status, 401);
    await response?.body?.cancel();
    assertEquals(h.workerReadCalls, []);
  });
});

Deno.test("DataPlane: /data/query refuses a worker with no active dispatch", async () => {
  await withHarness(async (h) => {
    const response = await h.plane.handle(
      postJson("/data/query", { predicate: "true" }),
    );
    assertEquals(response?.status, 400);
    assertStringIncludes(await response!.text(), "no active dispatch");
    assertEquals(h.workerReadCalls, []);
  });
});

Deno.test("DataPlane: /data/query refuses an oversize body before reading it all", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", {
        predicate: "p".repeat(MAX_WORKER_READ_BODY_BYTES + 1),
      }),
    );
    assertEquals(response?.status, 413);
    await response?.body?.cancel();
    assertEquals(h.workerReadCalls, []);
  });
});

Deno.test("DataPlane: /data/query refuses a body that is not JSON or not the query shape", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const notJson = await h.plane.handle(postJson("/data/query", "{nope"));
    assertEquals(notJson?.status, 400);
    assertStringIncludes(await notJson!.text(), "Invalid JSON body");
    const wrongShape = await h.plane.handle(
      postJson("/data/query", { predicate: 42 }),
    );
    assertEquals(wrongShape?.status, 400);
    assertStringIncludes(await wrongShape!.text(), "predicate");
    assertEquals(h.workerReadCalls, []);
  });
});

Deno.test("DataPlane: /data/query passes a capability refusal back sanitized", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const refused = await h.plane.handle(
      postJson("/data/query", { predicate: "true", options: { select: "x" } }),
    );
    assertEquals(refused?.status, 400);
    assertStringIncludes(
      await refused!.text(),
      "Select projections are not permitted from workers",
    );
  }, {
    workerReads: {
      streamQueryData: () =>
        refusedPages(
          new Error("Select projections are not permitted from workers"),
        ),
    },
  });
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const leaky = await h.plane.handle(
      postJson("/data/query", { predicate: "true" }),
    );
    assertEquals(leaky?.status, 400);
    const text = await leaky!.text();
    assertStringIncludes(text, "internal error");
    assert(!text.includes("/home/"));
  }, {
    workerReads: {
      streamQueryData: () =>
        refusedPages(new Error("ENOENT: /home/someone/.swamp/data/x")),
    },
  });
});

Deno.test("DataPlane: /data/outputs streams a list read with a count trailer", async () => {
  const outputs = [{ id: "o1" }, { id: "o2" }, { id: "o3" }];
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/outputs", {
        modelType: MODEL_TYPE.normalized,
        definitionId: "def-1",
      }),
    );
    assertEquals(response?.status, 200);
    assertEquals(ndjsonLines(await response!.text()), [
      ...outputs.map((item) => ({ item })),
      { count: 3 },
    ]);
    assertEquals(h.workerReadCalls, [{
      verb: "readOutput",
      workerName: "w1",
      params: {
        modelType: MODEL_TYPE.normalized,
        definitionId: "def-1",
        dispatchId: "d-1",
      },
    }]);
  }, {
    workerReads: { streamOutputList: () => pagesOf(outputs) },
  });
});

Deno.test("DataPlane: /data/outputs answers an empty list when the verb hides the type", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/outputs", { modelType: "swamp/worker" }),
    );
    assertEquals(response?.status, 200);
    assertEquals(ndjsonLines(await response!.text()), [{ count: 0 }]);
  });
});

Deno.test("DataPlane: /data/outputs refuses the single-record read shapes", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    for (
      const body of [
        { modelType: "t", methodName: "run", outputId: "o1" },
        { modelType: "t", definitionId: "def-1", latestOnly: true },
      ]
    ) {
      const response = await h.plane.handle(postJson("/data/outputs", body));
      assertEquals(response?.status, 400);
      assertStringIncludes(await response!.text(), "Only list reads");
    }
    assertEquals(h.workerReadCalls, []);
  });
});

Deno.test("DataPlane: /data/query streams every page, then one trailer counting them all", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", { predicate: "true" }),
    );
    assertEquals(response?.status, 200);
    assertEquals(ndjsonLines(await response!.text()), [
      { item: { id: "a" } },
      { item: { id: "b" } },
      { item: { id: "c" } },
      { count: 3 },
    ]);
  }, {
    workerReads: {
      streamQueryData: () => pagesOf([{ id: "a" }, { id: "b" }], [{ id: "c" }]),
    },
  });
});

const HIDDEN_MARKER = "hidden-grant-bytes";

function capabilityReads(
  queryResult: unknown[],
  dispatches: () => DispatchRegistry,
): Partial<WorkerReads> {
  let service: CapabilityService | undefined;
  const capabilities = () =>
    service ??= new CapabilityService({
      repoDir: "/tmp/test",
      repoContext: {
        dataQueryService: {
          queryPage: (
            _predicate: string,
            options: { limit: number; after?: { key: string } },
          ) => {
            const start = options.after ? Number(options.after.key) + 1 : 0;
            const page = queryResult.slice(start, start + options.limit);
            const last = start + page.length - 1;
            return Promise.resolve({
              results: page,
              last: page.length > 0
                ? { key: String(last), id: ["", "", "", "", last] }
                : undefined,
            });
          },
        },
      } as unknown as RepositoryContext,
      dispatches: dispatches(),
      createVaultService: () => Promise.reject(new Error("no vault")),
      readPageSize: 2,
    });
  return {
    streamQueryData: (workerName, params) =>
      capabilities().streamQueryData(workerName, params),
  };
}

Deno.test("DataPlane: /data/query ends the body without a trailer when a later page leaks, and never sends the hidden record", async () => {
  let dispatches: DispatchRegistry | undefined;
  await withHarness(
    async (h) => {
      dispatches = h.dispatches;
      h.dispatches.register(activeDispatch());
      const response = await h.plane.handle(
        postJson("/data/query", { predicate: "true" }),
      );
      assertEquals(response?.status, 200);
      const text = await response!.text();
      assert(!text.includes(HIDDEN_MARKER), text);
      assertEquals(ndjsonLines(text), [
        { item: { id: "a", modelType: "acme/invoices" } },
        { item: { id: "b", modelType: "acme/invoices" } },
      ]);
    },
    {
      workerReads: capabilityReads([
        { id: "a", modelType: "acme/invoices" },
        { id: "b", modelType: "acme/invoices" },
        { id: "c", modelType: "acme/invoices" },
        { id: HIDDEN_MARKER, modelType: "@swamp/grant" },
      ], () => dispatches!),
    },
  );
});

Deno.test("DataPlane: /data/query ends the body without a trailer when the dispatch is released mid-reply, and the client rejects it as cut off", async () => {
  let dispatches: DispatchRegistry | undefined;
  await withHarness(
    async (h) => {
      dispatches = h.dispatches;
      h.dispatches.register(activeDispatch());
      const client = new DataPlaneClient({
        baseUrl: "http://dataplane/",
        credential: () => "good-credential",
        fetchImpl: async (input, init) => {
          const response = await h.plane.handle(new Request(input, init));
          h.dispatches.unregister("w1", "d-1");
          return response ?? new Response("Not found", { status: 404 });
        },
      });
      await assertRejects(
        () => client.queryData({ predicate: "true" }),
        Error,
        "ended before its trailer",
      );
    },
    {
      workerReads: capabilityReads([
        { id: "a", modelType: "acme/invoices" },
        { id: "b", modelType: "acme/invoices" },
        { id: "c", modelType: "acme/invoices" },
      ], () => dispatches!),
    },
  );
});

Deno.test("DataPlane: /data/query reads the next page only once the current one is sent", async () => {
  let pulls = 0;
  async function* counted(): AsyncGenerator<unknown[]> {
    for (
      const page of [[{ id: "a" }, { id: "b" }, { id: "c" }], [{ id: "d" }]]
    ) {
      pulls++;
      yield page;
    }
  }
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", { predicate: "true" }),
    );
    assertEquals(pulls, 1);
    const reader = response!.body!.getReader();
    await reader.read();
    assertEquals(pulls, 1);
    while (!(await reader.read()).done) {
      // drain
    }
    assertEquals(pulls, 2);
  }, { workerReads: { streamQueryData: counted } });
});

Deno.test("DataPlane: cancelling a /data/outputs body closes the page source", async () => {
  let closed = false;
  async function* source(): AsyncGenerator<unknown[]> {
    try {
      yield [{ id: "o1" }];
      yield [{ id: "o2" }];
    } finally {
      closed = true;
    }
  }
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/outputs", { modelType: MODEL_TYPE.normalized }),
    );
    assertEquals(response?.status, 200);
    await response!.body!.cancel();
    assertEquals(closed, true);
  }, { workerReads: { streamOutputList: source } });
});

Deno.test("DataPlane: a page source that throws when opened is a sanitized 400", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const response = await h.plane.handle(
      postJson("/data/query", { predicate: "true" }),
    );
    assertEquals(response?.status, 400);
    const text = await response!.text();
    assertStringIncludes(text, "internal error");
    assert(!text.includes("/home/"));
  }, {
    workerReads: {
      streamQueryData: () => {
        throw new Error("ENOENT: /home/someone/.swamp/data/x");
      },
    },
  });
});

const REFERENCED_STDOUT = Array.from(
  { length: 2000 },
  (_, i) => `out ${i} "q" é 😀\n`,
).join("");

function referencedPath(version: number): string {
  return `/data/${
    encodeURIComponent(MODEL_TYPE.normalized)
  }/m-1/log/${version}`;
}

Deno.test("DataPlane: a referenced log is served resolved, sized by its logical size, under its own ETag", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const run = await writeReferencedRun(
      repo,
      MODEL_TYPE,
      "m-1",
      REFERENCED_STDOUT,
      "warn\n",
    );
    const log = await repo.findByName(MODEL_TYPE, "m-1", "log");
    const path = referencedPath(run.logVersion);
    const response = await h.plane.handle(request(path));
    assertEquals(response?.status, 200);
    assertEquals(new Uint8Array(await response!.arrayBuffer()), run.expected);
    assertEquals(
      response?.headers.get("content-length"),
      String(run.ref.logicalSize),
    );
    const etag = `"${log!.id}-v${run.logVersion}-r1"`;
    assertEquals(response?.headers.get("etag"), etag);

    const cached = await h.plane.handle(
      request(path, { headers: { "if-none-match": etag } }),
    );
    assertEquals(cached?.status, 304);
    // a cache filled with the stored pointer is never answered as current
    const stale = await h.plane.handle(
      request(path, {
        headers: { "if-none-match": `"${log!.id}-v${run.logVersion}"` },
      }),
    );
    assertEquals(stale?.status, 200);
    assertEquals(new Uint8Array(await stale!.arrayBuffer()), run.expected);
  }, { repo });
});

Deno.test("DataPlane: a plain log keeps its stored size and ETag", async () => {
  const repo = new InMemoryUnifiedDataRepository(new CatalogStore(":memory:"));
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const content = new TextEncoder().encode("[stdout]\nhello\n");
    const version = await writePlainLog(repo, MODEL_TYPE, "m-1", content);
    const log = await repo.findByName(MODEL_TYPE, "m-1", "log");
    const response = await h.plane.handle(request(referencedPath(version)));
    assertEquals(response?.status, 200);
    assertEquals(new Uint8Array(await response!.arrayBuffer()), content);
    assertEquals(response?.headers.get("content-length"), "15");
    assertEquals(response?.headers.get("etag"), `"${log!.id}-v${version}"`);
  }, { repo });
});

Deno.test("DataPlane: a referenced log that cannot be resolved is a status before any byte", async () => {
  const cases: Array<[number, (ref: ContentRef) => Partial<ContentRef>]> = [
    [409, () => ({ sha256: "0".repeat(64) })],
    [404, () => ({ dataId: crypto.randomUUID() })],
    [403, () => ({ modelId: crypto.randomUUID() })],
  ];
  for (const [status, edit] of cases) {
    const repo = new InMemoryUnifiedDataRepository(
      new CatalogStore(":memory:"),
    );
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());
      const run = await writeReferencedRun(
        repo,
        MODEL_TYPE,
        "m-1",
        REFERENCED_STDOUT,
        "",
        { editRef: (ref) => ({ ...ref, ...edit(ref) }) },
      );
      const response = await h.plane.handle(
        request(referencedPath(run.logVersion)),
      );
      assertEquals(response?.status, status);
      assertEquals(response?.headers.get("etag"), null);
      await response?.body?.cancel();
    }, { repo });
  }
});

/** a shell behavior's dispatch, the only kind whose log may reference its result */
function shellDispatch(): ActiveDispatch {
  return { ...activeDispatch(), modelType: SHELL_MODEL_TYPE };
}

function contentRefFor(
  overrides: Partial<ContentRef> = {},
): ContentRef {
  return {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: SHELL_MODEL_TYPE.normalized,
    modelId: "m-1",
    dataId: crypto.randomUUID(),
    name: "result",
    version: 1,
    sha256: "a".repeat(64),
    logicalSize: 70_000,
    logicalSha256: "b".repeat(64),
    ...overrides,
  };
}

async function openWriter(
  h: Harness,
  extra: Record<string, unknown>,
): Promise<Response> {
  return (await h.plane.handle(
    request("/data/writers", {
      method: "POST",
      body: JSON.stringify({ specName: "log", name: "log", ...extra }),
    }),
  ))!;
}

Deno.test("DataPlane: a resource write's reply carries the checksum a log reference records, from the catalog when the save reported none", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const ok = await h.plane.handle(
      request("/data/resource", {
        method: "POST",
        body: JSON.stringify({
          specName: "result",
          name: "result",
          data: { value: "x" },
        }),
      }),
    );
    assertEquals(ok?.status, 200);
    assertEquals((await ok!.json()).sha256, "test");
  });
});

Deno.test("DataPlane: a file writer opened with the dispatch's own content reference is stamped with it and acknowledges it", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(shellDispatch());
    const ref = contentRefFor();
    const open = await openWriter(h, { contentRef: serializeContentRef(ref) });
    assertEquals(open.status, 200);
    const { writerId, contentRef } = await open.json();
    assertEquals(contentRef, CONTENT_REF_STAMPED);

    const content = await h.plane.handle(
      request(`/data/writers/${writerId}/content`, {
        method: "POST",
        body: "pointer",
      }),
    );
    assertEquals(content?.status, 200);
    const handle = await content!.json();
    assertEquals(readRef(handle.tags), ref);
    const saved = h.stored.get(`${SHELL_MODEL_TYPE.normalized}/m-1/log`)!
      .saved!;
    assertEquals(readRef(saved.tags), ref);
  });
});

Deno.test("DataPlane: a file writer opened without a content reference acknowledges none and stamps none", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(shellDispatch());
    const open = await openWriter(h, {});
    const reply = await open.json();
    assertEquals(Object.hasOwn(reply, "contentRef"), false);
    const content = await h.plane.handle(
      request(`/data/writers/${reply.writerId}/content`, {
        method: "POST",
        body: "whole log",
      }),
    );
    const handle = await content!.json();
    assertEquals(Object.hasOwn(handle.tags, CONTENT_REF_TAG), false);
  });
});

Deno.test("DataPlane: a content reference naming another behavior's data, or malformed, is refused and opens no writer", async () => {
  const refused: Record<string, unknown>[] = [
    { contentRef: serializeContentRef(contentRefFor({ modelId: "m-2" })) },
    {
      contentRef: serializeContentRef(
        contentRefFor({ modelType: "swamp/other" }),
      ),
    },
    { contentRef: "{not json" },
    { contentRef: JSON.stringify({ ...contentRefFor(), extra: 1 }) },
    { contentRef: { ...contentRefFor() } },
  ];
  for (const body of refused) {
    await withHarness(async (h) => {
      h.dispatches.register(shellDispatch());
      const open = await openWriter(h, body);
      assertEquals(open.status, 400, JSON.stringify(body));
      assertStringIncludes(
        await open.text(),
        "Refused the log's content reference",
      );
      assertEquals(h.plane.openWriterCount, 0);
    });
  }
});

Deno.test("DataPlane: the content reference tag stays reserved in a file writer's tag overrides", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(shellDispatch());
    const open = await openWriter(h, {
      overrides: {
        tags: { [CONTENT_REF_TAG]: serializeContentRef(contentRefFor()) },
      },
    });
    assertEquals(open.status, 400);
    assertStringIncludes(await open.text(), "is reserved");
    assertEquals(h.plane.openWriterCount, 0);
  });
});

Deno.test("DataPlane: a content reference from a behavior other than command/shell is refused and opens no writer", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const open = await openWriter(h, {
      contentRef: serializeContentRef(
        contentRefFor({ modelType: MODEL_TYPE.normalized }),
      ),
    });
    assertEquals(open.status, 400);
    assertStringIncludes(
      await open.text(),
      "only command/shell logs reference their result",
    );
    assertEquals(h.plane.openWriterCount, 0);
  });
});

Deno.test("DataPlane: the spec-change warning a write raises returns on the response that commits it, for a resource and a file", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-data-plane-test" });
  try {
    const { repo } = createInMemoryRepo(dir);
    const replacedSpec = { specName: "earlier", version: 1 };
    const save = repo.save.bind(repo);
    repo.save = (async (...args: Parameters<typeof repo.save>) => ({
      ...(await save(...args)),
      replacedSpec,
    })) as typeof repo.save;
    const allocate = repo.allocateVersion.bind(repo);
    repo.allocateVersion = (async (
      ...args: Parameters<typeof repo.allocateVersion>
    ) => ({
      ...(await allocate(...args)),
      replacedSpec,
    })) as typeof repo.allocateVersion;

    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());

      const resource = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          body: JSON.stringify({
            specName: "result",
            name: "x",
            data: { value: "x" },
          }),
        }),
      );
      assertEquals(resource?.status, 200);
      const [warning] = (await resource!.json()).specChangeWarnings;
      assertStringIncludes(warning, "version 1 of spec 'earlier'");
      assertStringIncludes(warning, "this write of spec 'result'");

      const open = await h.plane.handle(
        request("/data/writers", {
          method: "POST",
          body: JSON.stringify({ specName: "log", name: "y" }),
        }),
      );
      const { writerId } = await open!.json();
      const content = await h.plane.handle(
        request(`/data/writers/${writerId}/content`, {
          method: "POST",
          body: "streamed payload",
        }),
      );
      assertEquals(content?.status, 200);
      const [fileWarning] = (await content!.json()).specChangeWarnings;
      assertStringIncludes(fileWarning, "this write of spec 'log'");
    }, { repo });
  } finally {
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

function numbered(
  seq: number,
  path: string,
  init: RequestInit & { openFrom?: number },
): Request {
  return request(path, {
    ...init,
    headers: {
      [WRITE_SEQ_HEADER]: String(seq),
      [WRITE_OPEN_FROM_HEADER]: String(init.openFrom ?? 1),
    },
  });
}

const resourceBody = (value: string) =>
  JSON.stringify({ specName: "result", name: "out", data: { value } });

function countSaves(h: Harness): () => number {
  let saves = 0;
  const save = h.repo.save.bind(h.repo);
  h.repo.save = ((...args: Parameters<typeof save>) => {
    saves++;
    return save(...args);
  }) as typeof h.repo.save;
  const allocate = h.repo.allocateVersion.bind(h.repo);
  h.repo.allocateVersion = ((...args: Parameters<typeof allocate>) => {
    saves++;
    return allocate(...args);
  }) as typeof h.repo.allocateVersion;
  return () => saves;
}

Deno.test("DataPlane: a numbered write sent again is saved once and answered the same (swamp-club#6430)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const saves = countSaves(h);
    const send = () =>
      h.plane.handle(
        numbered(1, "/data/resource", {
          method: "POST",
          body: resourceBody("a"),
        }),
      );
    const [first, second] = await Promise.all([send(), send()]);
    const third = await send();
    const handles = await Promise.all(
      [first, second, third].map((r) => r!.json()),
    );
    assertEquals([first, second, third].map((r) => r!.status), [200, 200, 200]);
    assertEquals(handles[1], handles[0]);
    assertEquals(handles[2], handles[0]);
    assertEquals(saves(), 1);
  });
});

Deno.test("DataPlane: an original stuck part-way through its body does not hold up its repeat, and is not saved when it lands (swamp-club#6430)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const saves = countSaves(h);
    const stuck = new TransformStream<Uint8Array, Uint8Array>();
    const input = stuck.writable.getWriter();
    const original = h.plane.handle(
      numbered(1, "/data/resource", { method: "POST", body: stuck.readable }),
    );
    const repeat = await h.plane.handle(
      numbered(1, "/data/resource", {
        method: "POST",
        body: resourceBody("a"),
      }),
    );
    assertEquals(repeat!.status, 200);
    await input.write(new TextEncoder().encode(resourceBody("a")));
    await input.close();
    assertEquals(await (await original)!.json(), await repeat!.json());
    assertEquals(saves(), 1);
  });
});

Deno.test("DataPlane: every unary write route runs a numbered write once (swamp-club#6430)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const twice = async (seq: number, path: string, init: RequestInit) => {
      const replies = [];
      for (let i = 0; i < 2; i++) {
        const reply = await h.plane.handle(
          numbered(seq, path, { ...init, openFrom: seq }),
        );
        replies.push({ status: reply!.status, body: await reply!.text() });
      }
      assertEquals(replies[1], replies[0]);
      return replies[0];
    };
    const opened = await twice(1, "/data/writers", {
      method: "POST",
      body: JSON.stringify({ specName: "log", name: "log" }),
    });
    assertEquals(h.plane.openWriterCount, 1);
    const { writerId } = JSON.parse(opened.body);
    await twice(2, `/data/writers/${writerId}/line`, {
      method: "POST",
      body: "only once",
    });
    const finalized = await twice(3, `/data/writers/${writerId}/finalize`, {
      method: "POST",
    });
    assertEquals(finalized.status, 200);
    const { name } = JSON.parse(finalized.body);
    const stored = h.stored.get(`${MODEL_TYPE.normalized}/m-1/${name}`);
    assertEquals(new TextDecoder().decode(stored!.content), "only once\n");

    let deletes = 0;
    const remove = h.repo.delete.bind(h.repo);
    h.repo.delete = ((...args: Parameters<typeof remove>) => {
      deletes++;
      return remove(...args);
    }) as typeof h.repo.delete;
    const deleted = await twice(4, "/data/resource", {
      method: "DELETE",
      body: JSON.stringify({ name }),
    });
    assertEquals([deleted.status, deletes], [204, 1]);
  });
});

Deno.test("DataPlane: a malformed write number is refused, not run as an unnumbered write", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const saves = countSaves(h);
    const headers: Record<string, string>[] = [
      { [WRITE_SEQ_HEADER]: "0", [WRITE_OPEN_FROM_HEADER]: "1" },
      { [WRITE_SEQ_HEADER]: "1e3", [WRITE_OPEN_FROM_HEADER]: "1" },
      { [WRITE_SEQ_HEADER]: "9999999999999999", [WRITE_OPEN_FROM_HEADER]: "1" },
      { [WRITE_SEQ_HEADER]: "1" },
      { [WRITE_OPEN_FROM_HEADER]: "1" },
    ];
    for (const header of headers) {
      const reply = await h.plane.handle(
        request("/data/resource", {
          method: "POST",
          headers: header,
          body: resourceBody("a"),
        }),
      );
      assertEquals(reply!.status, 400);
      await reply!.body?.cancel();
    }
    assertEquals(saves(), 0);
  });
});

Deno.test("DataPlane: write numbers belong to one dispatch, and end with it", async () => {
  await withHarness(async (h) => {
    const saves = countSaves(h);
    const send = () =>
      h.plane.handle(
        numbered(1, "/data/resource", {
          method: "POST",
          body: resourceBody("a"),
        }),
      );
    h.dispatches.register(activeDispatch());
    assertEquals((await send())!.status, 200);
    h.dispatches.unregister("w1", "d-1");
    await h.plane.releaseDispatch("d-1");
    assertEquals((await send())!.status, 400);
    h.dispatches.register({ ...activeDispatch(), dispatchId: "d-2" });
    assertEquals((await send())!.status, 200);
    assertEquals(saves(), 2);
  });
});

async function openLog(h: Harness): Promise<string> {
  const open = await h.plane.handle(
    request("/data/writers", {
      method: "POST",
      body: JSON.stringify({ specName: "log", name: "log" }),
    }),
  );
  return (await open!.json()).writerId;
}

Deno.test("DataPlane: an upload reports its progress, and its saved file after the reply is gone (swamp-club#6430)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const writerId = await openLog(h);
    const state = async () =>
      await (await h.plane.handle(request(`/data/writers/${writerId}`)))!
        .json();
    assertEquals(await state(), { state: "unknown", receivedBytes: 0 });
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const input = source.writable.getWriter();
    const upload = h.plane.handle(
      request(`/data/writers/${writerId}/content`, {
        method: "POST",
        body: source.readable,
      }),
    );
    await input.write(new Uint8Array(5));
    assertEquals((await state()).receivedBytes, 5);
    await input.close();
    const handle = await (await upload)!.json();
    assertEquals(await state(), { state: "saved", receivedBytes: 5, handle });
  });
});

Deno.test("DataPlane: a discarded upload saves nothing, even if its bytes land later (swamp-club#6430)", async () => {
  await withHarness(async (h) => {
    h.dispatches.register(activeDispatch());
    const discard = async (writerId: string) =>
      await (await h.plane.handle(
        request(`/data/writers/${writerId}`, { method: "DELETE" }),
      ))!.json();

    const cutOff = await openLog(h);
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const upload = h.plane.handle(
      request(`/data/writers/${cutOff}/content`, {
        method: "POST",
        body: source.readable,
      }),
    );
    await source.writable.getWriter().write(new Uint8Array(5));
    assertEquals((await discard(cutOff)).state, "failed");
    assertEquals((await upload)!.status, 500);

    const neverArrived = await openLog(h);
    assertEquals((await discard(neverArrived)).state, "unknown");
    const late = await h.plane.handle(
      request(`/data/writers/${neverArrived}/content`, {
        method: "POST",
        body: "late",
      }),
    );
    assertEquals(late!.status, 404);
    assertEquals(h.plane.openWriterCount, 0);
    assertEquals(h.stored.size, 0);
  });
});

Deno.test("DataPlane: a source run's credential opens its own bundle and config, and nothing once the run is closed", async () => {
  const sourceRuns = new SourceRuns();
  const run = sourceRuns.open({
    worker: "w1",
    channel: channelPair().serve,
    bundleFingerprint: "own",
    config: { config: { password: "zq" }, secrets: ["zq"] },
    emit: () => Promise.resolve(),
  });
  await withHarness(async (h) => {
    h.bundles.register("own", { js: "export {}" });
    h.bundles.register("other", { js: "export {}" });
    // a dispatch of the same worker must lend the source nothing
    h.dispatches.register(activeDispatch());
    const ask = (method: string, path: string, credential = run.credential) =>
      h.plane.handle(request(path, { method, credential }));

    const config = await ask("POST", "/data/source-config");
    assertEquals(config?.headers.get("cache-control"), "no-store");
    assertEquals(await config?.json(), {
      config: { password: "zq" },
      secrets: ["zq"],
    });
    assertEquals((await ask("GET", "/bundle/own"))?.status, 200);
    for (
      const [method, path] of [
        ["GET", "/bundle/other"],
        ["GET", "/data/source-config"],
        ["POST", "/data/query"],
        ["POST", "/data/writers"],
        ["GET", "/data/x/y/z/1"],
      ]
    ) {
      assertEquals((await ask(method, path))?.status, 403, path);
    }
    assertEquals(
      (await ask("POST", "/data/source-config", "good-credential"))?.status,
      404,
    );
    sourceRuns.close(run);
    assertEquals((await ask("POST", "/data/source-config"))?.status, 401);
  }, { sourceRuns });
});

const MARKED = "made-up-secret";

/** a file saved over the plane, by its content or line by line */
async function saveMarked(
  h: Harness,
  how: "content" | "lines",
  body: Record<string, unknown> = {},
) {
  const open = await h.plane.handle(
    request("/data/writers", {
      method: "POST",
      body: JSON.stringify({ specName: "log", name: "log", ...body }),
    }),
  );
  if (open!.status !== 200) return { response: open! };
  const { writerId } = await open!.json();
  // serve learns the value after the file was opened
  const active = h.dispatches.forDispatch("w1", "d-1")!;
  (active.redactor ??= new SecretRedactor()).addSecret(MARKED);
  const post = (action: string, text: string) =>
    h.plane.handle(
      request(`/data/writers/${writerId}/${action}`, {
        method: "POST",
        body: text,
      }),
    );
  const text = `token=${MARKED}\n`;
  if (how === "content") {
    return { writerId, response: (await post("content", text))! };
  }
  await post("line", text);
  return { writerId, response: (await post("finalize", ""))! };
}

for (const how of ["content", "lines"] as const) {
  Deno.test(`DataPlane: a marked value in a file sent as ${how} is masked, and the worker is told`, async () => {
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());
      const { response } = await saveMarked(h, how);
      const reply = await response.json();
      const [{ content }] = h.stored.values();
      assertEquals(new TextDecoder().decode(content), "token=***\n");
      assertEquals(reply.size, content.length);
      assertEquals(reply.vaultValueWarnings.length, 1);
      assertStringIncludes(reply.vaultValueWarnings[0], "File 'log' held");
    });
  });

  Deno.test(`DataPlane: only the behavior's own spec keeps a marked value, sent as ${how}`, async () => {
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());
      const { response } = await saveMarked(h, how, { specName: "kept" });
      const [{ content }] = h.stored.values();
      assertEquals(new TextDecoder().decode(content), `token=${MARKED}\n`);
      assertStringIncludes(
        (await response.json()).vaultValueWarnings[0],
        "maskSecrets: false",
      );
    });
    await withHarness(async (h) => {
      h.dispatches.register(activeDispatch());
      await saveMarked(h, how, { overrides: { maskSecrets: false } });
      for (const { content } of h.stored.values()) {
        assert(!new TextDecoder().decode(content).includes(MARKED));
      }
    });
  });

  Deno.test(`DataPlane: a file sent as ${how} that cannot be checked is not saved, and the worker is told which`, async () => {
    await withHarness(async (h) => {
      const redactor = new SecretRedactor();
      redactor.redactStored = () => {
        throw new Error("disk trouble");
      };
      h.dispatches.register({ ...activeDispatch(), redactor });
      const { response, writerId } = await saveMarked(h, how);
      assertEquals(response.status, 500);
      const said = await response.text();
      assertStringIncludes(said, "File 'log' could not be checked");
      assert(!said.includes("disk trouble"));
      assertEquals(h.stored.size, 0);
      if (how === "lines") return;
      const state = await h.plane.handle(request(`/data/writers/${writerId}`));
      assertStringIncludes((await state!.json()).error, "File 'log' could not");
    });
  });
}

Deno.test("DataPlane: a file that a dispatch leaves unfinished is masked once the dispatch is released", async () => {
  await withHarness(async (h) => {
    const redactor = new SecretRedactor();
    redactor.addSecret(MARKED);
    h.dispatches.register({ ...activeDispatch(), redactor });
    const writerId = await openLog(h);
    await h.plane.handle(
      request(`/data/writers/${writerId}/line`, {
        method: "POST",
        body: `token=${MARKED}\n`,
      }),
    );
    await h.plane.releaseDispatch("d-1");
    const left: string[] = [];
    for await (const { name } of Deno.readDir(h.tempDir)) {
      left.push(await Deno.readTextFile(join(h.tempDir, name)));
    }
    assertEquals(left, ["token=***\n"]);
  });
});

Deno.test("DataPlane: releasing a dispatch answers with the warnings of its unfinished files", async () => {
  await withHarness(async (h) => {
    const redactor = new SecretRedactor();
    redactor.addSecret(MARKED);
    h.dispatches.register({ ...activeDispatch(), redactor });
    const send = async (id: string, action: string, body?: string) => {
      const reply = await h.plane.handle(
        request(`/data/writers/${id}/${action}`, { method: "POST", body }),
      );
      await reply!.body?.cancel();
      assertEquals(reply!.status, 200);
    };
    const done = await openLog(h);
    await send(done, "line", `token=${MARKED}\n`);
    await send(done, "finalize");
    assertEquals(await h.plane.releaseDispatch("d-1"), []);

    const left = await openLog(h);
    await send(left, "line", `token=${MARKED}\n`);
    const warnings = await h.plane.releaseDispatch("d-1");
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0], "File 'log' held a value marked");
  });
});

Deno.test("DataPlane: lines followed by whole content on one writer leave nothing in clear", async () => {
  await withHarness(async (h) => {
    const redactor = new SecretRedactor();
    redactor.addSecret(MARKED);
    h.dispatches.register({ ...activeDispatch(), redactor });
    const writerId = await openLog(h);
    const line = await h.plane.handle(
      request(`/data/writers/${writerId}/line`, {
        method: "POST",
        body: `token=${MARKED}\n`,
      }),
    );
    await line!.body?.cancel();
    const saved = await h.plane.handle(
      request(`/data/writers/${writerId}/content`, {
        method: "POST",
        body: "whole",
      }),
    );
    assertEquals(saved!.status, 200);
    assertEquals((await saved!.json()).vaultValueWarnings?.length, 1);
    for await (const { name } of Deno.readDir(h.tempDir)) {
      const text = await Deno.readTextFile(join(h.tempDir, name));
      assert(!text.includes(MARKED), name);
    }
  });
});

Deno.test("DataPlane: a saved file stays saved when its earlier lines cannot be masked or removed, and the release tries again", async () => {
  await withHarness(async (h) => {
    class FailsOnMarked extends SecretRedactor {
      override redactStored(text: string): string {
        if (text.includes(MARKED)) throw new Error("disk trouble");
        return super.redactStored(text);
      }
    }
    const redactor = new FailsOnMarked();
    redactor.addSecret(MARKED);
    h.dispatches.register({ ...activeDispatch(), redactor });
    h.repo.rollbackVersions = () => Promise.reject(new Error("cannot remove"));
    const writerId = await openLog(h);
    const send = async (action: string, body: string) =>
      (await h.plane.handle(
        request(`/data/writers/${writerId}/${action}`, {
          method: "POST",
          body,
        }),
      ))!;
    await (await send("line", `token=${MARKED}\n`)).body?.cancel();
    const saved = await send("content", "whole");
    assertEquals(saved.status, 200);
    const { vaultValueWarnings } = await saved.json();
    assertStringIncludes(vaultValueWarnings.at(-1), "or removed");

    const removed: number[] = [];
    h.repo.rollbackVersions = (receipts) => {
      removed.push(...receipts.map(({ version }) => version));
      return Promise.resolve();
    };
    const later = await h.plane.releaseDispatch("d-1");
    assertEquals(removed.length, 1);
    assertEquals(later.length, 1);
    assertStringIncludes(later[0], "so it was removed");
  });
});
