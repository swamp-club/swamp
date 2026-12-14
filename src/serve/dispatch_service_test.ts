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
  currentVaultAccess,
  RunVaultAccess,
  runWithVaultAccess,
} from "../domain/vaults/run_vault_access.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { StepWithdrawnError } from "../domain/remote/remote_dispatch.ts";
import { withCapturedSpans } from "../infrastructure/tracing/span_test_helpers.ts";
import { z } from "zod";
import {
  AffinityPlacementMismatchError,
  BUILTIN_BUNDLE_PREFIX,
  DEFAULT_QUEUE_TIMEOUT_MS,
  type DispatchGateway,
  DispatchService,
  MAX_UNRECORDED_REFUSALS,
  withWrittenVersions,
  WorkerAffinityLostError,
  WorkerIneligibleError,
} from "./dispatch_service.ts";
import {
  type ActiveDispatch,
  bagReferenceId,
  DispatchRegistry,
} from "./dispatch_registry.ts";
import { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import { BundleRegistry, hashAssetBytes } from "./bundle_registry.ts";
import { join } from "@std/path";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import {
  WorkerGateway,
  WorkerNotDispatchableError,
  type WorkerSnapshot,
} from "./worker_gateway.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type { OrchestratorOwner } from "../domain/models/worker/orchestrator_owner.ts";
import { errorPaths, UserError } from "../domain/errors.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { ModelDefinition } from "../domain/models/model.ts";
import { modelRegistry } from "../domain/models/model.ts";
import {
  modelKindAdapter,
  removeAttachedExtensionsForType,
} from "../domain/extensions/model_kind_adapter.ts";
import type { WrittenVersion } from "../domain/datastore/datastore_sync_service.ts";
import { writtenVersionsOf } from "../domain/models/method_execution_service.ts";
import {
  ARGUMENTS_VALIDATED_EVENT,
  type DispatchParams,
  type DispatchResult,
  type EnrollResult,
  plaintextFieldsOf,
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  type RpcStreamEvent,
  WorkerMethod,
} from "../domain/remote/protocol.ts";
import {
  ChannelClosedError,
  RpcChannel,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import {
  type LegacyStepDelivery,
  remoteOutputsOf,
  type RemoteStepRequest,
} from "../domain/remote/remote_dispatch.ts";

const MODEL_TYPE = ModelType.create("swamp/dispatch-test");

const builtinModelDef: ModelDefinition = {
  type: MODEL_TYPE,
  version: "2026.06.09.1",
  resources: {
    "out": {
      description: "output",
      schema: z.object({}),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {},
};

function snapshot(
  overrides: Partial<WorkerSnapshot> & { name: string },
): WorkerSnapshot {
  return {
    instanceUuid: `uuid-${overrides.name}`,
    labels: {},
    platform: "linux",
    arch: "x86_64",
    swampVersion: "1.0.0",
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    status: "idle",
    connected: true,
    capacity: 1,
    activeDispatchIds: [],
    ...overrides,
  };
}

type DispatchBehavior = (
  name: string,
  params: DispatchParams,
  options?: { onEvent?: (event: RpcStreamEvent) => void },
) => Promise<DispatchResult>;

function createHarness(options?: {
  workers?: WorkerSnapshot[];
  queueTimeoutMs?: number;
  unrecordedGiveUpMs?: number;
  holdTransition?: (
    methodName: string,
    inputs: Record<string, unknown>,
  ) => Promise<void>;
  owner?: OrchestratorOwner;
  verificationPending?: (name: string) => boolean;
}) {
  const pool = new Map<string, WorkerSnapshot>(
    (options?.workers ?? [snapshot({ name: "w1" })]).map((w) => [w.name, w]),
  );
  const dispatchCalls: Array<{ name: string; params: DispatchParams }> = [];
  const transitions: Array<
    {
      typeArg: string;
      methodName: string;
      inputs: Record<string, unknown>;
    }
  > = [];
  let behavior: DispatchBehavior = () =>
    Promise.resolve({
      status: "success",
      outputs: [{
        dataId: "data-1",
        version: 1,
        name: "out-main",
        specName: "out",
        type: "resource",
      }],
      logs: [],
      durationMs: 3,
    });

  const gateway: DispatchGateway = {
    workers: () => [...pool.values()],
    worker: (name) => pool.get(name) ?? null,
    dispatch: (name, params, options) => {
      dispatchCalls.push({ name, params });
      const entry = pool.get(name);
      if (entry) pool.set(name, { ...entry, status: "busy" });
      return behavior(name, params, options).finally(() => {
        const after = pool.get(name);
        // a status the behavior set itself, such as a re-enrollment, stands
        if (after?.status === "busy") {
          pool.set(name, { ...after, status: "idle" });
        }
      });
    },
    ...(options?.verificationPending
      ? { verificationPending: options.verificationPending }
      : {}),
  };

  const dispatches = new DispatchRegistry();
  const bundles = new BundleRegistry();
  const transitionScopes: (RunVaultAccess | undefined)[] = [];
  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches,
    bundles,
    queueTimeoutMs: options?.queueTimeoutMs ?? 2_000,
    unrecordedGiveUpMs: options?.unrecordedGiveUpMs,
    runModelMethod: (input) => {
      transitions.push({
        typeArg: input.typeArg,
        methodName: input.methodName,
        inputs: input.inputs,
      });
      transitionScopes.push(currentVaultAccess());
      return options?.holdTransition?.(input.methodName, input.inputs) ??
        Promise.resolve();
    },
    captureEnvironment: () => ({ SHIPPED: "yes" }),
    ...(options?.owner ? { owner: options.owner } : {}),
  });
  service.bindGateway(gateway);

  return {
    service,
    pool,
    dispatchCalls,
    transitions,
    transitionScopes,
    bundles,
    dispatches,
    setBehavior: (b: DispatchBehavior) => {
      behavior = b;
    },
  };
}

function stepRequest(
  overrides?: Partial<RemoteStepRequest>,
): RemoteStepRequest {
  return {
    placeArguments: (args) => args,
    placement: { labels: {}, platform: "linux" },
    modelDef: builtinModelDef,
    modelType: MODEL_TYPE,
    modelId: "m-1",
    methodName: "run",
    definitionName: "test-def",
    definitionTags: {},
    definitionMeta: { id: "m-1", name: "test-def", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: { value: 1 },
    stepName: "build",
    workflowName: "wf",
    ...overrides,
  };
}

Deno.test("DispatchService: dispatches a step and completes its lease", async () => {
  const h = createHarness();
  const result = await h.service.executeRemote(stepRequest());

  assertEquals(result.outputs.length, 1);
  assertEquals(h.dispatchCalls.length, 1);
  assertEquals(h.dispatchCalls[0].name, "w1");
  assertStringIncludes(
    h.dispatchCalls[0].params.bundleFingerprint,
    BUILTIN_BUNDLE_PREFIX,
  );
  assertEquals(
    h.dispatchCalls[0].params.environmentSnapshot,
    { SHIPPED: "yes" },
  );
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "complete"],
  );
  assertEquals(h.dispatches.forWorker("w1"), []);
});

Deno.test("DispatchService: each lease transition runs in a dispatch-tail span (swamp-club#3755)", async () => {
  await withCapturedSpans(async (spans) => {
    const h = createHarness();
    await h.service.executeRemote(stepRequest());

    assertEquals(
      spans
        .filter((s) => s.name === "swamp.serve.transition")
        .map((s) => [
          s.attributes["swamp.transition.tail"],
          s.attributes["swamp.transition.operation"],
        ]),
      [
        ["dispatch", "step_lease.acquire"],
        ["dispatch", "step_lease.complete"],
      ],
    );
  });
});

function workerPool(count: number): WorkerSnapshot[] {
  return Array.from(
    { length: count },
    (_, i) => snapshot({ name: `w${String(i).padStart(2, "0")}` }),
  );
}

Deno.test("DispatchService: a burst of completions waits on no other lease (swamp-club#4038)", async () => {
  await withCapturedSpans(async (spans) => {
    const burst = 25;
    const h = createHarness({ workers: workerPool(burst) });
    const release = Promise.withResolvers<void>();
    let arrived = 0;
    h.setBehavior(async () => {
      if (++arrived === burst) release.resolve();
      await release.promise;
      return { status: "success", outputs: [], logs: [], durationMs: 1 };
    });

    const results = await Promise.all(
      Array.from(
        { length: burst },
        () => h.service.executeRemote(stepRequest()),
      ),
    );

    assertEquals(results.length, burst);
    const completions = spans.filter((s) =>
      s.name === "swamp.serve.transition" &&
      s.attributes["swamp.transition.operation"] === "step_lease.complete"
    );
    assertEquals(completions.length, burst);
    assertEquals(
      completions.map((s) => s.attributes["swamp.transition.queue_depth"]),
      Array(burst).fill(0),
    );
  });
});

Deno.test("DispatchService: a slow completion holds only its own lease (swamp-club#4038)", async () => {
  const burst = 25;
  const heldComplete = Promise.withResolvers<void>();
  let heldLease: unknown;
  const h = createHarness({
    workers: workerPool(burst),
    holdTransition: (methodName, inputs) => {
      if (methodName !== "complete" || heldLease !== undefined) {
        return Promise.resolve();
      }
      heldLease = inputs.leaseId;
      return heldComplete.promise;
    },
  });

  let finished = 0;
  const steps = Array.from(
    { length: burst },
    () =>
      h.service.executeRemote(stepRequest()).then((result) => {
        finished++;
        return result;
      }),
  );
  await waitFor(() => finished === burst - 1, "every other step to finish");
  const transitionsOf = (methodName: string) =>
    h.transitions.filter((t) => t.methodName === methodName).length;
  assertEquals(transitionsOf("acquire"), burst);
  assertEquals(transitionsOf("complete"), burst);

  heldComplete.resolve();
  assertEquals((await Promise.all(steps)).length, burst);
});

Deno.test("DispatchService: a held pending-dispatch record holds no lease (swamp-club#4038)", async () => {
  const heldEnqueue = Promise.withResolvers<void>();
  const h = createHarness({
    queueTimeoutMs: 60_000,
    holdTransition: (methodName) =>
      methodName === "enqueue" ? heldEnqueue.promise : Promise.resolve(),
  });
  const controller = new AbortController();
  const queued = h.service.executeRemote(stepRequest({
    placement: { labels: { gpu: "true" }, platform: "linux" },
    signal: controller.signal,
  }));
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "enqueue"),
    "the step to queue",
  );

  await h.service.executeRemote(stepRequest());
  assertEquals(
    h.transitions.map((t) => t.methodName).filter((m) => m !== "enqueue"),
    ["acquire", "complete"],
  );

  controller.abort();
  await assertRejects(() => queued, DOMException);
  heldEnqueue.resolve();
  await h.service.settled();
});

Deno.test("DispatchService: one lease's transitions stay in order when a cancel races its first write (swamp-club#4038)", async () => {
  const heldMark = Promise.withResolvers<void>();
  const h = createHarness({
    holdTransition: (methodName) =>
      methodName === "mark_writes" ? heldMark.promise : Promise.resolve(),
  });
  let writing: Promise<void> | undefined;
  h.setBehavior((name, params) => {
    const registration = h.dispatches.forDispatch(name, params.dispatchId)!;
    writing = h.service.recordFirstWrite(registration);
    return Promise.reject(
      new RpcError({ code: "cancelled", message: "aborted on worker" }),
    );
  });

  const step = h.service.executeRemote(stepRequest());
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "mark_writes"),
    "the first write to be recorded",
  );
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "mark_writes"],
  );

  heldMark.resolve();
  await assertRejects(() => step, DOMException);
  await writing;
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "mark_writes", "fail"],
  );
});

Deno.test("DispatchService: the step lease records the workflow run it serves", async () => {
  const h = createHarness();
  await h.service.executeRemote(stepRequest({ workflowRunId: "run-9" }));
  const acquire = h.transitions.find((t) => t.methodName === "acquire");
  assertEquals(acquire?.inputs.workflowRunId, "run-9");
  assertEquals(acquire?.inputs.workflowName, "wf");
});

Deno.test("DispatchService: extension bundles register by content fingerprint", async () => {
  const h = createHarness();
  const extensionDef: ModelDefinition = {
    ...builtinModelDef,
    bundleSourceFactory: () => Promise.resolve("export const model = 1;"),
    extensionFilesRoot: "/ext/files",
  };
  await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));
  const fingerprint = h.dispatchCalls[0].params.bundleFingerprint;
  assertEquals(fingerprint.startsWith(BUILTIN_BUNDLE_PREFIX), false);
  const registered = h.bundles.get(fingerprint);
  assertEquals(registered?.js, "export const model = 1;");
  assertEquals(registered?.filesRoot, "/ext/files");
});

Deno.test("DispatchService: an edited asset ships under a new fingerprint with the definition's JS and the asset's new hash (swamp-club#3594)", async () => {
  const filesRoot = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(filesRoot, "a.txt"), "v1");
    const h = createHarness();
    const extensionDef: ModelDefinition = {
      ...builtinModelDef,
      bundleSourceFactory: () => Promise.resolve("export const model = 1;"),
      extensionFilesRoot: filesRoot,
      readExtensionDeclaredAssets: () =>
        Promise.resolve({
          additionalFiles: ["a.txt", "missing.txt"],
          binaries: [],
        }),
    };
    await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));
    await Deno.writeTextFile(join(filesRoot, "a.txt"), "v2");
    await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));

    const [first, second] = h.dispatchCalls.map((c) =>
      c.params.bundleFingerprint
    );
    assertEquals(second === first, false);
    assertEquals(
      h.bundles.get(first)?.assetHashes,
      new Map([[
        "a.txt",
        await hashAssetBytes(new TextEncoder().encode("v1")),
      ]]),
    );
    const latest = h.bundles.get(second);
    assertEquals(latest?.js, "export const model = 1;");
    assertEquals(
      latest?.assetHashes,
      new Map([[
        "a.txt",
        await hashAssetBytes(new TextEncoder().encode("v2")),
      ]]),
    );
  } finally {
    await Deno.remove(filesRoot, { recursive: true }).catch(() => {});
  }
});

Deno.test("DispatchService: a file newly declared in the manifest ships on the next dispatch without re-registration", async () => {
  const filesRoot = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(filesRoot, "a.py"), "a");
    await Deno.writeTextFile(join(filesRoot, "b.py"), "b");
    let declared = ["a.py"];
    const h = createHarness();
    const extensionDef: ModelDefinition = {
      ...builtinModelDef,
      bundleSourceFactory: () => Promise.resolve("export const model = 1;"),
      extensionFilesRoot: filesRoot,
      readExtensionDeclaredAssets: () =>
        Promise.resolve({ additionalFiles: declared, binaries: [] }),
    };
    await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));
    declared = ["a.py", "b.py"];
    await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));

    const [first, second] = h.dispatchCalls.map((c) =>
      c.params.bundleFingerprint
    );
    assertEquals(second === first, false);
    assertEquals(h.bundles.get(first)?.additionalFiles, ["a.py"]);
    const latest = h.bundles.get(second);
    assertEquals(latest?.additionalFiles, ["a.py", "b.py"]);
    assertEquals(
      latest?.assetHashes,
      new Map([
        ["a.py", await hashAssetBytes(new TextEncoder().encode("a"))],
        ["b.py", await hashAssetBytes(new TextEncoder().encode("b"))],
      ]),
    );
  } finally {
    await Deno.remove(filesRoot, { recursive: true }).catch(() => {});
  }
});

Deno.test("DispatchService: a manifest that declares nothing now still dispatches, under the JS-only fingerprint with no assets", async () => {
  const h = createHarness();
  const js = "export const model = 1;";
  const extensionDef: ModelDefinition = {
    ...builtinModelDef,
    bundleSourceFactory: () => Promise.resolve(js),
    extensionFilesRoot: "/ext/files",
    readExtensionDeclaredAssets: () =>
      Promise.resolve({ additionalFiles: [], binaries: [] }),
  };
  await h.service.executeRemote(stepRequest({
    modelDef: { ...extensionDef, readExtensionDeclaredAssets: undefined },
  }));
  await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));
  const [jsOnly, declaredNothing] = h.dispatchCalls.map((c) =>
    c.params.bundleFingerprint
  );
  assertEquals(declaredNothing, jsOnly);
  assertEquals(h.bundles.get(declaredNothing)?.assetHashes, undefined);
});

async function textSha256(text: string): Promise<string> {
  return await hashAssetBytes(new TextEncoder().encode(text));
}

function assetDef(
  filesRoot: string,
  declared: () => { additionalFiles: string[]; binaries: string[] },
): ModelDefinition {
  return {
    ...builtinModelDef,
    bundleSourceFactory: () => Promise.resolve("export const model = 1;"),
    extensionFilesRoot: filesRoot,
    readExtensionDeclaredAssets: () => Promise.resolve(declared()),
  };
}

Deno.test("DispatchService: a binaries-only extension is hashed and registered with its binaries, and a binary-only edit ships under a new fingerprint", async () => {
  const filesRoot = await Deno.makeTempDir();
  try {
    await Deno.writeFile(join(filesRoot, "thing.bin"), new Uint8Array([0xff]));
    const h = createHarness();
    const def = assetDef(
      filesRoot,
      () => ({ additionalFiles: [], binaries: ["thing.bin"] }),
    );
    await h.service.executeRemote(stepRequest({ modelDef: def }));
    await Deno.writeFile(join(filesRoot, "thing.bin"), new Uint8Array([0xfe]));
    await h.service.executeRemote(stepRequest({ modelDef: def }));

    const [first, second] = h.dispatchCalls.map((c) =>
      c.params.bundleFingerprint
    );
    assertEquals(second === first, false);
    const bundle = h.bundles.get(first);
    assertEquals(bundle?.binaries, ["thing.bin"]);
    assertEquals(
      bundle?.assetHashes,
      new Map([["thing.bin", await hashAssetBytes(new Uint8Array([0xff]))]]),
    );
  } finally {
    await Deno.remove(filesRoot, { recursive: true }).catch(() => {});
  }
});

Deno.test("DispatchService: moving a file from additionalFiles to binaries ships under a new fingerprint", async () => {
  const filesRoot = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(filesRoot, "tool"), "#!/bin/sh");
    let declared = { additionalFiles: ["tool"], binaries: [] as string[] };
    const h = createHarness();
    const def = assetDef(filesRoot, () => declared);
    await h.service.executeRemote(stepRequest({ modelDef: def }));
    declared = { additionalFiles: [], binaries: ["tool"] };
    await h.service.executeRemote(stepRequest({ modelDef: def }));
    const [first, second] = h.dispatchCalls.map((c) =>
      c.params.bundleFingerprint
    );
    assertEquals(second === first, false);
  } finally {
    await Deno.remove(filesRoot, { recursive: true }).catch(() => {});
  }
});

Deno.test("DispatchService: a bundle without binaries keeps the fingerprint of JS plus relPath:hash parts", async () => {
  const filesRoot = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(filesRoot, "a.txt"), "v1");
    const h = createHarness();
    await h.service.executeRemote(stepRequest({
      modelDef: assetDef(
        filesRoot,
        () => ({ additionalFiles: ["a.txt", "gone.txt"], binaries: [] }),
      ),
    }));
    const expected = await textSha256(
      [
        "export const model = 1;",
        `a.txt:${await textSha256("v1")}`,
        "gone.txt:missing",
      ].join("\0"),
    );
    assertEquals(h.dispatchCalls[0].params.bundleFingerprint, expected);
  } finally {
    await Deno.remove(filesRoot, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name:
    "DispatchService: a declared asset that is a symlink, under a symlinked directory, a directory, or outside the files root is not shipped, and is warned about once per fingerprint",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const base = await Deno.makeTempDir();
    const records: LogRecord[] = [];
    await configure({
      sinks: { capture: (record: LogRecord) => records.push(record) },
      loggers: [
        {
          category: ["serve", "dispatch"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
      ],
      reset: true,
    });
    try {
      const filesRoot = join(base, "ext");
      const outside = join(base, "outside");
      const sibling = join(base, "ext-other");
      await Deno.mkdir(join(filesRoot, "dir"), { recursive: true });
      await Deno.mkdir(outside);
      await Deno.mkdir(sibling);
      await Deno.writeTextFile(join(outside, "secret"), "secret");
      await Deno.writeTextFile(join(sibling, "secret"), "secret");
      await Deno.writeTextFile(join(filesRoot, "ok.txt"), "ok");
      await Deno.symlink(join(outside, "secret"), join(filesRoot, "link"), {
        type: "file",
      });
      await Deno.symlink(outside, join(filesRoot, "linked-dir"), {
        type: "dir",
      });
      const h = createHarness();
      const def = assetDef(filesRoot, () => ({
        additionalFiles: ["ok.txt", "link", "dir"],
        binaries: ["linked-dir/secret", "../ext-other/secret"],
      }));
      await h.service.executeRemote(stepRequest({ modelDef: def }));
      await h.service.executeRemote(stepRequest({ modelDef: def }));

      const fingerprint = h.dispatchCalls[0].params.bundleFingerprint;
      assertEquals(
        [...h.bundles.get(fingerprint)!.assetHashes!.keys()],
        ["ok.txt"],
      );
      assertEquals(
        h.bundles.get(fingerprint)!.withheld!.map((a) =>
          `${a.field} ${a.relPath} ${a.reason}`
        ).sort(),
        [
          "additionalFiles dir not a regular file",
          "additionalFiles link a symlink",
          "binaries ../ext-other/secret outside the extension directory",
          "binaries linked-dir/secret outside the extension directory",
        ],
      );
      const reasons = records.map((r) =>
        `${r.properties.relPath} ${r.properties.reason}`
      ).sort();
      assertEquals(reasons, [
        "../ext-other/secret outside the extension directory",
        "dir not a regular file",
        "link a symlink",
        "linked-dir/secret outside the extension directory",
      ]);
    } finally {
      await reset();
      await Deno.remove(base, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("DispatchService: a bundle that cannot be built fails the step and is retried by the next dispatch (swamp-club#3594)", async () => {
  const h = createHarness();
  let fail = true;
  const extensionDef: ModelDefinition = {
    ...builtinModelDef,
    bundleSourceFactory: () =>
      fail
        ? Promise.reject(new Error("stale source"))
        : Promise.resolve("export const model = 1;"),
  };
  await assertRejects(
    () => h.service.executeRemote(stepRequest({ modelDef: extensionDef })),
    Error,
    "stale source",
  );
  assertEquals(h.dispatchCalls.length, 0);

  fail = false;
  await h.service.executeRemote(stepRequest({ modelDef: extensionDef }));
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("DispatchService: remote method error fails the lease and rethrows", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: "boom in method",
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "boom in method",
  );
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "fail"],
  );
  assertEquals(h.transitions[1].inputs.error, "boom in method");
});

Deno.test("DispatchService: a remote method error is scrubbed with the dispatch redactor before the lease and the step see it (swamp-club#3525)", async () => {
  const h = createHarness();
  const secret = `s3cret-${crypto.randomUUID()}`;
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: `method failed holding ${secret}`,
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest({ redactorSeeds: [secret] })),
    Error,
    "method failed holding ***",
  );
  assertEquals(error.message.includes(secret), false);
  const fail = h.transitions.find((t) => t.methodName === "fail");
  assertEquals(fail?.inputs.error, "method failed holding ***");
});

Deno.test("DispatchService: the lease scrub reads the registration's redactor, so a value learned mid-dispatch is masked too (swamp-club#3525, swamp-club#3527)", async () => {
  const h = createHarness();
  const learned = `l3arned-${crypto.randomUUID()}`;
  h.setBehavior((name, params) => {
    // As CapabilityService.resolveSecret does when it delivers a value to a
    // dispatch that shipped no secrets: the redactor is created on the
    // registration, which a local copy taken at dispatch time never sees.
    const active = h.dispatches.forDispatch(name, params.dispatchId);
    if (!active) throw new Error("dispatch is not registered");
    (active.redactor ??= new SecretRedactor()).addSecret(learned);
    return Promise.resolve({
      status: "error",
      error: `method failed holding ${learned}`,
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "method failed holding ***",
  );
  const fail = h.transitions.find((t) => t.methodName === "fail");
  assertEquals(fail?.inputs.error, "method failed holding ***");
});

Deno.test("DispatchService: a remote method error with a code is rethrown as a UserError with that code (swamp-club#3773)", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: "intentional failure",
      errorCode: "auth_failed",
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    UserError,
    "intentional failure",
  );
  assertEquals(error.code, "auth_failed");
});

Deno.test("DispatchService: a remote method error code is scrubbed with the dispatch redactor", async () => {
  const h = createHarness();
  const secret = `s3cret-${crypto.randomUUID()}`;
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: `method failed holding ${secret}`,
      errorCode: `failed_${secret}`,
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest({ redactorSeeds: [secret] })),
    UserError,
    "method failed holding ***",
  );
  assertEquals(error.code, "failed_***");
});

Deno.test("DispatchService: a remote method error without a code is rethrown as a plain Error", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: "boom in method",
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "boom in method",
  );
  assertEquals(error instanceof UserError, false);
});

Deno.test("DispatchService: remote method error keeps the worker's marked paths (swamp-club#2830)", async () => {
  const h = createHarness();
  const path = "/srv/acme/final report";
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: `cannot read ${path}`,
      errorPaths: [path],
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "cannot read",
  );
  assertEquals(errorPaths(error), [path]);
});

const FAILED_OUTPUT = {
  dataId: "d-failed",
  version: 3,
  name: "result",
  specName: "result",
  type: "resource" as const,
};

Deno.test("DispatchService: a remote method error carries the outputs the worker wrote before failing", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: "Command exited with code 1",
      outputs: [FAILED_OUTPUT],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "Command exited with code 1",
  );
  assertEquals(remoteOutputsOf(error), [FAILED_OUTPUT]);
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "fail"],
  );
});

Deno.test("DispatchService: a coded remote method error keeps its class, code and paths alongside the outputs", async () => {
  const h = createHarness();
  const path = "/srv/acme/diag";
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: `failed reading ${path}`,
      errorCode: "diag_failed",
      errorPaths: [path],
      outputs: [FAILED_OUTPUT],
      logs: [],
      durationMs: 1,
    })
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    UserError,
    "failed reading",
  );
  assertEquals(error.code, "diag_failed");
  assertEquals(errorPaths(error), [path]);
  assertEquals(remoteOutputsOf(error), [FAILED_OUTPUT]);
});

Deno.test("DispatchService: no-match placement queues then times out", async () => {
  const h = createHarness({ queueTimeoutMs: 100 });
  await assertRejects(
    () =>
      h.service.executeRemote(
        stepRequest({
          placement: { labels: { gpu: "true" }, platform: "linux" },
        }),
      ),
    Error,
    "Timed out waiting for a worker matching",
  );
  const leaseTransitions = h.transitions.filter((t) =>
    t.typeArg === "swamp/step-lease"
  );
  assertEquals(leaseTransitions.length, 0);
});

Deno.test("DispatchService: per-step queueTimeout overrides serve-level default", async () => {
  const h = createHarness({ queueTimeoutMs: 60_000 });
  await assertRejects(
    () =>
      h.service.executeRemote(
        stepRequest({
          placement: {
            labels: { gpu: "true" },
            platform: "linux",
            queueTimeoutMs: 100,
          },
        }),
      ),
    Error,
    "Timed out waiting for a worker matching",
  );
  const leaseTransitions = h.transitions.filter((t) =>
    t.typeArg === "swamp/step-lease"
  );
  assertEquals(leaseTransitions.length, 0);
});

Deno.test("DispatchService: queues while eligible workers are busy", async () => {
  const h = createHarness();
  const gate = Promise.withResolvers<void>();
  let firstStarted = false;
  h.setBehavior(async () => {
    firstStarted = true;
    await gate.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });

  const first = h.service.executeRemote(stepRequest({ stepName: "one" }));
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(firstStarted, true);

  h.setBehavior(() =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    })
  );
  const second = h.service.executeRemote(stepRequest({ stepName: "two" }));
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(h.dispatchCalls.length, 1);

  gate.resolve();
  h.service.notifyWorkerIdle(snapshot({ name: "w1" }));
  await first;
  await second;
  assertEquals(h.dispatchCalls.length, 2);
});

Deno.test("DispatchService: queue wait times out with a clear error", async () => {
  const h = createHarness({
    workers: [
      snapshot({
        name: "w1",
        status: "busy",
        activeDispatchIds: ["d-existing"],
        capacity: 1,
      }),
    ],
    queueTimeoutMs: 50,
  });
  await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "Timed out waiting",
  );
});

Deno.test("DispatchService: no-write drop re-dispatches; lease expires", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
  });
  let attempts = 0;
  h.setBehavior((name) => {
    attempts++;
    if (attempts === 1) {
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return Promise.reject(new ChannelClosedError("control socket closed"));
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  const result = await h.service.executeRemote(stepRequest());
  assertEquals(result.durationMs, 1);
  assertEquals(attempts, 2);
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1", "w2"]);
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "expire", "acquire", "complete"],
  );
});

Deno.test("DispatchService: write-then-drop fails the run", async () => {
  const h = createHarness();
  h.setBehavior(async (name, params) => {
    await h.service.recordFirstWrite({
      workerName: name,
      dispatchId: params.dispatchId,
      leaseId: params.leaseId,
      modelDef: builtinModelDef,
      modelType: MODEL_TYPE,
      modelId: "m-1",
      methodName: "run",
      definitionName: "test-def",
      definitionTags: {},
    });
    h.pool.delete(name);
    h.service.notifyGraceExpired(snapshot({ name }));
    return Promise.reject(new ChannelClosedError("control socket closed"));
  });

  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "write-then-drop",
  );
  // no result arrived, so there are no outputs to tell apart from a real exit
  assertEquals(remoteOutputsOf(error), []);
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "mark_writes", "fail"],
  );
});

Deno.test("DispatchService: recordFirstWrite marks the lease exactly once", async () => {
  const h = createHarness();
  const dispatch = {
    workerName: "w1",
    dispatchId: "d-x",
    leaseId: "l-x",
    modelDef: builtinModelDef,
    modelType: MODEL_TYPE,
    modelId: "m-1",
    methodName: "run",
    definitionName: "test-def",
    definitionTags: {},
  };
  await h.service.recordFirstWrite(dispatch);
  await h.service.recordFirstWrite(dispatch);
  assertEquals(
    h.transitions.filter((t) => t.methodName === "mark_writes").length,
    1,
  );
});

Deno.test("DispatchService: declaredWrites pre-marks dispatch as write-bearing", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
  });
  let attempts = 0;
  h.setBehavior((name) => {
    attempts++;
    if (attempts === 1) {
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return Promise.reject(new ChannelClosedError("control socket closed"));
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  await assertRejects(
    () => h.service.executeRemote(stepRequest({ declaredWrites: true })),
    Error,
    "write-then-drop",
  );
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "mark_writes", "fail"],
  );
  assertEquals(attempts, 1);
});

Deno.test("DispatchService: declaredWrites false behaves like no declaration", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
  });
  let attempts = 0;
  h.setBehavior((name) => {
    attempts++;
    if (attempts === 1) {
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return Promise.reject(new ChannelClosedError("control socket closed"));
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  const result = await h.service.executeRemote(
    stepRequest({ declaredWrites: false }),
  );
  assertEquals(result.durationMs, 1);
  assertEquals(attempts, 2);
});

Deno.test("DispatchService: abort during queue wait rejects", async () => {
  const h = createHarness({
    workers: [
      snapshot({
        name: "w1",
        status: "busy",
        activeDispatchIds: ["d-existing"],
        capacity: 1,
      }),
    ],
  });
  const controller = new AbortController();
  const pending = h.service.executeRemote(
    stepRequest({ signal: controller.signal }),
  );
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  await assertRejects(() => pending, DOMException);
});

Deno.test("DispatchService: settled waits for the queue records a step writes without waiting (swamp-club#3954)", async () => {
  let openEnqueue = () => {};
  const enqueueGate = new Promise<void>((resolve) => {
    openEnqueue = resolve;
  });
  const h = createHarness({
    workers: [],
    holdTransition: (methodName) =>
      methodName === "enqueue" ? enqueueGate : Promise.resolve(),
  });
  const controller = new AbortController();
  const pending = h.service.executeRemote(
    stepRequest({ signal: controller.signal }),
  );
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "enqueue"),
    "the step to queue",
  );
  controller.abort();
  await assertRejects(() => pending, DOMException);

  const order: string[] = [];
  const settling = h.service.settled().then(() => order.push("settled"));
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(order, []);

  openEnqueue();
  await settling;
  assertEquals(order, ["settled"]);
  assertEquals(
    h.transitions.map((t) => t.methodName).filter((m) =>
      m === "enqueue" || m === "cancel"
    ),
    ["enqueue", "cancel"],
  );
});

Deno.test("DispatchService: cancelled dispatch fails the lease and rejects with AbortError", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.reject(
      new RpcError({ code: "cancelled", message: "aborted on worker" }),
    )
  );
  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    DOMException,
    "cancelled",
  );
  assertEquals(error.name, "AbortError");
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "fail"],
  );
});

Deno.test("DispatchService: worker_busy desync re-queues instead of failing the run", async () => {
  const h = createHarness();
  let attempts = 0;
  h.setBehavior(() => {
    attempts++;
    if (attempts === 1) {
      queueMicrotask(() =>
        h.service.notifyWorkerIdle(snapshot({ name: "w1" }))
      );
      return Promise.reject(
        new RpcError({
          code: "worker_busy",
          message: "Worker is already executing a dispatch",
        }),
      );
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  const result = await h.service.executeRemote(stepRequest());
  assertEquals(result.durationMs, 1);
  assertEquals(attempts, 2);
  assertEquals(
    h.transitions.map((t) => t.methodName),
    ["acquire", "expire", "acquire", "complete"],
  );
});

Deno.test("DispatchService: wake-on-enroll dispatches to newly enrolled worker", async () => {
  const h = createHarness({ workers: [], queueTimeoutMs: 5_000 });
  const pending = h.service.executeRemote(
    stepRequest({ placement: { platform: "linux" } }),
  );
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(h.dispatchCalls.length, 0);

  h.pool.set("new-worker", snapshot({ name: "new-worker" }));
  h.service.notifyWorkerEnrolled(snapshot({ name: "new-worker" }));
  const result = await pending;
  assertEquals(h.dispatchCalls.length, 1);
  assertEquals(h.dispatchCalls[0].name, "new-worker");
  assertEquals(result.outputs.length, 1);
});

Deno.test("DispatchService: timeout error contains placement description", async () => {
  const h = createHarness({ queueTimeoutMs: 100 });
  const error = await assertRejects(
    () =>
      h.service.executeRemote(
        stepRequest({
          placement: { labels: { gpu: "true" }, platform: "linux/aarch64" },
        }),
      ),
    Error,
  );
  assertStringIncludes(error.message, "gpu=true");
  assertStringIncludes(error.message, "linux/aarch64");
});

Deno.test("DispatchService: forwards trace headers and reports the executing worker", async () => {
  const h = createHarness();
  const result = await h.service.executeRemote(
    stepRequest({
      traceHeaders: { traceparent: "00-abc-def-01" },
    } as Partial<RemoteStepRequest>),
  );
  assertEquals(
    h.dispatchCalls[0].params.execution.traceHeaders,
    { traceparent: "00-abc-def-01" },
  );
  assertEquals(result.workerName, "w1");
});

function lockHandOffs(options: { failEnd?: Error } = {}) {
  let generation = 1;
  const log: string[] = [];
  const endSignals: Array<AbortSignal | undefined> = [];
  const beginLockHandOff: NonNullable<RemoteStepRequest["beginLockHandOff"]> =
    () => {
      const nonce = `nonce-${generation}`;
      log.push(`begin ${nonce}`);
      return Promise.resolve({
        lent: { pid: 4242, hostname: "host-a", lockIds: [nonce] },
        end: (signal) => {
          log.push(`end ${nonce}`);
          endSignals.push(signal);
          generation++;
          return options.failEnd
            ? Promise.reject(options.failEnd)
            : Promise.resolve();
        },
      });
    };
  return { beginLockHandOff, log, endSignals };
}

Deno.test("DispatchService: lends the step's locks to the attempt, and nothing when the step holds no lock", async () => {
  const h = createHarness();
  const { beginLockHandOff, log } = lockHandOffs();

  await h.service.executeRemote(stepRequest({ beginLockHandOff }));
  await h.service.executeRemote(stepRequest());

  assertEquals(h.dispatchCalls[0].params.lockHolder, {
    pid: 4242,
    hostname: "host-a",
    lockIds: ["nonce-1"],
  });
  assertEquals(h.dispatchCalls[1].params.lockHolder, undefined);
  assertEquals(log, ["begin nonce-1", "end nonce-1"]);
});

Deno.test("DispatchService: a re-dispatch after a lost worker is a new hand-off with re-keyed locks (swamp-club#3111)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
  });
  const { beginLockHandOff, log } = lockHandOffs();
  let attempts = 0;
  h.setBehavior((name) => {
    attempts++;
    if (attempts === 1) {
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return Promise.reject(new ChannelClosedError("control socket closed"));
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  await h.service.executeRemote(stepRequest({ beginLockHandOff }));

  // The first attempt's hand-off ended before the second began, so the
  // nonce the lost runner holds matches no lock the retry runs under.
  assertEquals(log, [
    "begin nonce-1",
    "end nonce-1",
    "begin nonce-2",
    "end nonce-2",
  ]);
  assertEquals(
    h.dispatchCalls.map((call) => call.params.lockHolder?.lockIds),
    [["nonce-1"], ["nonce-2"]],
  );
});

Deno.test("DispatchService: a cancelled dispatch ends its hand-off and stays cancelled when the locks cannot be taken back", async () => {
  const h = createHarness();
  const { beginLockHandOff, log, endSignals } = lockHandOffs({
    failEnd: new Error("structural command still working"),
  });
  const controller = new AbortController();
  h.setBehavior(() => {
    controller.abort();
    return Promise.reject(
      new RpcError({ code: "cancelled", message: "aborted on worker" }),
    );
  });

  const error = await assertRejects(
    () =>
      h.service.executeRemote(
        stepRequest({ beginLockHandOff, signal: controller.signal }),
      ),
    DOMException,
  );
  assertEquals(error.name, "AbortError");
  // one attempt: a cancelled step is not dispatched again; its end is given the
  // step's signal, so the reclaim does not wait
  assertEquals(log, ["begin nonce-1", "end nonce-1"]);
  assertEquals(h.dispatchCalls.length, 1);
  assertEquals(endSignals, [controller.signal]);
});

Deno.test("DispatchService: an attempt that succeeded still fails when its locks cannot be taken back, even if the step was cancelled meanwhile", async () => {
  const h = createHarness();
  const controller = new AbortController();
  const failure = new Error("structural command still working");
  const endSignals: Array<AbortSignal | undefined> = [];
  const beginLockHandOff: NonNullable<RemoteStepRequest["beginLockHandOff"]> =
    () =>
      Promise.resolve({
        lent: { pid: 4242, hostname: "host-a", lockIds: ["nonce-1"] },
        end: (signal) => {
          endSignals.push(signal);
          controller.abort();
          return Promise.reject(failure);
        },
      });

  const error = await assertRejects(() =>
    h.service.executeRemote(
      stepRequest({ beginLockHandOff, signal: controller.signal }),
    )
  );
  assertEquals(error, failure);
  // It has a result to write, so its reclaim is not cut short by a cancel.
  assertEquals(endSignals, [undefined]);
});

Deno.test("DispatchService: an attempt whose locks cannot be taken back fails the step instead of returning", async () => {
  const h = createHarness();
  const { beginLockHandOff } = lockHandOffs({
    failEnd: new Error("structural command still working"),
  });

  await assertRejects(
    () => h.service.executeRemote(stepRequest({ beginLockHandOff })),
    Error,
    "structural command still working",
  );
});

Deno.test("DispatchService: records the dispatch's trace headers for the data plane", async () => {
  const h = createHarness();
  let recorded: Readonly<Record<string, string>> | undefined;
  h.setBehavior(() => {
    recorded = h.dispatches.forWorker("w1")[0]?.traceHeaders;
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await h.service.executeRemote(
    stepRequest({
      traceHeaders: { traceparent: "00-abc-def-01" },
    } as Partial<RemoteStepRequest>),
  );
  assertEquals(recorded, { traceparent: "00-abc-def-01" });
});

Deno.test("DispatchService: a dispatch records the run's vault scope; lease transitions run outside it (swamp-club#2676)", async () => {
  const h = createHarness();
  const access = RunVaultAccess.create({ allowedVaults: ["roomcontrol"] });
  let recorded: RunVaultAccess | undefined;
  h.setBehavior(() => {
    recorded = h.dispatches.forWorker("w1")[0]?.vaultAccess;
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await runWithVaultAccess(
    access,
    () => h.service.executeRemote(stepRequest()),
  );
  assertEquals(recorded, access);
  assertEquals(h.transitionScopes.length > 0, true);
  assertEquals(h.transitionScopes.every((s) => s === undefined), true);
});

Deno.test("DispatchService: worker_draining re-queues instead of failing the run", async () => {
  const h = createHarness();
  let attempts = 0;
  h.setBehavior(() => {
    attempts++;
    if (attempts === 1) {
      queueMicrotask(() =>
        h.service.notifyWorkerIdle(snapshot({ name: "w1" }))
      );
      return Promise.reject(
        new RpcError({
          code: "worker_draining",
          message: "Worker is draining — no new dispatches accepted",
        }),
      );
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  const result = await h.service.executeRemote(stepRequest());
  assertEquals(result.durationMs, 1);
  assertEquals(attempts, 2);
});

Deno.test("executeRemote: emits target_disconnected event for grace-window disconnected worker", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1", connected: false, status: "idle" }),
    ],
    queueTimeoutMs: 100,
  });
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { target: "w1" },
        onEvent: (event) => events.push(event),
      })),
    Error,
    "Timed out",
  );
  const disconnectedEvents = events.filter(
    (e) => e.kind === "target_disconnected",
  );
  assertEquals(disconnectedEvents.length, 1);
  assertEquals(disconnectedEvents[0].target, "w1");
});

Deno.test("executeRemote: no target_disconnected event for connected worker", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", connected: true, status: "idle" })],
  });
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  await h.service.executeRemote(stepRequest({
    placement: { target: "w1" },
    onEvent: (event) => events.push(event),
  }));
  const disconnectedEvents = events.filter(
    (e) => e.kind === "target_disconnected",
  );
  assertEquals(disconnectedEvents.length, 0);
});

Deno.test("executeRemote: no target_disconnected event without explicit target", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", connected: true, status: "idle" })],
  });
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux" },
    onEvent: (event) => events.push(event),
  }));
  const disconnectedEvents = events.filter(
    (e) => e.kind === "target_disconnected",
  );
  assertEquals(disconnectedEvents.length, 0);
});

Deno.test("executeRemote: forwards the worker's console capture as output events (swamp-club#3080)", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: ["first", "second"],
      durationMs: 3,
    })
  );
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  await h.service.executeRemote(stepRequest({
    onEvent: (event) => events.push(event),
  }));

  assertEquals(events.filter((e) => e.kind === "method_event"), [
    {
      kind: "method_event",
      event: { type: "output", line: "first", stream: "stdout", level: "info" },
    },
    {
      kind: "method_event",
      event: {
        type: "output",
        line: "second",
        stream: "stdout",
        level: "info",
      },
    },
  ]);
});

Deno.test("executeRemote: forwards the worker's console capture when the dispatch failed (swamp-club#3080)", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "error",
      error: "boom",
      outputs: [],
      logs: ["before the failure"],
      durationMs: 3,
    })
  );
  const events: Array<{ kind: string; [key: string]: unknown }> = [];
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        onEvent: (event) => events.push(event),
      })),
    Error,
    "boom",
  );

  assertEquals(
    events.filter((e) => e.kind === "method_event").map((e) =>
      (e.event as { line: string }).line
    ),
    ["before the failure"],
  );
});

Deno.test("executeRemote: a listener that throws on console output does not fail the dispatch (swamp-club#3080)", async () => {
  const h = createHarness();
  h.setBehavior(() =>
    Promise.resolve({
      status: "success",
      outputs: [],
      logs: ["first", "second"],
      durationMs: 3,
    })
  );
  let calls = 0;
  const result = await h.service.executeRemote(stepRequest({
    onEvent: (event) => {
      if (event.kind !== "method_event") return;
      calls++;
      throw new Error("client went away");
    },
  }));

  assertEquals(result.workerName, "w1");
  assertEquals(calls, 1);
  assertEquals(h.transitions.at(-1)?.methodName, "complete");
});

Deno.test("executeRemote: affinity pins subsequent steps to the same worker", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  const affinityKey = "run-1:job-build";

  const r1 = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-1",
  }));

  const r2 = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-2",
  }));

  assertEquals(r1.workerName, r2.workerName);
  assertEquals(h.dispatchCalls[0].name, h.dispatchCalls[1].name);
});

Deno.test("executeRemote: affinity fails when pinned worker disconnects", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  const affinityKey = "run-2:job-deploy";

  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-1",
  }));

  const pinnedWorker = h.dispatchCalls[0].name;
  const entry = h.pool.get(pinnedWorker)!;
  h.pool.set(pinnedWorker, { ...entry, connected: false });

  const error = await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { labels: {}, platform: "linux", affinityKey },
        stepName: "step-2",
      })),
    WorkerAffinityLostError,
  );
  assertStringIncludes(error.message, "affinity group");
  assertStringIncludes(error.message, affinityKey);
});

Deno.test("executeRemote: releaseAffinity clears pin", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  const affinityKey = "run-3:job-test";

  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
  }));

  h.service.releaseAffinity(affinityKey);

  const r2 = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
  }));

  assertEquals(typeof r2.workerName, "string");
});

const OK_RESULT: DispatchResult = {
  status: "success",
  outputs: [],
  logs: [],
  durationMs: 1,
};

Deno.test("executeRemote: first affinity step re-dispatches when its worker is lost before the pin binds (swamp-club#3156)", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  const affinityKey = "run-4:job-build";

  let callCount = 0;
  h.setBehavior((name) => {
    callCount++;
    if (callCount === 1) {
      h.pool.delete(name);
      throw new ChannelClosedError("socket dropped");
    }
    return Promise.resolve(OK_RESULT);
  });

  const lost = h.dispatchCalls;
  const result = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-1",
  }));
  assertEquals(callCount, 2);
  assertEquals(result.workerName !== lost[0].name, true);

  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-2",
  }));
  assertEquals(h.dispatchCalls[2].name, result.workerName);
});

Deno.test("executeRemote: first affinity step with declared writes fails when its worker is lost", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  let callCount = 0;
  h.setBehavior((name) => {
    callCount++;
    h.pool.delete(name);
    throw new ChannelClosedError("socket dropped");
  });

  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: {
          labels: {},
          platform: "linux",
          affinityKey: "run-4:job-w",
        },
        declaredWrites: true,
      })),
    WorkerAffinityLostError,
  );
  assertEquals(callCount, 1);
});

Deno.test("executeRemote: affinity worker lost mid-dispatch after the pin binds fails instead of re-dispatching", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  const affinityKey = "run-4:job-bound";
  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-1",
  }));

  let callCount = 0;
  h.setBehavior(() => {
    callCount++;
    throw new ChannelClosedError("socket dropped");
  });
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { labels: {}, platform: "linux", affinityKey },
        stepName: "step-2",
      })),
    WorkerAffinityLostError,
  );
  assertEquals(callCount, 1);
});

Deno.test("executeRemote: affinity fails at once when the pinned worker is draining (swamp-club#3156)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
    queueTimeoutMs: 60_000,
  });
  const affinityKey = "run-5:job-drain";
  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
  }));
  const pinned = h.dispatchCalls[0].name;
  h.pool.set(pinned, { ...h.pool.get(pinned)!, status: "draining" });

  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { labels: {}, platform: "linux", affinityKey },
        stepName: "step-2",
      })),
    WorkerAffinityLostError,
  );
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: a queued affinity step fails when its pinned worker starts draining (swamp-club#3156)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
    queueTimeoutMs: 60_000,
  });
  const affinityKey = "run-6:job-drain";
  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
  }));
  const pinned = h.dispatchCalls[0].name;
  h.pool.set(pinned, {
    ...h.pool.get(pinned)!,
    status: "busy",
    activeDispatchIds: ["other"],
  });

  let queued = false;
  const step = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-2",
    onEvent: (event) => {
      if (event.kind === "queued") queued = true;
    },
  }));
  step.catch(() => {});
  await waitFor(() => queued, "step-2 queued behind its busy pinned worker");

  const draining = { ...h.pool.get(pinned)!, status: "draining" as const };
  h.pool.set(pinned, draining);
  h.service.notifyWorkerDraining(draining);

  await assertRejects(() => step, WorkerAffinityLostError);
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: a queued affinity step dispatches to its pinned worker once it is free", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
    queueTimeoutMs: 60_000,
  });
  const affinityKey = "run-7:job-busy";
  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
  }));
  const pinned = h.dispatchCalls[0].name;
  h.pool.set(pinned, {
    ...h.pool.get(pinned)!,
    status: "busy",
    activeDispatchIds: ["other"],
  });

  let queued = false;
  const step = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-2",
    onEvent: (event) => {
      if (event.kind === "queued") queued = true;
    },
  }));
  await waitFor(() => queued, "step-2 queued behind its busy pinned worker");

  const idle = snapshot({ name: pinned });
  h.pool.set(pinned, idle);
  h.service.notifyWorkerIdle(idle);

  const result = await step;
  assertEquals(result.workerName, pinned);
});

Deno.test("executeRemote: a refused affinity step fails when its pinned worker has left, and re-queues when it is only busy", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
    queueTimeoutMs: 60_000,
  });
  const affinityKey = "run-8:job-refused";
  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
  }));
  const pinned = h.dispatchCalls[0].name;

  let attempts = 0;
  h.setBehavior(() => {
    attempts++;
    if (attempts === 1) {
      // A macrotask, so the wake lands after the step starts waiting.
      setTimeout(() => h.service.notifyWorkerIdle(snapshot({ name: pinned })));
      return Promise.reject(
        new RpcError({ code: "worker_busy", message: "at capacity" }),
      );
    }
    return Promise.resolve(OK_RESULT);
  });
  const retried = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "step-2",
  }));
  assertEquals(retried.workerName, pinned);
  assertEquals(attempts, 2);

  h.setBehavior((name) => {
    h.pool.delete(name);
    return Promise.reject(new WorkerNotDispatchableError(name, "not_in_pool"));
  });
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { labels: {}, platform: "linux", affinityKey },
        stepName: "step-3",
      })),
    WorkerAffinityLostError,
  );
});

// a failed first affinity step settles waiting steps by why it failed, never as
// a lost worker named 'unknown'; w2 has more free capacity so an unbound step
// picks it, a bound one goes to w1
function affinityFailureHarness(options?: { w1ProtocolVersion?: number }) {
  return createHarness({
    workers: [
      snapshot({
        name: "w1",
        protocolVersion: options?.w1ProtocolVersion ?? REMOTE_PROTOCOL_VERSION,
      }),
      snapshot({ name: "w2", capacity: 2 }),
    ],
    queueTimeoutMs: 60_000,
  });
}

const VALIDATION_FAILED: DispatchResult = {
  ...OK_RESULT,
  status: "error",
  error: "Method arguments validation failed: Too small",
};

Deno.test("executeRemote: a waiting affinity step runs on the worker its first step failed on (swamp-club#4113)", async () => {
  const h = affinityFailureHarness();
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const firstHeld = Promise.withResolvers<void>();
  h.setBehavior(async (name) => {
    if (h.dispatchCalls.length === 1) {
      await firstHeld.promise;
      return VALIDATION_FAILED;
    }
    assertEquals(name, "w1");
    return OK_RESULT;
  });

  const bad = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
    stepName: "bad",
  }));
  const good = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "good",
  }));
  await waitFor(() => h.dispatchCalls.length === 1, "the first step sent");
  firstHeld.resolve();

  const error = await assertRejects(() => bad, Error);
  assertStringIncludes(error.message, "Method arguments validation failed");
  const result = await good;
  assertEquals(result.workerName, "w1");
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1", "w1"]);
});

Deno.test("executeRemote: a version 5 first affinity step refused in its frame binds its waiting step to the chosen worker (swamp-club#4113)", async () => {
  const h = affinityFailureHarness({ w1ProtocolVersion: 5 });
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const frameHeld = Promise.withResolvers<void>();
  let framesBuilt = 0;

  const bad = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
    stepName: "bad",
    legacyDelivery: async () => {
      framesBuilt++;
      await frameHeld.promise;
      throw new Error("Method arguments validation failed: Too small");
    },
  }));
  const good = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "good",
  }));
  await waitFor(() => framesBuilt === 1, "the first step's frame building");
  frameHeld.resolve();

  await assertRejects(() => bad, Error, "Method arguments validation failed");
  const result = await good;
  assertEquals(result.workerName, "w1");
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1"]);
});

Deno.test("executeRemote: a later affinity step runs on the worker a failed first step bound (swamp-club#4113)", async () => {
  const h = affinityFailureHarness();
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  h.setBehavior(() => Promise.resolve(VALIDATION_FAILED));
  await assertRejects(() =>
    h.service.executeRemote(stepRequest({
      placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
      stepName: "bad",
    }))
  );

  h.setBehavior(() => Promise.resolve(OK_RESULT));
  const result = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "after",
  }));
  assertEquals(result.workerName, "w1");
});

Deno.test("executeRemote: a waiting affinity step takes the place of a first step cancelled while queued (swamp-club#4113)", async () => {
  const h = createHarness({ workers: [], queueTimeoutMs: 60_000 });
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const cancel = new AbortController();
  const queued: string[] = [];
  const request = (stepName: string, signal?: AbortSignal) =>
    stepRequest({
      placement: { labels: {}, platform: "linux", affinityKey },
      stepName,
      signal,
      onEvent: (event) => {
        if (event.kind === "queued") queued.push(stepName);
      },
    });

  const first = h.service.executeRemote(request("first", cancel.signal));
  const waiting = h.service.executeRemote(request("waiting"));
  await waitFor(() => queued.includes("first"), "the first step queued");
  assertEquals(queued, ["first"]);
  cancel.abort();
  await assertRejects(() => first);
  await waitFor(() => queued.includes("waiting"), "the waiting step queued");

  const worker = snapshot({ name: "w1" });
  h.pool.set("w1", worker);
  h.service.notifyWorkerEnrolled(worker);
  const result = await waiting;
  assertEquals(result.workerName, "w1");
});

Deno.test("executeRemote: a worker that refused a first affinity step does not bind its waiting step (swamp-club#4113)", async () => {
  const h = affinityFailureHarness();
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const cancel = new AbortController();
  let refusals = 0;
  h.setBehavior((name) => {
    if (name === "w1") {
      refusals++;
      return Promise.reject(
        new RpcError({ code: "worker_busy", message: "at capacity" }),
      );
    }
    return Promise.resolve(OK_RESULT);
  });

  const first = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
    stepName: "first",
    signal: cancel.signal,
  }));
  const waiting = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "waiting",
  }));
  await waitFor(() => refusals === 1, "w1 refused the first step");
  cancel.abort();
  await assertRejects(() => first);

  const result = await waiting;
  assertEquals(result.workerName, "w2");
  assertEquals(refusals, 1);
});

Deno.test("executeRemote: a first affinity step that loses its worker after writing fails its waiting step naming that worker (swamp-club#4113)", async () => {
  const h = affinityFailureHarness();
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const firstHeld = Promise.withResolvers<void>();
  h.setBehavior(async (name) => {
    await firstHeld.promise;
    h.pool.delete(name);
    throw new ChannelClosedError("socket dropped");
  });

  const first = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
    stepName: "first",
    declaredWrites: true,
  }));
  const waiting = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "waiting",
  }));
  await waitFor(() => h.dispatchCalls.length === 1, "the first step sent");
  firstHeld.resolve();

  await assertRejects(() => first, WorkerAffinityLostError);
  const error = await assertRejects(() => waiting, WorkerAffinityLostError);
  assertEquals(error.workerName, "w1");
  assertEquals(error.affinityKey, affinityKey);
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: a waiting affinity step fails as a lost pin when the worker its first step failed on has left (swamp-club#4113)", async () => {
  const h = affinityFailureHarness();
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const firstHeld = Promise.withResolvers<void>();
  h.setBehavior(async (name) => {
    await firstHeld.promise;
    h.pool.set(name, { ...h.pool.get(name)!, connected: false });
    return VALIDATION_FAILED;
  });

  const bad = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
    stepName: "bad",
  }));
  const good = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "good",
  }));
  await waitFor(() => h.dispatchCalls.length === 1, "the first step sent");
  firstHeld.resolve();

  await assertRejects(() => bad, Error, "Method arguments validation failed");
  const error = await assertRejects(() => good, WorkerAffinityLostError);
  assertEquals(error.workerName, "w1");
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: an affinity group released while its first step runs is not bound again (swamp-club#4113)", async () => {
  const h = affinityFailureHarness();
  const affinityKey = `run-${crypto.randomUUID()}:job-j`;
  const firstHeld = Promise.withResolvers<void>();
  h.setBehavior(async () => {
    if (h.dispatchCalls.length === 1) await firstHeld.promise;
    return OK_RESULT;
  });

  const first = h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey, target: "w1" },
    stepName: "first",
  }));
  await waitFor(() => h.dispatchCalls.length === 1, "the first step sent");
  h.service.releaseAffinity(affinityKey);
  firstHeld.resolve();
  assertEquals((await first).workerName, "w1");

  const later = await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux", affinityKey },
    stepName: "later",
  }));
  assertEquals(later.workerName, "w2");
});

Deno.test("executeRemote: an unbound first affinity step queues when the only worker is draining", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", status: "draining" })],
    queueTimeoutMs: 50,
  });
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: {
          labels: {},
          platform: "linux",
          affinityKey: "run-9:job-first",
        },
      })),
    Error,
    "Timed out waiting for a worker",
  );
  assertEquals(h.dispatchCalls.length, 0);
});

function slotPool(): WorkerSnapshot[] {
  return [
    snapshot({ name: "w1", labels: { pool: "worker", slot: "a" } }),
    snapshot({ name: "w2", labels: { pool: "worker", slot: "b" } }),
  ];
}

async function pinToW2(
  h: ReturnType<typeof createHarness>,
  affinityKey: string,
): Promise<void> {
  const first = await h.service.executeRemote(stepRequest({
    placement: { labels: { pool: "worker", slot: "b" }, affinityKey },
    stepName: "pin",
  }));
  assertEquals(first.workerName, "w2");
}

Deno.test("executeRemote: a pinned step fails when the pinned worker lacks one of its labels (swamp-club#4122)", async () => {
  const h = createHarness({ workers: slotPool() });
  const affinityKey = "run-10:job-labels";
  await pinToW2(h, affinityKey);

  const error = await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { labels: { pool: "worker", slot: "a" }, affinityKey },
        stepName: "bad",
      })),
    AffinityPlacementMismatchError,
  );
  assertStringIncludes(error.message, "'w2'");
  assertStringIncludes(error.message, affinityKey);
  assertStringIncludes(error.message, "label slot=a");
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: a pinned step fails when the pinned worker is not its platform (swamp-club#4122)", async () => {
  const h = createHarness({ workers: slotPool() });
  const affinityKey = "run-11:job-platform";
  await pinToW2(h, affinityKey);

  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { platform: "windows", affinityKey },
        stepName: "bad",
      })),
    AffinityPlacementMismatchError,
    "platform 'windows'",
  );
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: a pinned step fails when its own target names another worker (swamp-club#4122)", async () => {
  const h = createHarness({ workers: slotPool() });
  const affinityKey = "run-12:job-target";
  await pinToW2(h, affinityKey);

  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { target: "w1", affinityKey },
        stepName: "bad",
      })),
    AffinityPlacementMismatchError,
    "target 'w1'",
  );
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("executeRemote: a pinned step runs when the pinned worker meets its placement (swamp-club#4122)", async () => {
  const h = createHarness({ workers: slotPool() });
  const affinityKey = "run-13:job-match";
  await pinToW2(h, affinityKey);

  for (
    const placement of [
      { labels: { pool: "worker" } },
      { target: "w2" },
      { target: "uuid-w2" },
      // A target stands in for labels it also inherits, as in scheduling.
      { target: "w2", labels: { pool: "build" } },
      { platform: "linux/x86_64" },
    ]
  ) {
    const result = await h.service.executeRemote(stepRequest({
      placement: { ...placement, affinityKey },
    }));
    assertEquals(result.workerName, "w2");
  }
});

Deno.test("executeRemote: a step waiting on its group's first dispatch fails when that pins a worker it does not match, and the pin holds (swamp-club#4122)", async () => {
  const h = createHarness({ workers: slotPool() });
  const affinityKey = "run-14:job-race";
  const release = Promise.withResolvers<void>();
  h.setBehavior(async () => {
    await release.promise;
    return OK_RESULT;
  });

  const good = h.service.executeRemote(stepRequest({
    placement: { labels: { pool: "worker", slot: "b" }, affinityKey },
    stepName: "good",
  }));
  await waitFor(() => h.dispatchCalls.length === 1, "good to dispatch");
  const bad = h.service.executeRemote(stepRequest({
    placement: { labels: { pool: "worker", slot: "a" }, affinityKey },
    stepName: "bad",
  }));
  release.resolve();

  assertEquals((await good).workerName, "w2");
  await assertRejects(() => bad, AffinityPlacementMismatchError, "slot=a");
  assertEquals(h.dispatchCalls.length, 1);

  const later = await h.service.executeRemote(stepRequest({
    placement: { labels: { pool: "worker" }, affinityKey },
    stepName: "later",
  }));
  assertEquals(later.workerName, "w2");
});

Deno.test("executeRemote: a queued pinned step fails when its worker re-enrolls with labels it does not match (swamp-club#4122)", async () => {
  const h = createHarness({ workers: slotPool(), queueTimeoutMs: 60_000 });
  const affinityKey = "run-15:job-reenroll";
  await pinToW2(h, affinityKey);
  h.pool.set("w2", {
    ...h.pool.get("w2")!,
    status: "busy",
    activeDispatchIds: ["other"],
  });

  let queued = false;
  const step = h.service.executeRemote(stepRequest({
    placement: { labels: { pool: "worker", slot: "b" }, affinityKey },
    stepName: "step-2",
    onEvent: (event) => {
      if (event.kind === "queued") queued = true;
    },
  }));
  await waitFor(() => queued, "step-2 queued behind its busy pinned worker");

  const reenrolled = snapshot({
    name: "w2",
    labels: { pool: "worker", slot: "c" },
  });
  h.pool.set("w2", reenrolled);
  h.service.notifyWorkerIdle(reenrolled);

  await assertRejects(() => step, AffinityPlacementMismatchError, "slot=b");
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("DispatchService: a worker that leaves the pool between scheduling and dispatch re-queues the step (swamp-club#3156)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
  });
  h.setBehavior((name) => {
    if (h.dispatchCalls.length === 1) {
      h.pool.delete(name);
      return Promise.reject(
        new WorkerNotDispatchableError(name, "not_in_pool"),
      );
    }
    return Promise.resolve(OK_RESULT);
  });

  const result = await h.service.executeRemote(stepRequest());
  assertEquals(h.dispatchCalls.length, 2);
  assertEquals(result.workerName, h.dispatchCalls[1].name);
  assertEquals(result.workerName !== h.dispatchCalls[0].name, true);
  assertEquals(
    h.transitions.filter((t) => t.typeArg.includes("lease")).map((t) =>
      t.methodName
    ),
    ["acquire", "expire", "acquire", "complete"],
  );
});

Deno.test("DispatchService: a probe refused by the gateway fails instead of re-queueing", async () => {
  const h = createHarness();
  h.setBehavior((name) =>
    Promise.reject(new WorkerNotDispatchableError(name, "at_capacity"))
  );
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placement: { target: "w1" },
        skipScheduler: true,
      })),
    WorkerNotDispatchableError,
  );
  assertEquals(h.dispatchCalls.length, 1);
});

for (
  const [label, refuse] of [
    [
      "a gateway refusal",
      (name: string) => new WorkerNotDispatchableError(name, "at_capacity"),
    ],
    [
      "an unwritable state record",
      (name: string) =>
        new WorkerNotDispatchableError(name, "state_unrecorded"),
    ],
    [
      "worker_busy",
      (_name: string) =>
        new RpcError({ code: "worker_busy", message: "at capacity" }),
    ],
  ] as const
) {
  Deno.test(`DispatchService: a step re-queued on ${label} times out at its queue deadline`, async () => {
    const h = createHarness({ queueTimeoutMs: 50 });
    h.setBehavior((name) => Promise.reject(refuse(name)));
    await assertRejects(
      () => h.service.executeRemote(stepRequest()),
      Error,
      "Timed out waiting for a worker",
    );
    const calls = h.dispatchCalls.length;
    assertEquals(calls >= 1, true);
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    assertEquals(h.dispatchCalls.length, calls);
  });
}

Deno.test("executeRemote: steps without affinity key are unaffected", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });

  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux" },
    stepName: "step-1",
  }));

  await h.service.executeRemote(stepRequest({
    placement: { labels: {}, platform: "linux" },
    stepName: "step-2",
  }));

  assertEquals(h.dispatchCalls.length, 2);
});

Deno.test("executeRemote: concurrent affinity steps pin to the same worker", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
  });
  const affinityKey = "run-5:job-concurrent";

  const [r1, r2] = await Promise.all([
    h.service.executeRemote(stepRequest({
      placement: { labels: {}, platform: "linux", affinityKey },
      stepName: "step-a",
    })),
    h.service.executeRemote(stepRequest({
      placement: { labels: {}, platform: "linux", affinityKey },
      stepName: "step-b",
    })),
  ]);

  assertEquals(r1.workerName, r2.workerName);
});

Deno.test("executeRemote: concurrent affinity step rejects when first step fails", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2" }),
    ],
    queueTimeoutMs: 500,
  });
  const affinityKey = "run-6:job-fail-race";

  let callCount = 0;
  h.setBehavior(() => {
    callCount++;
    return new Promise((_resolve, reject) => {
      setTimeout(
        () => reject(new ChannelClosedError("socket dropped")),
        50,
      );
    });
  });

  const results = await Promise.allSettled([
    h.service.executeRemote(stepRequest({
      placement: { labels: {}, platform: "linux", affinityKey },
      stepName: "step-a",
      // a write-bearing first step fails on a drop; a no-write one would
      // re-dispatch
      declaredWrites: true,
    })),
    h.service.executeRemote(stepRequest({
      placement: { labels: {}, platform: "linux", affinityKey },
      stepName: "step-b",
    })),
  ]);

  assertEquals(results[0].status, "rejected");
  assertEquals(results[1].status, "rejected");
  assertEquals(callCount, 1);
});

Deno.test("executeRemote: dataOutputOverrides and tagOverrides are stored on the active dispatch", async () => {
  const h = createHarness();
  const overrides = [
    { specName: "out", lifetime: "workflow" as const },
  ];
  const tags = { workflow: "my-wf", job: "my-job", step: "my-step" };
  let capturedDispatch: import("./dispatch_registry.ts").ActiveDispatch | null =
    null;
  h.setBehavior((_name, _params) => {
    capturedDispatch = h.dispatches.forWorker("w1")[0] ?? null;
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await h.service.executeRemote(stepRequest({
    dataOutputOverrides: overrides,
    tagOverrides: tags,
  }));
  assertEquals(capturedDispatch!.dataOutputOverrides, overrides);
  assertEquals(capturedDispatch!.tagOverrides, tags);
});

Deno.test("DispatchService: revoking the worker's token mid-dispatch fails the step instead of waiting out a grace window", async () => {
  const transitions: string[] = [];
  const gateway = new WorkerGateway({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    capabilityService: { registerHandlers: () => {} },
    // A long grace window: the step must not wait it out.
    graceWindowMs: 60_000,
    onWorkerRemoved: (worker) => service.notifyWorkerRemoved(worker),
    runModelMethod: () => Promise.resolve(),
    findTokenDefinitionId: (name) => Promise.resolve(`def-${name}`),
    readTokenExpiresAt: () => Promise.resolve(null),
    readTokenRecord: (name) =>
      Promise.resolve({
        name,
        state: "enrolled",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        vaultName: "local",
        secretKey: `worker-token-${name}`,
        maxEnrollments: 1,
        bindings: [],
      }),
  });
  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches: new DispatchRegistry(),
    bundles: new BundleRegistry(),
    queueTimeoutMs: 60_000,
    runModelMethod: (input) => {
      transitions.push(input.methodName);
      return Promise.resolve();
    },
    captureEnvironment: () => ({}),
  });
  service.bindGateway(gateway);

  const workerChannel: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => attached.feed(data)),
  });
  const attached = gateway.attachTransport({
    send: (data) =>
      void Promise.resolve().then(() => workerChannel.handleRaw(data)),
  }, () => attached.closed());
  await workerChannel.call<EnrollResult>(RemoteMethod.enroll, {
    token: "w1.s3cret",
    instanceUuid: "uuid-1",
    machineId: "machine-1",
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    swampVersion: "1.0.0",
    platform: "linux",
    arch: "x86_64",
    labels: {},
  });
  let dispatched = false;
  workerChannel.register(WorkerMethod.dispatch, async (params) => {
    const p = params as DispatchParams;
    await service.recordFirstWrite({
      workerName: "w1",
      dispatchId: p.dispatchId,
      leaseId: p.leaseId,
      modelDef: builtinModelDef,
      modelType: MODEL_TYPE,
      modelId: "m-1",
      methodName: "run",
      definitionName: "test-def",
      definitionTags: {},
    });
    dispatched = true;
    return await new Promise(() => {});
  });

  const step = service.executeRemote(stepRequest());
  await waitFor(() => dispatched, "dispatch reached the worker");
  await gateway.revokeToken("w1", "revoked");

  await assertRejects(() => step, Error, "write-then-drop");
  assertEquals(transitions, ["acquire", "mark_writes", "fail"]);
  gateway.dispose();
});

Deno.test("DispatchService: a version 5 worker receives the frame the legacy delivery builds, with its plaintext (swamp-club#2760)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  const sentinel = `__SWAMP_VSEC_${"0a1b2c3d".repeat(4)}_0__`;
  const registered: Array<Record<string, unknown>> = [];
  h.setBehavior((name) => {
    for (const entry of h.dispatches.forWorker(name)) {
      registered.push({ ...entry });
    }
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  await h.service.executeRemote(stepRequest({
    methodArgs: { run: `echo ${sentinel}` },
    legacyDelivery: () =>
      Promise.resolve({
        globalArgs: {},
        methodArgs: { run: "echo s3cret" },
        unresolvedMethodArgs: { run: `echo ${sentinel}` },
        secretBag: [{ sentinel, value: "s3cret", dataOrigin: false }],
        secretValues: ["s3cret"],
        resolveSecrets: (value) => value,
      }),
  }));

  const params = h.dispatchCalls[0].params;
  assertEquals(params.execution.protocolVersion, 5);
  assertEquals(params.execution.methodArgs, { run: "echo s3cret" });
  assertEquals(params.unresolvedMethodArgs, { run: `echo ${sentinel}` });
  assertEquals(params.secretBag, [{
    sentinel,
    value: "s3cret",
    dataOrigin: false,
  }]);
  assertEquals(params.secretValues, ["s3cret"]);
  assertEquals(params.referenceBag, undefined);
  // The bag goes to the worker only; the dispatch registry never holds it.
  assertEquals(registered.length, 1);
  assertEquals("secretBag" in registered[0], false);
  assertEquals("unresolvedMethodArgs" in registered[0], false);
  assertEquals(registered[0].protocolVersion, 5);
});

Deno.test("DispatchService: a version 6 worker receives the arguments with their sentinels and the references behind them, and nothing is loaded (typed-secrets 5.2)", async () => {
  const h = createHarness();
  const sentinel = `__SWAMP_VSEC_${"0a1b2c3d".repeat(4)}_0__`;
  const referenceBag = [{
    sentinel,
    reference: { vaultName: "v", key: "token" },
    encoding: "raw" as const,
    dataOrigin: false,
    location: "methods.run.arguments.run",
  }];
  const registered: ActiveDispatch[] = [];
  h.setBehavior((name) => {
    registered.push(...h.dispatches.forWorker(name));
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  let legacyCalls = 0;
  await h.service.executeRemote(stepRequest({
    globalArgs: { region: "us-east" },
    methodArgs: { run: `echo ${sentinel}` },
    referenceBag,
    secretReferences: [{ vaultName: "v", key: "token" }],
    redactorSeeds: ["literal-sensitive"],
    legacyDelivery: () => {
      legacyCalls++;
      return Promise.reject(new Error("a version 6 frame loads nothing"));
    },
  }));

  assertEquals(legacyCalls, 0);
  const params = h.dispatchCalls[0].params;
  assertEquals(params.execution.protocolVersion, REMOTE_PROTOCOL_VERSION);
  assertEquals(params.execution.globalArgs, { region: "us-east" });
  assertEquals(params.execution.methodArgs, { run: `echo ${sentinel}` });
  assertEquals(params.referenceBag, referenceBag);
  assertEquals(plaintextFieldsOf(params), []);
  for (const field of ["secretValues", "secretBag", "unresolvedMethodArgs"]) {
    assertEquals(field in params, false);
  }
  assertEquals(registered[0].protocolVersion, REMOTE_PROTOCOL_VERSION);
  assertEquals([...registered[0].bagReferences ?? []], [
    bagReferenceId("v", "token"),
  ]);
  assertEquals(
    registered[0].redactor?.redact("x literal-sensitive y"),
    "x *** y",
  );
});

Deno.test("DispatchService: a step re-dispatched across versions sends each worker its own frame, and the legacy delivery runs at most once (typed-secrets 5.2)", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "old-1", protocolVersion: 5 }),
      snapshot({ name: "old-2", protocolVersion: 5 }),
      snapshot({ name: "new", protocolVersion: 6 }),
    ],
  });
  const sentinel = `__SWAMP_VSEC_${"0a1b2c3d".repeat(4)}_0__`;
  let legacyCalls = 0;
  let legacy: Promise<LegacyStepDelivery> | undefined;
  h.setBehavior((name) => {
    if (h.dispatchCalls.length < 3) {
      h.pool.delete(name);
      return Promise.reject(new WorkerNotDispatchableError(name, "draining"));
    }
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await h.service.executeRemote(stepRequest({
    methodArgs: { run: `echo ${sentinel}` },
    legacyDelivery: () =>
      legacy ??= (legacyCalls++,
        Promise.resolve({
          globalArgs: {},
          methodArgs: { run: "echo s3cret" },
          secretValues: ["s3cret"],
          resolveSecrets: (value) => value,
        })),
  }));
  assertEquals(h.dispatchCalls.length, 3);
  for (const { name, params } of h.dispatchCalls) {
    if (name.startsWith("old")) {
      assertEquals(params.execution.protocolVersion, 5);
      assertEquals(params.execution.methodArgs, { run: "echo s3cret" });
    } else {
      assertEquals(params.execution.protocolVersion, 6);
      assertEquals(params.execution.methodArgs, { run: `echo ${sentinel}` });
      assertEquals(plaintextFieldsOf(params), []);
    }
  }
  assertEquals(legacyCalls, 1);
});

Deno.test("DispatchService: a worker that re-enrolled at another version before the send gets a frame built for its new version (typed-secrets 5.2)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  let legacyCalls = 0;
  h.setBehavior((name, params) => {
    if (params.execution.protocolVersion === 5) {
      h.pool.set(name, snapshot({ name, protocolVersion: 6 }));
      return Promise.reject(
        new WorkerNotDispatchableError(name, "version_changed"),
      );
    }
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await h.service.executeRemote(stepRequest({
    legacyDelivery: () => {
      legacyCalls++;
      return Promise.resolve({
        globalArgs: {},
        methodArgs: { value: 1 },
        secretValues: ["s3cret"],
        resolveSecrets: (value) => value,
      });
    },
  }));
  assertEquals(
    h.dispatchCalls.map((call) => call.params.execution.protocolVersion),
    [5, 6],
  );
  assertEquals(plaintextFieldsOf(h.dispatchCalls[1].params), []);
  assertEquals(legacyCalls, 1);
});

Deno.test("DispatchService: a version 5 frame that cannot be built fails the step before any lease, registration or send, and frees the worker (typed-secrets 5.2)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        legacyDelivery: () =>
          Promise.reject(
            new Error("Method arguments validation failed: bad"),
          ),
      })),
    Error,
    "Method arguments validation failed: bad",
  );
  assertEquals(h.dispatchCalls.length, 0);
  assertEquals(
    h.transitions.filter((t) => t.methodName === "acquire").length,
    0,
  );
  assertEquals(h.dispatches.forWorker("w1"), []);
  await h.service.executeRemote(stepRequest());
  assertEquals(h.dispatchCalls.length, 1);
});

Deno.test("DispatchService: a version 6 worker's arguments_validated event calls the hook once before the result, and is never forwarded (swamp-club#3681)", async () => {
  const h = createHarness();
  const order: string[] = [];
  const forwarded: RpcStreamEvent[] = [];
  h.setBehavior((_name, _params, options) => {
    options?.onEvent?.({ kind: ARGUMENTS_VALIDATED_EVENT });
    options?.onEvent?.({ kind: ARGUMENTS_VALIDATED_EVENT });
    options?.onEvent?.({ kind: "method_event", event: { type: "output" } });
    order.push("result");
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await h.service.executeRemote(stepRequest({
    onEvent: (event) => forwarded.push(event),
    onArgumentsValidated: () => {
      order.push("validated");
      return Promise.resolve();
    },
  }));
  assertEquals(order, ["result", "validated"]);
  assertEquals(forwarded.map((event) => event.kind), ["method_event"]);

  // A version 5 worker's event stands for nothing: its frame's builder
  // already called the hook.
  const v5 = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  let v5Calls = 0;
  v5.setBehavior((_name, _params, options) => {
    options?.onEvent?.({ kind: ARGUMENTS_VALIDATED_EVENT });
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await v5.service.executeRemote(stepRequest({
    onArgumentsValidated: () => {
      v5Calls++;
      return Promise.resolve();
    },
  }));
  assertEquals(v5Calls, 0);
});

Deno.test("DispatchService: a hook that fails after a version 6 worker validated leaves the step the method's outcome, its console output forwarded, and a method's own failure is reported", async () => {
  const h = createHarness();
  h.setBehavior((_name, _params, options) => {
    options?.onEvent?.({ kind: ARGUMENTS_VALIDATED_EVENT });
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: ["created the bucket"],
      durationMs: 1,
    });
  });
  const lines: unknown[] = [];
  let hookCalls = 0;
  const request = stepRequest({
    onArgumentsValidated: () => {
      hookCalls++;
      return Promise.reject(new Error("record not saved"));
    },
    onEvent: (event) => {
      lines.push((event.event as { line?: unknown } | undefined)?.line);
    },
  });
  const result = await h.service.executeRemote(request);
  assertEquals(result.workerName, "w1");
  assertEquals(hookCalls, 1);
  assertEquals(lines, ["created the bucket"]);
  assertEquals(
    h.transitions.map((t) => t.methodName).filter((name) => name !== "acquire"),
    ["complete"],
  );
  h.setBehavior((_name, _params, options) => {
    options?.onEvent?.({ kind: ARGUMENTS_VALIDATED_EVENT });
    return Promise.resolve<DispatchResult>({
      status: "error",
      error: "method failed",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  await assertRejects(
    () => h.service.executeRemote(request),
    Error,
    "method failed",
  );
});

Deno.test("DispatchService: a worker's output lines and console output reach the run through the dispatch's redactor, with the values served mid-dispatch, and an event's type, stream and level stay as sent (typed-secrets 5.2)", async () => {
  const h = createHarness();
  h.setBehavior((name, params, options) => {
    const registration = h.dispatches.forDispatch(name, params.dispatchId)!;
    (registration.redactor ??= new SecretRedactor()).addSecret("s3cret-loaded");
    // A value that is also text of the event's structure.
    registration.redactor.addSecret("out");
    options?.onEvent?.({
      kind: "method_event",
      event: {
        type: "output",
        line: "token=s3cret-loaded seed=literal-seed",
        stream: "stdout",
        level: "info",
      },
    });
    // Only an output line is text the method wrote.
    options?.onEvent?.({
      kind: "method_event",
      event: { type: "progress", label: "s3cret-loaded" },
    });
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: ["console s3cret-loaded out"],
      durationMs: 1,
    });
  });
  const forwarded: RpcStreamEvent[] = [];
  await h.service.executeRemote(stepRequest({
    redactorSeeds: ["literal-seed"],
    onEvent: (event) => forwarded.push(event),
  }));
  assertEquals(forwarded.map((event) => event.event), [
    {
      type: "output",
      line: "token=*** seed=***",
      stream: "stdout",
      level: "info",
    },
    { type: "progress", label: "s3cret-loaded" },
    {
      type: "output",
      line: "console *** ***",
      stream: "stdout",
      level: "info",
    },
  ]);
});

Deno.test("DispatchService: dispatch-env-allow limits the shipped snapshot (swamp-club#2791)", async () => {
  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches: new DispatchRegistry(),
    bundles: new BundleRegistry(),
    dispatchEnvAllow: [],
    runModelMethod: () => Promise.resolve(),
  });
  const calls: DispatchParams[] = [];
  service.bindGateway({
    workers: () => [snapshot({ name: "w1" })],
    worker: () => snapshot({ name: "w1" }),
    dispatch: (_name, params) => {
      calls.push(params);
      return Promise.resolve({
        status: "success",
        outputs: [],
        logs: [],
        durationMs: 1,
      });
    },
  });

  await service.executeRemote(stepRequest());

  assertEquals(calls[0].environmentSnapshot, {});
});

/**
 * a one-worker pool whose fake gateway counts slots like the real one: a
 * dispatch is listed in activeDispatchIds from registration until it settles,
 * and one past capacity is refused
 */
function createSlotHarness(capacity: number) {
  const active: string[] = [];
  const calls: DispatchParams[] = [];
  const gates: PromiseWithResolvers<DispatchResult>[] = [];
  const failedAcquires = new Set<string>();
  const worker = (): WorkerSnapshot =>
    snapshot({
      name: "w1",
      capacity,
      activeDispatchIds: [...active],
      status: active.length > 0 ? "busy" : "idle",
    });

  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches: new DispatchRegistry(),
    bundles: new BundleRegistry(),
    queueTimeoutMs: 60_000,
    runModelMethod: (input) => {
      const stepName = String(input.inputs.stepName);
      if (input.methodName === "acquire" && failedAcquires.has(stepName)) {
        return Promise.reject(
          new Error(`stubbed acquire failure: ${stepName}`),
        );
      }
      return Promise.resolve();
    },
    captureEnvironment: () => ({}),
  });
  service.bindGateway({
    workers: () => [worker()],
    worker: () => worker(),
    dispatch: (_name, params, options) => {
      if (active.length >= capacity) {
        return Promise.reject(new Error("Worker 'w1' is at capacity"));
      }
      calls.push(params);
      active.push(params.dispatchId);
      options?.onRegistered?.();
      const gate = Promise.withResolvers<DispatchResult>();
      gates.push(gate);
      return gate.promise.finally(() => {
        active.splice(active.indexOf(params.dispatchId), 1);
        service.notifyWorkerIdle(worker());
      });
    },
  });

  const run = (stepName: string, overrides?: Partial<RemoteStepRequest>) => {
    const step = { queued: false, done: Promise.resolve() };
    step.done = service.executeRemote(stepRequest({
      stepName,
      onEvent: (event) => {
        if (event.kind === "queued") step.queued = true;
      },
      ...overrides,
    })).then(() => {});
    return step;
  };
  const succeed = (index: number) =>
    gates[index].resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });

  return {
    service,
    worker,
    active,
    calls,
    gates,
    failedAcquires,
    run,
    succeed,
  };
}

Deno.test("DispatchService: a step arriving mid-dispatch gets the worker's free slot (swamp-club#3293)", async () => {
  const h = createSlotHarness(2);
  const first = h.run("one");
  await waitFor(() => h.calls.length === 1, "first dispatch registered");

  const second = h.run("two");
  await waitFor(() => h.calls.length === 2, "second dispatch registered");
  assertEquals(second.queued, false);
  assertEquals(h.active.length, 2);

  h.succeed(0);
  h.succeed(1);
  await first.done;
  await second.done;
});

Deno.test("DispatchService: steps arriving together never exceed the worker's capacity (swamp-club#3293)", async () => {
  const h = createSlotHarness(2);
  const steps = [h.run("one"), h.run("two"), h.run("three")];
  await waitFor(() => h.calls.length === 2, "two dispatches registered");
  assertEquals(steps.map((s) => s.queued), [false, false, true]);
  assertEquals(h.active.length, 2);

  h.succeed(0);
  await waitFor(() => h.calls.length === 3, "third dispatch registered");
  h.succeed(1);
  h.succeed(2);
  await Promise.all(steps.map((s) => s.done));
});

Deno.test("DispatchService: a retried step holds one slot, not one per attempt (swamp-club#3293)", async () => {
  const h = createSlotHarness(2);
  const retried = h.run("one");
  await waitFor(() => h.calls.length === 1, "first attempt registered");
  h.gates[0].reject(
    new RpcError({ code: "worker_busy", message: "Worker is at capacity" }),
  );
  await waitFor(() => {
    h.service.notifyWorkerIdle(h.worker());
    return h.calls.length === 2;
  }, "second attempt registered");

  const other = h.run("two");
  await waitFor(() => h.calls.length === 3, "other step registered");
  assertEquals(other.queued, false);

  h.succeed(1);
  h.succeed(2);
  await retried.done;
  await other.done;

  const pair = [h.run("three"), h.run("four")];
  await waitFor(() => h.calls.length === 5, "both later steps registered");
  assertEquals(pair.map((s) => s.queued), [false, false]);
  h.succeed(3);
  h.succeed(4);
  await Promise.all(pair.map((s) => s.done));
});

Deno.test("DispatchService: an attempt that fails before reaching the gateway frees its slot (swamp-club#3293)", async () => {
  const h = createSlotHarness(2);
  h.failedAcquires.add("one");
  await assertRejects(
    () => h.service.executeRemote(stepRequest({ stepName: "one" })),
    Error,
    "stubbed acquire failure",
  );
  assertEquals(h.calls.length, 0);

  const pair = [h.run("two"), h.run("three")];
  await waitFor(() => h.calls.length === 2, "both steps registered");
  assertEquals(pair.map((s) => s.queued), [false, false]);
  h.succeed(0);
  h.succeed(1);
  await Promise.all(pair.map((s) => s.done));
});

Deno.test("DispatchService: an unscheduled dispatch leaves another step's reservation alone (swamp-club#3293)", async () => {
  const h = createSlotHarness(2);
  const handOff = Promise.withResolvers<void>();
  const reserved = h.run("one", {
    beginLockHandOff: async () => {
      await handOff.promise;
      return { lent: undefined, end: () => Promise.resolve() };
    },
  });

  const unscheduled = h.run("probe", {
    skipScheduler: true,
    placement: { labels: {}, platform: "linux", target: "w1" },
  });
  await waitFor(() => h.calls.length === 1, "unscheduled dispatch registered");
  h.succeed(0);
  await unscheduled.done;

  const second = h.run("two");
  await waitFor(() => h.calls.length === 2, "second dispatch registered");
  const third = h.run("three");
  await waitFor(() => third.queued, "third step queued");
  assertEquals(second.queued, false);
  assertEquals(h.calls.length, 2);

  handOff.resolve();
  await waitFor(() => h.calls.length === 3, "reserved step registered");
  h.succeed(1);
  h.succeed(2);
  await waitFor(() => h.calls.length === 4, "third dispatch registered");
  h.succeed(3);
  await Promise.all([reserved.done, second.done, third.done]);
});

Deno.test("DispatchService: a two-slot worker runs a step that arrives while another is running (swamp-club#3293)", async () => {
  const gateway = new WorkerGateway({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    capabilityService: { registerHandlers: () => {} },
    onWorkerIdle: (worker) => service.notifyWorkerIdle(worker),
    runModelMethod: () => Promise.resolve(),
    readTokenExpiresAt: () => Promise.resolve(null),
    findTokenDefinitionId: (name) => Promise.resolve(`def-${name}`),
    readTokenRecord: (name) =>
      Promise.resolve({
        name,
        state: "enrolled",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        vaultName: "local",
        secretKey: `worker-token-${name}`,
        maxEnrollments: 1,
        bindings: [],
      }),
  });
  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches: new DispatchRegistry(),
    bundles: new BundleRegistry(),
    queueTimeoutMs: 60_000,
    runModelMethod: () => Promise.resolve(),
    captureEnvironment: () => ({}),
  });
  service.bindGateway(gateway);

  const workerChannel: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => attached.feed(data)),
  });
  const attached = gateway.attachTransport({
    send: (data) =>
      void Promise.resolve().then(() => workerChannel.handleRaw(data)),
  }, () => attached.closed());
  await workerChannel.call<EnrollResult>(RemoteMethod.enroll, {
    token: "w1.s3cret",
    instanceUuid: "uuid-1",
    machineId: "machine-1",
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    swampVersion: "1.0.0",
    platform: "linux",
    arch: "x86_64",
    labels: {},
    resourceLimits: { capacity: 2 },
  });
  let running = 0;
  const finish = Promise.withResolvers<void>();
  workerChannel.register(WorkerMethod.dispatch, async () => {
    running++;
    await finish.promise;
    return { status: "success", outputs: [], logs: [], durationMs: 1 };
  });

  const first = service.executeRemote(stepRequest({ stepName: "one" }));
  await waitFor(() => running === 1, "first dispatch reached the worker");
  assertEquals(gateway.worker("w1")?.activeDispatchIds.length, 1);

  let queued = false;
  const second = service.executeRemote(stepRequest({
    stepName: "two",
    onEvent: (event) => {
      if (event.kind === "queued") queued = true;
    },
  }));
  await waitFor(() => running === 2, "second dispatch reached the worker");
  assertEquals(queued, false);

  finish.resolve();
  await first;
  await second;
  gateway.dispose();
});

function writtenVersionsSource(versions: Map<string, WrittenVersion[]>) {
  return (dispatchId: string) =>
    Promise.resolve(versions.get(dispatchId) ?? []);
}

const WRITTEN: WrittenVersion = {
  modelType: MODEL_TYPE.normalized,
  modelId: "m-1",
  dataName: "out-main",
  version: 4,
};

Deno.test("DispatchService: a failed dispatch's error carries the versions it wrote (swamp-club#3146)", async () => {
  const h = createHarness();
  const versions = new Map<string, WrittenVersion[]>();
  h.service.setWrittenVersionsSource(writtenVersionsSource(versions));
  h.setBehavior((_name, params) => {
    versions.set(params.dispatchId, [WRITTEN]);
    return Promise.resolve({
      status: "error",
      error: "boom after writing",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  const error = await assertRejects(
    () => h.service.executeRemote(stepRequest()),
    Error,
    "boom after writing",
  );
  assertEquals(writtenVersionsOf(error), [WRITTEN]);
});

Deno.test("DispatchService: write-then-drop and cancel keep the written versions on the error they throw (swamp-club#3146)", async () => {
  for (const ending of ["drop", "cancel"] as const) {
    const h = createHarness();
    const versions = new Map<string, WrittenVersion[]>();
    h.service.setWrittenVersionsSource(writtenVersionsSource(versions));
    h.setBehavior(async (name, params) => {
      versions.set(params.dispatchId, [WRITTEN]);
      if (ending === "cancel") {
        return await Promise.reject(
          new RpcError({ code: "cancelled", message: "aborted on worker" }),
        );
      }
      await h.service.recordFirstWrite({
        workerName: name,
        dispatchId: params.dispatchId,
        leaseId: params.leaseId,
        modelDef: builtinModelDef,
        modelType: MODEL_TYPE,
        modelId: "m-1",
        methodName: "run",
        definitionName: "test-def",
        definitionTags: {},
      });
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return await Promise.reject(
        new ChannelClosedError("control socket closed"),
      );
    });

    const error = await assertRejects(() =>
      h.service.executeRemote(stepRequest())
    );
    assertEquals(writtenVersionsOf(error), [WRITTEN], ending);
  }
});

Deno.test("withWrittenVersions: attaches the versions, and leaves an error without any unchanged", () => {
  const error = new Error("x");
  assertEquals(withWrittenVersions(error, []), error);
  assertEquals(writtenVersionsOf(error), []);
  assertEquals(withWrittenVersions(error, [WRITTEN]), error);
  assertEquals(writtenVersionsOf(error), [WRITTEN]);
  assertEquals(
    withWrittenVersions("not an object", [WRITTEN]),
    "not an object",
  );
});

Deno.test("DispatchService: a step skips a worker whose enrollment finished after its socket closed (swamp-club#3405)", async () => {
  let recordGate: Promise<void> | null = null;
  let openRecord = () => {};
  let records = 0;
  const gateway = new WorkerGateway({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    capabilityService: { registerHandlers: () => {} },
    graceWindowMs: 60_000,
    onWorkerIdle: (worker) => service.notifyWorkerIdle(worker),
    onWorkerEnrolled: (worker) => service.notifyWorkerEnrolled(worker),
    runModelMethod: async (input) => {
      // held while the worker is recorded: a socket closed during redeem stops
      // the enrollment before it is recorded
      if (input.methodName === "enroll") {
        records++;
        if (recordGate !== null) await recordGate;
      }
    },
    findTokenDefinitionId: (name) => Promise.resolve(`def-${name}`),
    readTokenExpiresAt: () => Promise.resolve(null),
    readTokenRecord: (name) =>
      Promise.resolve({
        name,
        state: "enrolled",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        vaultName: "local",
        secretKey: `worker-token-${name}`,
        maxEnrollments: 1,
        bindings: [],
      }),
  });
  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches: new DispatchRegistry(),
    bundles: new BundleRegistry(),
    queueTimeoutMs: 60_000,
    runModelMethod: () => Promise.resolve(),
    captureEnvironment: () => ({}),
  });
  service.bindGateway(gateway);
  const connect = () => {
    const workerChannel: RpcChannel = new RpcChannel({
      send: (data) => void Promise.resolve().then(() => attached.feed(data)),
    });
    const attached = gateway.attachTransport({
      send: (data) =>
        void Promise.resolve().then(() => workerChannel.handleRaw(data)),
    }, () => attached.closed());
    return { workerChannel, dropSocket: () => attached.closed() };
  };
  const enrollParams = (token: string, instanceUuid: string) => ({
    token,
    instanceUuid,
    machineId: `machine-${instanceUuid}`,
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    swampVersion: "1.0.0",
    platform: "linux",
    arch: "x86_64",
    labels: {},
  });

  recordGate = new Promise<void>((resolve) => {
    openRecord = () => {
      recordGate = null;
      resolve();
    };
  });
  const dead = connect();
  const deadEnroll = dead.workerChannel.call(
    RemoteMethod.enroll,
    enrollParams("a-dead.s3cret", "uuid-a"),
    { timeoutMs: null },
  ).catch(() => {});
  await waitFor(() => records === 1, "dead enrollment being recorded");
  dead.dropSocket();
  openRecord();
  await waitFor(() => gateway.worker("a-dead") !== null, "late enrollment");

  const live = connect();
  await live.workerChannel.call<EnrollResult>(
    RemoteMethod.enroll,
    enrollParams("b-live.s3cret", "uuid-b"),
  );
  // On a dead session reported as connected, the step re-dispatches to it
  // in a loop that never yields to timers; stop it after a few attempts.
  const abort = new AbortController();
  const dispatchedTo: string[] = [];
  const dispatchOnGateway = gateway.dispatch.bind(gateway);
  gateway.dispatch = (name, params, options) => {
    dispatchedTo.push(name);
    if (dispatchedTo.length > 5) abort.abort();
    return dispatchOnGateway(name, params, options);
  };
  live.workerChannel.register(
    WorkerMethod.dispatch,
    () =>
      Promise.resolve<DispatchResult>({
        status: "success",
        outputs: [],
        logs: [],
        durationMs: 1,
      }),
  );

  await service.executeRemote(stepRequest({ signal: abort.signal }));
  assertEquals(dispatchedTo, ["b-live"]);
  dead.workerChannel.close("test done");
  await deadEnroll;
  gateway.dispose();
});

Deno.test("DispatchService: the allowlist admits the references the request names beside those written in its args (swamp-club#3529)", async () => {
  const h = createHarness();
  let allowed: unknown;
  h.setBehavior((name) => {
    allowed = h.dispatches.forWorker(name)[0]?.allowedSecrets;
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });

  await h.service.executeRemote(stepRequest({
    methodArgs: {
      value: "resolved",
      literal: "${{ vault.get('v', 'shown') }}",
    },
    secretReferences: [
      { vaultName: "v", key: "bag" },
      { vaultName: "v", key: "shown" },
    ],
  }));

  assertEquals(allowed, {
    staticRefs: [
      { vaultName: "v", secretKey: "shown" },
      { vaultName: "v", secretKey: "bag" },
    ],
    hasDynamicRefs: false,
  });
});

Deno.test("DispatchService: arguments are placed for the chosen worker's platform on every attempt (swamp-club#3868)", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1", platform: "linux" }),
      snapshot({ name: "w2", platform: "windows" }),
    ],
  });
  let attempts = 0;
  h.setBehavior((name) => {
    attempts++;
    if (attempts === 1) {
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return Promise.reject(new ChannelClosedError("control socket closed"));
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  const platforms: string[] = [];
  await h.service.executeRemote(stepRequest({
    placement: { labels: {} },
    placeArguments: (args, platform) => {
      platforms.push(platform);
      return {
        ...args,
        methodArgs: { ...args.methodArgs, placedFor: platform },
      };
    },
  }));
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1", "w2"]);
  assertEquals(platforms, ["linux", "windows"]);
  assertEquals(
    h.dispatchCalls.map((c) => c.params.execution.methodArgs.placedFor),
    ["linux", "windows"],
  );
});

Deno.test("DispatchService: a refused placement fails the step before anything is dispatched (swamp-club#3868)", async () => {
  const h = createHarness();
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        placeArguments: () => {
          throw new Error("refused to place");
        },
      })),
    Error,
    "refused to place",
  );
  assertEquals(h.dispatchCalls, []);
  assertEquals(h.transitions, []);
  assertEquals(h.dispatches.forWorker("w1"), []);
});

Deno.test("DispatchService: a worker gone before its frame is built sends the step back to the scheduler (swamp-club#3868)", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1", platform: "linux" }),
      snapshot({ name: "w2", platform: "linux" }),
    ],
  });
  // The first lookup of the chosen worker misses, as when it leaves the
  // pool between the choice and the frame.
  const get = h.pool.get.bind(h.pool);
  let missed: string | undefined;
  h.pool.get = (name: string) => {
    if (missed === undefined) {
      missed = name;
      return undefined;
    }
    return get(name);
  };
  const platforms: string[] = [];
  await h.service.executeRemote(stepRequest({
    placement: { labels: {} },
    placeArguments: (args, platform) => {
      platforms.push(platform);
      return args;
    },
  }));
  assertEquals(platforms, ["linux"]);
  assertEquals(h.dispatchCalls.length, 1);
});

const V5_SENTINEL = `__SWAMP_VSEC_${"0a1b2c3d".repeat(4)}_0__`;
const V5_SENTINEL_RUN = `m="${V5_SENTINEL}"; printf %s "$m"`;

/** refuses run text other than the sentinel form, as dataSplicePlacer does */
function sentinelOnlyPlacer(where: "global" | "method") {
  return (
    args: {
      globalArgs: Record<string, unknown>;
      methodArgs: Record<string, unknown>;
    },
    platform: string,
  ) => {
    const run = where === "global" ? args.globalArgs.run : args.methodArgs.run;
    if (run !== V5_SENTINEL_RUN) {
      throw new Error("shell_data_placement_refused");
    }
    const reference = platform === "windows"
      ? "$env:__SWAMP_IN_0"
      : "${__SWAMP_IN_0}";
    const placedRun = `m="${reference}"; printf %s "$m"`;
    const env = { __SWAMP_IN_0: V5_SENTINEL };
    return where === "global"
      ? {
        globalArgs: { ...args.globalArgs, run: placedRun },
        methodArgs: { ...args.methodArgs, env },
      }
      : {
        globalArgs: args.globalArgs,
        methodArgs: { ...args.methodArgs, run: placedRun, env },
      };
  };
}

function resolveV5Sentinel(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).replaceAll(V5_SENTINEL, "s3cret"));
}

const V5_RESOLVED_RUN = V5_SENTINEL_RUN.replace(V5_SENTINEL, "s3cret");

Deno.test("DispatchService: a version 5 frame carries the placement made on the sentinel form, with values resolved, instead of placing the resolved text (swamp-club#4887)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  await h.service.executeRemote(stepRequest({
    globalArgs: { region: "raw" },
    methodArgs: { run: V5_SENTINEL_RUN },
    placeArguments: sentinelOnlyPlacer("method"),
    legacyDelivery: () =>
      Promise.resolve({
        globalArgs: { region: "parsed" },
        methodArgs: { run: V5_RESOLVED_RUN },
        unresolvedMethodArgs: { run: V5_SENTINEL_RUN },
        secretBag: [{
          sentinel: V5_SENTINEL,
          value: "s3cret",
          dataOrigin: false,
        }],
        secretValues: ["s3cret"],
        resolveSecrets: resolveV5Sentinel,
      }),
  }));

  const params = h.dispatchCalls[0].params;
  assertEquals(params.execution.protocolVersion, 5);
  assertEquals(params.execution.globalArgs, { region: "parsed" });
  assertEquals(params.execution.methodArgs, {
    run: 'm="${__SWAMP_IN_0}"; printf %s "$m"',
    env: { __SWAMP_IN_0: "s3cret" },
  });
  assertEquals(params.unresolvedMethodArgs, {
    run: 'm="${__SWAMP_IN_0}"; printf %s "$m"',
    env: { __SWAMP_IN_0: V5_SENTINEL },
  });
});

Deno.test("DispatchService: a version 5 frame whose run is a global argument gets the placed run among its globals and the generated env in the args its worker runs (swamp-club#4887)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  await h.service.executeRemote(stepRequest({
    globalArgs: { run: V5_SENTINEL_RUN },
    methodArgs: {},
    placeArguments: sentinelOnlyPlacer("global"),
    legacyDelivery: () =>
      Promise.resolve({
        globalArgs: { run: V5_RESOLVED_RUN },
        methodArgs: {},
        unresolvedMethodArgs: {},
        secretBag: [{
          sentinel: V5_SENTINEL,
          value: "s3cret",
          dataOrigin: false,
        }],
        secretValues: ["s3cret"],
        resolveSecrets: resolveV5Sentinel,
      }),
  }));

  const params = h.dispatchCalls[0].params;
  assertEquals(params.execution.globalArgs, {
    run: 'm="${__SWAMP_IN_0}"; printf %s "$m"',
  });
  assertEquals(params.execution.methodArgs, {
    env: { __SWAMP_IN_0: "s3cret" },
  });
  assertEquals(params.unresolvedMethodArgs, {
    env: { __SWAMP_IN_0: V5_SENTINEL },
  });
});

Deno.test("DispatchService: a placement refused on the sentinel form fails a version 5 step before its frame loads anything (swamp-club#4887)", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", protocolVersion: 5 })],
  });
  let legacyCalls = 0;
  await assertRejects(
    () =>
      h.service.executeRemote(stepRequest({
        methodArgs: { run: "echo authored-differently" },
        placeArguments: sentinelOnlyPlacer("method"),
        legacyDelivery: () => {
          legacyCalls++;
          return Promise.reject(new Error("loaded a vault"));
        },
      })),
    Error,
    "shell_data_placement_refused",
  );
  assertEquals(legacyCalls, 0);
  assertEquals(h.dispatchCalls, []);
});

Deno.test("DispatchService: a version 5 step re-dispatched to a worker of another platform is placed for each, from one legacy delivery left as it was built (swamp-club#4887)", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1", platform: "linux", protocolVersion: 5 }),
      snapshot({ name: "w2", platform: "windows", protocolVersion: 5 }),
    ],
  });
  let attempts = 0;
  h.setBehavior((name) => {
    attempts++;
    if (attempts === 1) {
      h.pool.delete(name);
      h.service.notifyGraceExpired(snapshot({ name }));
      return Promise.reject(new ChannelClosedError("control socket closed"));
    }
    return Promise.resolve({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  const delivered = {
    globalArgs: {},
    methodArgs: { run: V5_RESOLVED_RUN },
    unresolvedMethodArgs: { run: V5_SENTINEL_RUN },
    secretBag: [{ sentinel: V5_SENTINEL, value: "s3cret", dataOrigin: false }],
    secretValues: ["s3cret"],
    resolveSecrets: resolveV5Sentinel,
  };
  let legacy: Promise<typeof delivered> | undefined;
  let legacyCalls = 0;
  await h.service.executeRemote(stepRequest({
    placement: { labels: {} },
    methodArgs: { run: V5_SENTINEL_RUN },
    placeArguments: sentinelOnlyPlacer("method"),
    legacyDelivery: () =>
      legacy ??= (legacyCalls++, Promise.resolve(delivered)),
  }));

  assertEquals(legacyCalls, 1);
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1", "w2"]);
  assertEquals(
    h.dispatchCalls.map((c) => c.params.execution.methodArgs.run),
    [
      'm="${__SWAMP_IN_0}"; printf %s "$m"',
      'm="$env:__SWAMP_IN_0"; printf %s "$m"',
    ],
  );
  assertEquals(delivered.methodArgs, { run: V5_RESOLVED_RUN });
  assertEquals(delivered.unresolvedMethodArgs, { run: V5_SENTINEL_RUN });
});

Deno.test("DispatchService.queueTimeoutMs: reports the reloaded value, and the default when cleared", () => {
  const h = createHarness({ queueTimeoutMs: 600_000 });
  assertEquals(h.service.queueTimeoutMs, 600_000);
  h.service.setQueueTimeoutMs(100);
  assertEquals(h.service.queueTimeoutMs, 100);
  h.service.setQueueTimeoutMs(undefined);
  assertEquals(h.service.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS);
});

Deno.test("DispatchService.setQueueTimeoutMs: a new dispatch uses the reloaded serve-level timeout", async () => {
  const h = createHarness({ queueTimeoutMs: 600_000 });
  h.service.setQueueTimeoutMs(100);
  await assertRejects(
    () =>
      h.service.executeRemote(
        stepRequest({
          placement: { labels: { gpu: "true" }, platform: "linux" },
        }),
      ),
    Error,
    "Timed out waiting for a worker matching",
  );
});

Deno.test("DispatchService.setDispatchEnvAllow: the next dispatch ships the reloaded allow list", async () => {
  const service = new DispatchService({
    repoDir: "/tmp/unused",
    repoContext: {} as RepositoryContext,
    dispatches: new DispatchRegistry(),
    bundles: new BundleRegistry(),
    runModelMethod: () => Promise.resolve(),
  });
  const calls: DispatchParams[] = [];
  service.bindGateway({
    workers: () => [snapshot({ name: "w1" })],
    worker: () => snapshot({ name: "w1" }),
    dispatch: (_name, params) => {
      calls.push(params);
      return Promise.resolve({
        status: "success",
        outputs: [],
        logs: [],
        durationMs: 1,
      });
    },
  });
  service.setDispatchEnvAllow([]);
  await service.executeRemote(stepRequest());
  assertEquals(calls[0].environmentSnapshot, {});
});

Deno.test("DispatchService: stamps its owner on the lease and the queue entry it writes", async () => {
  const owner = { instanceId: "serve-a", pid: 4101, host: "host-1" };
  const h = createHarness({ owner, queueTimeoutMs: 60_000 });
  await h.service.executeRemote(stepRequest());
  const controller = new AbortController();
  const queued = h.service.executeRemote(stepRequest({
    placement: { labels: { gpu: "true" }, platform: "linux" },
    signal: controller.signal,
  }));
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "enqueue"),
    "the step to queue",
  );
  controller.abort();
  await assertRejects(() => queued, DOMException);

  for (const method of ["acquire", "enqueue"]) {
    assertEquals(
      h.transitions.find((t) => t.methodName === method)?.inputs.owner,
      owner,
    );
  }
});

Deno.test("DispatchService: without an owner the lease records none", async () => {
  const h = createHarness();
  await h.service.executeRemote(stepRequest());
  const acquire = h.transitions.find((t) => t.methodName === "acquire");
  assertEquals("owner" in (acquire?.inputs ?? {}), false);
});

function busyHarness() {
  return createHarness({
    workers: [
      snapshot({
        name: "w1",
        status: "busy",
        activeDispatchIds: ["d-existing"],
        capacity: 1,
      }),
    ],
  });
}

Deno.test("DispatchService: a planned restart withdraws a workflow step still waiting for a worker", async () => {
  const h = busyHarness();
  const pending = h.service.executeRemote(
    stepRequest({ workflowRunId: "run-1", jobName: "main" }),
  );
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "enqueue"),
    "the step to queue",
  );

  h.service.beginHandover();

  await assertRejects(() => pending, StepWithdrawnError);
  await h.service.settled();
  assertEquals(h.dispatchCalls.length, 0);
  assertEquals(
    h.transitions.map((t) => t.methodName).filter((m) =>
      m === "enqueue" || m === "cancel"
    ),
    ["enqueue", "cancel"],
  );
});

Deno.test("DispatchService: a planned restart leaves a method run waiting for a worker in the queue", async () => {
  const h = busyHarness();
  h.service.beginHandover();
  const controller = new AbortController();

  // a withdrawn request would refuse before it ever queued
  const pending = h.service.executeRemote(
    stepRequest({ signal: controller.signal }),
  );
  await waitFor(
    () => h.transitions.some((t) => t.methodName === "enqueue"),
    "the method run to queue",
  );

  controller.abort();
  await assertRejects(() => pending, DOMException);
});

Deno.test("DispatchService: a step a worker took runs on through a planned restart", async () => {
  const h = createHarness();
  let release = () => {};
  const taken = new Promise<void>((resolve) => {
    release = resolve;
  });
  const defaultBehavior = h.setBehavior;
  defaultBehavior(async () => {
    await taken;
    return {
      status: "success",
      outputs: [{
        dataId: "data-1",
        version: 1,
        name: "out-main",
        specName: "out",
        type: "resource",
      }],
      logs: [],
      durationMs: 3,
    };
  });
  const pending = h.service.executeRemote(
    stepRequest({ workflowRunId: "run-1", jobName: "main" }),
  );
  await waitFor(() => h.dispatchCalls.length === 1, "the worker to take it");

  h.service.beginHandover();
  release();

  const result = await pending;
  assertEquals(result.outputs.length, 1);
});

Deno.test("DispatchService: a step refused for its own cause during a planned restart keeps that cause, not a withdrawal", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", status: "draining" })],
  });
  h.service.beginHandover();

  await assertRejects(
    () =>
      h.service.executeRemote(
        stepRequest({
          workflowRunId: "run-1",
          jobName: "main",
          placement: { labels: {}, platform: "linux", lane: { worker: "w1" } },
        }),
      ),
    WorkerIneligibleError,
  );
});

function laneRequest(onEvent?: (event: RpcStreamEvent) => void) {
  return stepRequest({
    workflowRunId: "run-1",
    jobName: "main",
    placement: { labels: {}, platform: "linux", lane: { worker: "w1" } },
    onEvent,
  });
}

Deno.test("DispatchService: a lane whose unverified worker is still being verified queues, and is sent once the worker is promoted", async () => {
  let pending = true;
  const h = createHarness({
    workers: [snapshot({ name: "w1", status: "unverified" })],
    queueTimeoutMs: 60_000,
    verificationPending: () => pending,
  });
  const events: RpcStreamEvent[] = [];
  const result = h.service.executeRemote(laneRequest((e) => events.push(e)));
  await waitFor(
    () => events.some((e) => e.kind === "queued"),
    "the lane to queue",
  );
  assertEquals(h.dispatchCalls.length, 0);

  pending = false;
  h.pool.set("w1", snapshot({ name: "w1" }));
  h.service.notifyWorkerIdle(snapshot({ name: "w1" }));
  await result;
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1"]);
});

Deno.test("DispatchService: a lane waiting on a worker whose verification then fails is woken and fails as ineligible, never sent", async () => {
  let pending = true;
  const h = createHarness({
    workers: [snapshot({ name: "w1", status: "unverified" })],
    queueTimeoutMs: 60_000,
    verificationPending: () => pending,
  });
  const events: RpcStreamEvent[] = [];
  const result = h.service.executeRemote(laneRequest((e) => events.push(e)));
  await waitFor(
    () => events.some((e) => e.kind === "queued"),
    "the lane to queue",
  );

  pending = false;
  h.service.notifyWorkerVerifyFailed(
    snapshot({ name: "w1", status: "unverified" }),
  );
  const error = await assertRejects(() => result, WorkerIneligibleError);
  assertEquals(error.reason, "unverified");
  assertEquals(h.dispatchCalls.length, 0);
});

Deno.test("DispatchService: a lane whose worker re-enrolled between scheduling and the send re-queues while its verification is pending", async () => {
  let pending = false;
  const h = createHarness({
    queueTimeoutMs: 60_000,
    verificationPending: () => pending,
  });
  h.setBehavior((name) => {
    if (h.dispatchCalls.length === 1) {
      pending = true;
      h.pool.set(name, snapshot({ name, status: "unverified" }));
      return Promise.reject(new WorkerNotDispatchableError(name, "unverified"));
    }
    return Promise.resolve<DispatchResult>({
      status: "success",
      outputs: [],
      logs: [],
      durationMs: 1,
    });
  });
  let failure: unknown;
  const result = h.service.executeRemote(laneRequest());
  result.catch((e: unknown) => {
    failure = e;
  });
  await waitFor(() => h.dispatchCalls.length === 1, "the first send");
  // the refused send waits for a pool change; keep waking it until it queues
  await waitFor(() => {
    if (failure !== undefined) throw failure;
    h.service.notifyWorkerIdle(snapshot({ name: "w2" }));
    return h.transitions.some((t) => t.methodName === "enqueue");
  }, "the refused lane to queue on its re-enrolled worker");
  assertEquals(h.dispatchCalls.length, 1);

  pending = false;
  h.pool.set("w1", snapshot({ name: "w1" }));
  h.service.notifyWorkerIdle(snapshot({ name: "w1" }));
  await result;
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1", "w1"]);
});

Deno.test("DispatchService: a gateway that cannot say whether verification is pending fails an unverified worker's lane at once", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1", status: "unverified" })],
    queueTimeoutMs: 60_000,
  });
  const error = await assertRejects(
    () => h.service.executeRemote(laneRequest()),
    WorkerIneligibleError,
  );
  assertEquals(error.reason, "unverified");
  assertEquals(h.dispatchCalls.length, 0);
});

async function withAddOnType(
  fn: (ctx: {
    type: ModelType;
    attachAddOn: (
      sourcePath: string,
      methods: string[],
      snapshot?: { files: string[]; signature: string },
    ) => void;
    denoResolutions: () => number;
  }) => Promise<void>,
): Promise<void> {
  const type = ModelType.create(
    `@test/dispatch-addon-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.register({
    ...builtinModelDef,
    type,
    methods: {
      run: {
        description: "the type's own method",
        arguments: z.object({}),
        execute: () => Promise.resolve({ dataHandles: [] }),
      },
    },
  });
  let denoResolutions = 0;
  const attachAddOn = (
    sourcePath: string,
    methods: string[],
    snapshot?: { files: string[]; signature: string },
  ) => {
    modelKindAdapter.processSecondaryExport!(
      sourcePath,
      {
        type: type.normalized,
        methods: methods.map((name) => ({
          [name]: {
            description: name,
            arguments: z.object({}),
            execute: () => Promise.resolve({ dataHandles: [] }),
          },
        })),
      },
      { loaded: [], extended: [], failed: [] },
      { sourcePath, pulled: false },
      undefined,
      {
        absolutePath: sourcePath,
        denoRuntime: {
          ensureDeno: () => {
            denoResolutions++;
            return Promise.reject(new Error("no deno in this test"));
          },
          getDenoEnv: () => ({}),
        },
        sourceSnapshot: snapshot,
      },
    );
  };
  try {
    await fn({ type, attachAddOn, denoResolutions: () => denoResolutions });
  } finally {
    modelRegistry.invalidateType(type.normalized);
    removeAttachedExtensionsForType(type.normalized);
  }
}

const STALE = { files: ["/nonexistent/addon.ts"], signature: "as-loaded" };

Deno.test("DispatchService: an add-on that cannot be bundled fails a dispatch of a method it provides, before any dispatch", async () => {
  await withAddOnType(async ({ type, attachAddOn }) => {
    attachAddOn("/repo/extensions/models/addon.ts", ["extra"], STALE);
    const h = createHarness();
    const error = await assertRejects(() =>
      h.service.executeRemote(stepRequest({
        modelDef: modelRegistry.get(type.normalized)!,
        modelType: type,
        methodName: "extra",
      }))
    );
    assertEquals((error as Error).name, "StaleExtensionSourceError");
    assertEquals(h.dispatchCalls.length, 0);
  });
});

Deno.test("DispatchService: a dispatch of the type's own method builds no add-on bundle and ships none", async () => {
  await withAddOnType(async ({ type, attachAddOn, denoResolutions }) => {
    attachAddOn("/repo/extensions/models/addon.ts", ["extra"]);
    const h = createHarness();
    await h.service.executeRemote(stepRequest({
      modelDef: modelRegistry.get(type.normalized)!,
      modelType: type,
      methodName: "run",
    }));
    assertEquals(h.dispatchCalls.length, 1);
    assertEquals(h.dispatchCalls[0].params.extensionBundles, []);
    assertEquals(denoResolutions(), 0);
  });
});

Deno.test("DispatchService: a type without add-ons dispatches with no extension bundles", async () => {
  const h = createHarness();
  await h.service.executeRemote(stepRequest());
  assertEquals(h.dispatchCalls[0].params.extensionBundles, []);
});

Deno.test("DispatchService: a worker whose state cannot be recorded gives the step to another idle worker at once", async () => {
  const h = createHarness({
    workers: [snapshot({ name: "w1" }), snapshot({ name: "w2" })],
    queueTimeoutMs: 500,
  });
  h.setBehavior((name) =>
    name === "w1"
      ? Promise.reject(new WorkerNotDispatchableError(name, "state_unrecorded"))
      : Promise.resolve({
        status: "success",
        outputs: [],
        logs: [],
        durationMs: 1,
      })
  );
  const result = await h.service.executeRemote(stepRequest());
  assertEquals(result.workerName, "w2");
  assertEquals(h.dispatchCalls.map((c) => c.name), ["w1", "w2"]);
});

// wakes the step's pool wait so its retries need not sit out the 5 s backstop
function nudgePool(h: ReturnType<typeof createHarness>): () => void {
  const timer = setInterval(
    () => h.service.notifyWorkerIdle(snapshot({ name: "w1" })),
    1,
  );
  return () => clearInterval(timer);
}

function unrecorded(name: string, cause?: Error): Promise<never> {
  return Promise.reject(
    new WorkerNotDispatchableError(
      name,
      "state_unrecorded",
      cause === undefined ? undefined : { cause },
    ),
  );
}

const succeeded = () =>
  Promise.resolve({
    status: "success" as const,
    outputs: [],
    logs: [],
    durationMs: 1,
  });

Deno.test("DispatchService: a step with no queue timeout fails once no worker's state can be recorded for MAX_UNRECORDED_REFUSALS refusals over the give-up time", async () => {
  const h = createHarness({ queueTimeoutMs: 0, unrecordedGiveUpMs: 0 });
  const writeError = new Error("No space left at /var/serve/cache/state-main");
  h.setBehavior((name) => unrecorded(name, writeError));
  const stop = nudgePool(h);
  try {
    const failure = await assertRejects(
      () => h.service.executeRemote(stepRequest()),
      Error,
      `could have its busy state recorded on ${MAX_UNRECORDED_REFUSALS} dispatches`,
    );
    assertStringIncludes(failure.message, "(last 'w1')");
    assertEquals(h.dispatchCalls.length, MAX_UNRECORDED_REFUSALS);
    assertEquals(failure.message.includes("/var/serve"), false);
    assertEquals(
      ((failure.cause as Error).cause as Error).message,
      writeError.message,
    );
  } finally {
    stop();
  }
});

Deno.test("DispatchService: with every worker unrecordable at once, a step with no queue timeout counts only the refusals after the last candidate", async () => {
  const workers = ["w1", "w2", "w3", "w4", "w5", "w6"].map((name) =>
    snapshot({ name })
  );
  const h = createHarness({
    workers,
    queueTimeoutMs: 0,
    unrecordedGiveUpMs: 0,
  });
  h.setBehavior((name) => unrecorded(name));
  const stop = nudgePool(h);
  try {
    await assertRejects(
      () => h.service.executeRemote(stepRequest()),
      Error,
      `on ${MAX_UNRECORDED_REFUSALS} dispatches`,
    );
    // one refusal from each worker before the step has no other to try
    assertEquals(
      h.dispatchCalls.length,
      workers.length - 1 + MAX_UNRECORDED_REFUSALS,
    );
  } finally {
    stop();
  }
});

Deno.test("DispatchService: a step with no queue timeout rides out MAX_UNRECORDED_REFUSALS quick refusals within the give-up time", async () => {
  const h = createHarness({ queueTimeoutMs: 0 });
  let refusals = 0;
  h.setBehavior((name) =>
    ++refusals <= MAX_UNRECORDED_REFUSALS + 1 ? unrecorded(name) : succeeded()
  );
  const stop = nudgePool(h);
  try {
    const result = await h.service.executeRemote(stepRequest());
    assertEquals(result.workerName, "w1");
    assertEquals(h.dispatchCalls.length, MAX_UNRECORDED_REFUSALS + 2);
  } finally {
    stop();
  }
});

Deno.test("DispatchService: a dispatch that reached the worker restarts the unrecorded count, and a gateway refusal of another kind does not", async () => {
  const h = createHarness({ queueTimeoutMs: 0, unrecordedGiveUpMs: 0 });
  const script = [
    ...Array(MAX_UNRECORDED_REFUSALS - 1).fill("unrecorded"),
    "worker_busy",
    ...Array(MAX_UNRECORDED_REFUSALS - 1).fill("unrecorded"),
    "at_capacity",
    "unrecorded",
  ];
  h.setBehavior((name) => {
    const next = script.shift();
    if (next === "unrecorded") return unrecorded(name);
    if (next === "worker_busy") {
      return Promise.reject(
        new RpcError({ code: "worker_busy", message: "at capacity" }),
      );
    }
    if (next === "at_capacity") {
      return Promise.reject(
        new WorkerNotDispatchableError(name, "at_capacity"),
      );
    }
    return succeeded();
  });
  const stop = nudgePool(h);
  try {
    await assertRejects(
      () => h.service.executeRemote(stepRequest()),
      Error,
      `on ${MAX_UNRECORDED_REFUSALS} dispatches`,
    );
    assertEquals(script, []);
  } finally {
    stop();
  }
});

Deno.test("DispatchService: a step with a queue timeout keeps waiting past MAX_UNRECORDED_REFUSALS refusals for its sole worker", async () => {
  const h = createHarness({ queueTimeoutMs: 60_000, unrecordedGiveUpMs: 0 });
  let refusals = 0;
  h.setBehavior((name) =>
    ++refusals <= MAX_UNRECORDED_REFUSALS + 1 ? unrecorded(name) : succeeded()
  );
  const stop = nudgePool(h);
  try {
    const result = await h.service.executeRemote(stepRequest());
    assertEquals(result.workerName, "w1");
    assertEquals(h.dispatchCalls.length, MAX_UNRECORDED_REFUSALS + 2);
  } finally {
    stop();
  }
});

Deno.test("DispatchService: a step with no queue timeout never gives up while a matching worker that never refused is only busy", async () => {
  const h = createHarness({
    workers: [
      snapshot({ name: "w1" }),
      snapshot({ name: "w2", status: "busy", activeDispatchIds: ["other"] }),
    ],
    queueTimeoutMs: 0,
    unrecordedGiveUpMs: 0,
  });
  h.setBehavior((name) => name === "w1" ? unrecorded(name) : succeeded());
  const stop = nudgePool(h);
  try {
    const step = h.service.executeRemote(stepRequest());
    await waitFor(
      () => h.dispatchCalls.length >= MAX_UNRECORDED_REFUSALS + 2,
      "refusals past the give-up count",
    );
    h.pool.set("w2", snapshot({ name: "w2" }));
    const result = await step;
    assertEquals(result.workerName, "w2");
  } finally {
    stop();
  }
});

Deno.test("DispatchService: forwards a lifecycle state, and sends no such key for a step without one", async () => {
  const h = createHarness();
  await h.service.executeRemote(
    stepRequest({ lifecycleState: "draft" } as Partial<RemoteStepRequest>),
  );
  await h.service.executeRemote(stepRequest());
  assertEquals(h.dispatchCalls[0].params.execution.lifecycleState, "draft");
  assertEquals("lifecycleState" in h.dispatchCalls[1].params.execution, false);
});
