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

import { assertRejects } from "@std/assert";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { CapabilityService, sanitizeRpcError } from "./capability_service.ts";
import { bagReferenceId, DispatchRegistry } from "./dispatch_registry.ts";
import type { ActiveDispatch } from "./dispatch_registry.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { Definition } from "../domain/definitions/definition.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type { VaultExtractionResult } from "../domain/expressions/vault_reference_extractor.ts";
import { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import {
  currentVaultAccess,
  RunVaultAccess,
  VaultAccessDeniedError,
} from "../domain/vaults/run_vault_access.ts";
import {
  signalChange,
  type UnscopedChange,
  useUnscopedChangeReporterForTesting,
} from "../infrastructure/persistence/unit_of_work_scope.ts";
import { RpcChannel, RpcError } from "../domain/remote/rpc_channel.ts";
import { SECRET_NOT_FOUND_CODE } from "../domain/vaults/secret_not_found_error.ts";
import { RemoteMethod } from "../domain/remote/protocol.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";

interface StubQueryOptions {
  limit?: number;
  after?: { key: string };
}

/** honours limit and after the way DataQueryService.queryPage does */
function pagedQuery(
  results: unknown[],
  onCall: (options: unknown) => void = () => {},
) {
  return (_predicate: string, options?: StubQueryOptions) => {
    onCall(options);
    const start = options?.after ? Number(options.after.key) + 1 : 0;
    const limit = options?.limit ?? Infinity;
    const page: unknown[] = [];
    for (let i = start; i < results.length && page.length < limit; i++) {
      page.push(results[i]);
    }
    const lastIndex = start + page.length - 1;
    return Promise.resolve({
      results: page,
      last: page.length > 0
        ? { key: String(lastIndex), id: ["", "", "", "", lastIndex] }
        : undefined,
    });
  };
}

function stubRepoContext(
  queryResult: unknown[] = [],
): RepositoryContext {
  return {
    dataQueryService: {
      query: () => Promise.resolve(queryResult),
      queryPage: pagedQuery(queryResult),
      querySync: () => queryResult,
    },
    unifiedDataRepo: {
      findByName: () => Promise.resolve(null),
      findById: () => Promise.resolve(null),
      listVersions: () => Promise.resolve([]),
      delete: () => Promise.resolve(),
      removeLatestMarker: () => Promise.resolve(),
    },
  } as unknown as RepositoryContext;
}

function createService(
  dispatches?: DispatchRegistry,
  queryResult: unknown[] = [],
): CapabilityService {
  return new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: stubRepoContext(queryResult),
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
  });
}

function createServiceWithVault(
  dispatches?: DispatchRegistry,
  secrets: Record<string, string> = {},
): CapabilityService {
  return new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: stubRepoContext(),
    dispatches,
    createVaultService: () =>
      Promise.resolve({
        get: (_vault: string, key: string) => {
          if (key in secrets) return Promise.resolve(secrets[key]);
          throw new Error(`secret not found: ${key}`);
        },
        getAnnotation: () => Promise.resolve(null),
        put: () => Promise.resolve(),
        putAnnotation: () => Promise.resolve(),
        deleteAnnotation: () => Promise.resolve(),
      } as never),
  });
}

function withDispatch(dispatches: DispatchRegistry, workerName = "worker-1") {
  dispatches.register({
    workerName,
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef: {} as never,
    modelType: ModelType.create("acme/invoices"),
    modelId: "m-1",
    methodName: "run",
    definitionName: "my-invoice",
    definitionTags: {},
  });
}

Deno.test("sanitizeRpcError: withholds a message that names a server path, and passes one that does not", () => {
  for (const path of ["/tmp/r/a.yaml", "/Volumes/w/a.yaml", "/mnt/w/a.yaml"]) {
    assertEquals(
      sanitizeRpcError(new Error(`cannot read '${path}'`)),
      "Capability verb failed — internal error",
    );
  }
  assertEquals(
    sanitizeRpcError(new Error("Model not found: my-model")),
    "Model not found: my-model",
  );
});

Deno.test("registerHandlers: refuses malformed capability params before the verb runs", async () => {
  const workerSide: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => serveSide.handleRaw(data)),
  });
  const serveSide: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => workerSide.handleRaw(data)),
  });
  createService().registerHandlers(serveSide, "worker-1");
  await assertRejects(() =>
    workerSide.call(RemoteMethod.getData, { modelType: 1, modelId: 2 })
  );
});

Deno.test("queryData: rejects results containing swamp/grant records", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches, [
    { id: "1", modelType: "swamp/grant" },
  ]);
  await assertRejects(
    () =>
      service.queryData("worker-1", {
        predicate: 'modelType == "swamp/grant"',
      }),
    Error,
    "not permitted from workers",
  );
});

Deno.test("queryData: rejects results containing swamp/server-token", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches, [
    { id: "1", modelType: "swamp/server-token" },
  ]);
  await assertRejects(
    () =>
      service.queryData("worker-1", {
        predicate: 'modelType == "swamp/server-token"',
      }),
    Error,
    "not permitted from workers",
  );
});

Deno.test("queryData: rejects results with denormalized model type", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches, [
    { id: "1", modelType: "SWAMP.GRANT" },
  ]);
  await assertRejects(
    () => service.queryData("worker-1", { predicate: "true" }),
    Error,
    "not permitted from workers",
  );
});

Deno.test("queryData: allows results with non-infrastructure model types", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches, [
    { id: "1", modelType: "command/shell" },
  ]);
  const result = await service.queryData("worker-1", {
    predicate: 'modelType == "command/shell"',
  });
  assertEquals(result.length, 1);
});

Deno.test("queryData: allows results without modelType field", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches, [{ id: "1" }]);
  const result = await service.queryData("worker-1", {
    predicate: "true",
  });
  assertEquals(result.length, 1);
});

Deno.test("queryData: rejects when select projection is provided", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches);
  await assertRejects(
    () =>
      service.queryData("worker-1", {
        predicate: "true",
        options: { select: "attributes.secretKey" },
      }),
    Error,
    "not permitted from workers",
  );
});

Deno.test("queryData: rejects predicate exceeding max length", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = createService(dispatches);
  await assertRejects(
    () => service.queryData("worker-1", { predicate: "a".repeat(5000) }),
    Error,
    "maximum length",
  );
});

Deno.test("queryData: rejects when worker has no active dispatch", async () => {
  const dispatches = new DispatchRegistry();
  const service = createService(dispatches);
  await assertRejects(
    () => service.queryData("worker-1", { predicate: 'modelType == "test"' }),
    Error,
    "no active dispatch",
  );
});

Deno.test("queryData: passes without dispatch registry (no scoping)", async () => {
  const service = createService(undefined, [
    { id: "1", modelType: "command/shell" },
  ]);
  const result = await service.queryData("worker-1", {
    predicate: 'modelType == "command/shell"',
  });
  assertEquals(result.length, 1);
});

Deno.test("getData: rejects when worker has no active dispatch", async () => {
  const dispatches = new DispatchRegistry();
  const service = createService(dispatches);
  await assertRejects(
    () =>
      service.getData("worker-1", {
        modelType: "command/shell",
        modelId: "abc",
        dataName: "result",
      }),
    Error,
    "no active dispatch",
  );
});

Deno.test("getData: rejects when model type is outside dispatch scope", async () => {
  const dispatches = new DispatchRegistry();
  dispatches.register({
    workerName: "worker-1",
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef: {} as never,
    modelType: ModelType.create("acme/invoices"),
    modelId: "m-1",
    methodName: "run",
    definitionName: "my-invoice",
    definitionTags: {},
  });
  const service = createService(dispatches);
  await assertRejects(
    () =>
      service.getData("worker-1", {
        modelType: "swamp/grant",
        modelId: "abc",
        dataName: "result",
      }),
    Error,
    "outside the active dispatch scope",
  );
});

Deno.test("deleteData: rejects when model type is outside dispatch scope", async () => {
  const dispatches = new DispatchRegistry();
  dispatches.register({
    workerName: "worker-1",
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef: {} as never,
    modelType: ModelType.create("acme/invoices"),
    modelId: "m-1",
    methodName: "run",
    definitionName: "my-invoice",
    definitionTags: {},
  });
  const service = createService(dispatches);
  await assertRejects(
    () =>
      service.deleteData("worker-1", {
        modelType: "swamp/grant",
        modelId: "abc",
        dataName: "result",
      }),
    Error,
    "outside the active dispatch scope",
  );
});

Deno.test("resolveSecret: rejects when worker has no active dispatch", async () => {
  const dispatches = new DispatchRegistry();
  const service = createService(dispatches);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "some-key",
      }),
    Error,
    "no active dispatch",
  );
});

Deno.test("putSecret: rejects when worker has no active dispatch", async () => {
  const dispatches = new DispatchRegistry();
  const service = createService(dispatches);
  await assertRejects(
    () =>
      service.putSecret("worker-1", {
        vaultName: "default",
        secretKey: "some-key",
        secretValue: "val",
      }),
    Error,
    "no active dispatch",
  );
});

Deno.test("getData: passes when no dispatch registry configured", async () => {
  const service = createService(undefined);
  const result = await service.getData("worker-1", {
    modelType: "command/shell",
    modelId: "abc",
    dataName: "result",
  });
  assertEquals(result.found, false);
});

function withDispatchAndSecrets(
  dispatches: DispatchRegistry,
  allowedSecrets?: VaultExtractionResult,
  workerName = "worker-1",
): void {
  const dispatch: ActiveDispatch = {
    workerName,
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef: {} as never,
    modelType: ModelType.create("acme/invoices"),
    modelId: "m-1",
    methodName: "run",
    definitionName: "my-invoice",
    definitionTags: {},
    allowedSecrets,
  };
  dispatches.register(dispatch);
}

Deno.test("resolveSecret: rejects server-token-* keys", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "server-token-admin",
      }),
    Error,
    "access denied",
  );
});

Deno.test("resolveSecret: rejects worker-token-* keys", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches);
  const error = await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "worker-token-ci-runner",
      }),
    Error,
    "access denied",
  );
  assertStringIncludes(
    error.message,
    "key 'worker-token-ci-runner' is reserved for serve's own credentials in every vault",
  );
});

Deno.test("resolveSecret: denylist is case-insensitive", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "Server-Token-Admin",
      }),
    Error,
    "access denied",
  );
});

Deno.test("putSecret: rejects server-token-* keys", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.putSecret("worker-1", {
        vaultName: "default",
        secretKey: "server-token-admin",
        secretValue: "evil",
      }),
    Error,
    "access denied",
  );
});

Deno.test("putSecret: rejects worker-token-* keys", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.putSecret("worker-1", {
        vaultName: "default",
        secretKey: "worker-token-ci-runner",
        secretValue: "evil",
      }),
    Error,
    "access denied",
  );
});

Deno.test("putSecret: denylist is case-insensitive", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.putSecret("worker-1", {
        vaultName: "default",
        secretKey: "Worker-Token-CI",
        secretValue: "evil",
      }),
    Error,
    "access denied",
  );
});

Deno.test("resolveSecret: allows key present in static allowlist", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: false,
  });
  const service = createServiceWithVault(dispatches, { "api-key": "secret" });
  const result = await service.resolveSecret("worker-1", {
    vaultName: "default",
    secretKey: "api-key",
  });
  assertEquals(result.value, "secret");
});

Deno.test("resolveSecret: rejects key not in static allowlist", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: false,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "other-key",
      }),
    Error,
    "not referenced by the dispatched step",
  );
});

Deno.test("resolveSecret: skips allowlist when dispatch has dynamic refs", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: true,
  });
  const service = createServiceWithVault(dispatches, {
    "other-key": "value",
  });
  const result = await service.resolveSecret("worker-1", {
    vaultName: "default",
    secretKey: "other-key",
  });
  assertEquals(result.value, "value");
});

Deno.test("resolveSecret: empty allowlist denies all keys", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [],
    hasDynamicRefs: false,
  });
  const service = createServiceWithVault(dispatches);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "any-key",
      }),
    Error,
    "not referenced by the dispatched step",
  );
});

Deno.test("putSecret: allows keys not in allowlist (denylist-only)", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: false,
  });
  const service = createServiceWithVault(dispatches);
  const result = await service.putSecret("worker-1", {
    vaultName: "default",
    secretKey: "new-output-key",
    secretValue: "value",
  });
  assertEquals(result.ok, true);
});

Deno.test("resolveSecret: passes without dispatch registry (no scoping)", async () => {
  const service = createServiceWithVault(undefined, {
    "any-key": "value",
  });
  const result = await service.resolveSecret("worker-1", {
    vaultName: "default",
    secretKey: "any-key",
  });
  assertEquals(result.value, "value");
});

function connectWorker(storeError: Error) {
  const service = new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: stubRepoContext(),
    createVaultService: () =>
      Promise.resolve({ get: () => Promise.reject(storeError) } as never),
  });
  const workerSide: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => serveSide.handleRaw(data)),
  });
  const serveSide: RpcChannel = new RpcChannel({
    send: (data) =>
      void Promise.resolve().then(() => workerSide.handleRaw(data)),
  });
  service.registerHandlers(serveSide, "worker-1");
  return workerSide;
}

Deno.test("resolveSecret: a store's missing key reaches the worker as secret_not_found in swamp's own words", async () => {
  const storeError = Object.assign(
    new Error("[ERROR] 'gone' isn't an item in the 'Private' vault"),
    { code: SECRET_NOT_FOUND_CODE },
  );
  const workerSide = connectWorker(storeError);
  const error = await assertRejects(
    () =>
      workerSide.call(RemoteMethod.resolveSecret, {
        vaultName: "creds",
        secretKey: "gone",
      }),
    RpcError,
  );
  assertEquals(error.code, SECRET_NOT_FOUND_CODE);
  assertEquals(error.message, "Secret 'gone' not found in vault 'creds'");
});

Deno.test("resolveSecret: a store's other failure still reaches the worker as handler_failed", async () => {
  const workerSide = connectWorker(new Error("token expired"));
  const error = await assertRejects(
    () =>
      workerSide.call(RemoteMethod.resolveSecret, {
        vaultName: "creds",
        secretKey: "gone",
      }),
    RpcError,
  );
  assertEquals(error.code, "handler_failed");
  assertEquals(error.message, "token expired");
});

Deno.test("resolveSecret: registers the delivered value with the dispatch redactor (swamp-club#3527)", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: false,
  });
  const dispatch = dispatches.forDispatch("worker-1", "d-1")!;
  const redactor = new SecretRedactor();
  redactor.addSecret("shipped-value");
  dispatch.redactor = redactor;
  const service = createServiceWithVault(dispatches, {
    "api-key": "learned-value",
  });

  await service.resolveSecret("worker-1", {
    vaultName: "default",
    secretKey: "api-key",
  });

  assertEquals(
    redactor.redact("shipped-value then learned-value"),
    "*** then ***",
  );
});

Deno.test("resolveSecret: a value the method reads is kept in stored data unless the step also takes it as a marked argument", async () => {
  for (const isMarked of [false, true]) {
    const dispatches = new DispatchRegistry();
    withDispatchAndSecrets(dispatches, {
      staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
      hasDynamicRefs: false,
    });
    const dispatch = dispatches.forDispatch("worker-1", "d-1")!;
    dispatch.runRedactor = new SecretRedactor();
    dispatch.markedReferences = new Set(
      isMarked ? [bagReferenceId("default", "api-key")] : [],
    );
    const service = createServiceWithVault(dispatches, {
      "api-key": "learned-value",
    });
    await service.resolveSecret("worker-1", {
      vaultName: "default",
      secretKey: "api-key",
    });
    for (const redactor of [dispatch.redactor!, dispatch.runRedactor]) {
      assertEquals(redactor.redact("learned-value"), "***");
      assertEquals(
        redactor.redactStored("learned-value"),
        isMarked ? "***" : "learned-value",
      );
    }
  }
});

Deno.test("resolveSecret: creates the dispatch redactor when the step shipped no secrets", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: false,
  });
  const dispatch = dispatches.forDispatch("worker-1", "d-1")!;
  assertEquals(dispatch.redactor, undefined);
  const service = createServiceWithVault(dispatches, {
    "api-key": "learned-value",
  });

  await service.resolveSecret("worker-1", {
    vaultName: "default",
    secretKey: "api-key",
  });

  assertEquals(
    dispatches.forDispatch("worker-1", "d-1")!.redactor?.redact(
      "got learned-value",
    ),
    "got ***",
  );
});

Deno.test("resolveSecret: an annotation read registers nothing with the dispatch redactor", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, {
    staticRefs: [{ vaultName: "default", secretKey: "api-key" }],
    hasDynamicRefs: false,
  });
  const dispatch = dispatches.forDispatch("worker-1", "d-1")!;
  const service = createServiceWithVault(dispatches, {
    "api-key": "learned-value",
  });

  const result = await service.resolveSecret("worker-1", {
    vaultName: "default",
    secretKey: "api-key",
    annotation: true,
  });

  assertEquals(result.value, null);
  assertEquals(dispatch.redactor, undefined);
});

Deno.test("putSecret: passes without dispatch registry (no scoping)", async () => {
  const service = createServiceWithVault(undefined);
  const result = await service.putSecret("worker-1", {
    vaultName: "default",
    secretKey: "any-key",
    secretValue: "value",
  });
  assertEquals(result.ok, true);
});

Deno.test("resolveSecret: rejects _token-secrets vault name", async () => {
  const service = createService(undefined);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "_token-secrets",
        secretKey: "some-key",
      }),
    Error,
    "reserved vault",
  );
});

Deno.test("putSecret: rejects _token-secrets vault name", async () => {
  const service = createService(undefined);
  await assertRejects(
    () =>
      service.putSecret("worker-1", {
        vaultName: "_token-secrets",
        secretKey: "some-key",
        secretValue: "val",
      }),
    Error,
    "reserved vault",
  );
});

Deno.test("resolveSecret: rejects oauth-access-token- prefixed keys", async () => {
  const service = createService(undefined);
  await assertRejects(
    () =>
      service.resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "oauth-access-token-github",
      }),
    Error,
    "infrastructure secrets",
  );
});

Deno.test("putSecret: rejects oauth-client-secret key", async () => {
  const service = createService(undefined);
  await assertRejects(
    () =>
      service.putSecret("worker-1", {
        vaultName: "default",
        secretKey: "oauth-client-secret",
        secretValue: "evil",
      }),
    Error,
    "infrastructure secrets",
  );
});

Deno.test("deleteData: the delete stages into a root unit over the repository context's hook (swamp-club#3056)", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const marks: (string | undefined)[] = [];
  const markDirty = (path?: string) => {
    marks.push(path);
    return Promise.resolve();
  };
  const repoContext = stubRepoContext() as unknown as {
    markDirty: typeof markDirty;
    unifiedDataRepo: Record<string, unknown>;
  };
  repoContext.markDirty = markDirty;
  // As the data repository signals before it deletes.
  repoContext.unifiedDataRepo.delete = () =>
    signalChange(markDirty, { kind: "remove", path: "result" });
  const service = new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: repoContext as unknown as RepositoryContext,
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
  });
  const reports: UnscopedChange[] = [];
  const dispose = useUnscopedChangeReporterForTesting((report) => {
    reports.push(report);
  });
  try {
    assertEquals(
      await service.deleteData("worker-1", {
        modelType: "acme/invoices",
        modelId: "m-1",
        dataName: "result",
        dispatchId: "d-1",
      }),
      { deleted: true },
    );
  } finally {
    dispose();
  }
  assertEquals(reports, []);
  assertEquals(marks, ["result"]);
});

interface RecordingContext {
  context: RepositoryContext;
  queryOptions: unknown[];
  definitionReads: string[];
  outputReads: string[];
}

function recordingRepoContext(opts: {
  queryResult?: unknown[];
  byNameGlobal?: { definition: unknown; type: ModelType } | null;
  allDefinitions?: { definition: unknown; type: ModelType }[];
} = {}): RecordingContext {
  const recorded: RecordingContext = {
    context: undefined as unknown as RepositoryContext,
    queryOptions: [],
    definitionReads: [],
    outputReads: [],
  };
  recorded.context = {
    dataQueryService: {
      queryPage: pagedQuery(
        opts.queryResult ?? [],
        (options) => recorded.queryOptions.push(options),
      ),
    },
    unifiedDataRepo: {
      listVersions: () => Promise.resolve([1, 2]),
    },
    definitionRepo: {
      findByName: (type: ModelType) => {
        recorded.definitionReads.push(type.normalized);
        return Promise.resolve(Definition.create({ name: "my-invoice" }));
      },
      findByNameGlobal: () => Promise.resolve(opts.byNameGlobal ?? null),
      findAllGlobal: () => Promise.resolve(opts.allDefinitions ?? []),
      findAllIncludingAutoGlobal: () =>
        Promise.resolve(opts.allDefinitions ?? []),
    },
    outputRepo: {
      findById: (type: ModelType) => {
        recorded.outputReads.push(type.normalized);
        return Promise.resolve({ id: "out-1" });
      },
      findLatestByDefinition: (type: ModelType) => {
        recorded.outputReads.push(type.normalized);
        return Promise.resolve({ id: "out-1" });
      },
      findByDefinition: (type: ModelType) => {
        recorded.outputReads.push(type.normalized);
        return Promise.resolve([{ id: "out-1" }]);
      },
      findAll: (type: ModelType) => {
        recorded.outputReads.push(type.normalized);
        return Promise.resolve([{ id: "out-1" }]);
      },
      findPages: async function* (type: ModelType) {
        recorded.outputReads.push(type.normalized);
        yield* [[{ id: "out-1" }]];
      },
    },
  } as unknown as RepositoryContext;
  return recorded;
}

function recordingService(
  recorded: RecordingContext,
  dispatches?: DispatchRegistry,
): CapabilityService {
  return new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: recorded.context,
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
  });
}

function withTypedDispatch(
  dispatches: DispatchRegistry,
  modelType: string,
  dispatchId = "d-1",
  workerName = "worker-1",
) {
  dispatches.register({
    workerName,
    dispatchId,
    leaseId: `l-${dispatchId}`,
    modelDef: {} as never,
    modelType: ModelType.create(modelType),
    modelId: "m-1",
    methodName: "run",
    definitionName: "probe",
    definitionTags: {},
  });
}

function excludedTypes(recorded: RecordingContext): string[] {
  const options = recorded.queryOptions[0] as {
    excludeModelTypes?: string[];
  };
  return options.excludeModelTypes ?? [];
}

Deno.test("queryData: excludes both stored forms of every control-plane type from the query", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  await recordingService(recorded, dispatches).queryData("worker-1", {
    predicate: "isLatest == true",
  });
  const excluded = excludedTypes(recorded);
  for (
    const type of [
      "swamp/grant",
      "@swamp/grant",
      "@swamp/group",
      "swamp/pending-dispatch",
      "@swamp/fleet-probe",
      "swamp/fleet-probe",
    ]
  ) {
    assertEquals(excluded.includes(type), true, type);
  }
});

Deno.test("queryData: a worker cannot replace the control-plane exclusion", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  await recordingService(recorded, dispatches).queryData("worker-1", {
    predicate: "true",
    options: { limit: 5, excludeModelTypes: [] } as never,
  });
  const options = recorded.queryOptions[0] as {
    limit?: number;
    excludeModelTypes: string[];
  };
  assertEquals(options.limit, 5);
  assertEquals(options.excludeModelTypes.includes("@swamp/grant"), true);
});

Deno.test("queryData: rejects a hidden record that got past the exclusion, in any spelling", async () => {
  for (const modelType of ["@swamp/grant", "@@swamp/group", "@Swamp::Worker"]) {
    const dispatches = new DispatchRegistry();
    withDispatch(dispatches);
    const recorded = recordingRepoContext({
      queryResult: [{ id: "1", modelType }],
    });
    await assertRejects(
      () =>
        recordingService(recorded, dispatches).queryData("worker-1", {
          predicate: "true",
        }),
      Error,
      "not permitted from workers",
    );
  }
});

Deno.test("queryData: a fleet-probe dispatch still queries its own records", async () => {
  const dispatches = new DispatchRegistry();
  withTypedDispatch(dispatches, "swamp/fleet-probe");
  const recorded = recordingRepoContext({
    queryResult: [
      { id: "1", modelType: "swamp/fleet-probe" },
      { id: "2", modelType: "@swamp/fleet-probe" },
    ],
  });
  const result = await recordingService(recorded, dispatches).queryData(
    "worker-1",
    { predicate: 'modelType == "swamp/fleet-probe"' },
  );
  assertEquals(result.length, 2);
  const excluded = excludedTypes(recorded);
  assertEquals(excluded.includes("swamp/fleet-probe"), false);
  assertEquals(excluded.includes("@swamp/fleet-probe"), false);
  assertEquals(excluded.includes("@swamp/grant"), true);
});

Deno.test("queryData: without a dispatch registry every control-plane type is excluded", async () => {
  const recorded = recordingRepoContext();
  await recordingService(recorded).queryData("worker-1", { predicate: "true" });
  assertEquals(excludedTypes(recorded).includes("swamp/fleet-probe"), true);
});

Deno.test("readDefinition: a control-plane type reads as not found without touching the repository", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  const service = recordingService(recorded, dispatches);
  for (
    const definitionType of ["@swamp/grant", "swamp/group", "@@swamp/worker"]
  ) {
    assertEquals(
      await service.readDefinition("worker-1", {
        definitionType,
        idOrName: "anything",
      }),
      { found: false, definition: null },
    );
  }
  assertEquals(recorded.definitionReads, []);
  const visible = await service.readDefinition("worker-1", {
    definitionType: "@acme/invoices",
    idOrName: "my-invoice",
  }) as { found: boolean };
  assertEquals(visible.found, true);
  assertEquals(recorded.definitionReads, ["@acme/invoices"]);
});

function definitionLookups(
  hits: { byName?: Definition; byId?: Definition } = {},
): { service: CapabilityService; lookups: string[] } {
  const lookups: string[] = [];
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  recorded.context.definitionRepo.findByName = (_type, name) => {
    lookups.push(`name:${name}`);
    return Promise.resolve(hits.byName ?? null);
  };
  recorded.context.definitionRepo.findById = (_type, id) => {
    lookups.push(`id:${id}`);
    return Promise.resolve(hits.byId ?? null);
  };
  return { service: recordingService(recorded, dispatches), lookups };
}

Deno.test("readDefinition: a UUID no definition is named by is looked up as an id", async () => {
  const definition = Definition.create({ name: "my-invoice" });
  const { service, lookups } = definitionLookups({ byId: definition });
  const result = await service.readDefinition("worker-1", {
    definitionType: "@acme/invoices",
    idOrName: definition.id,
  }) as { found: boolean; definition: { name: string } };
  assertEquals(result.found, true);
  assertEquals(result.definition.name, "my-invoice");
  assertEquals(lookups, [`name:${definition.id}`, `id:${definition.id}`]);
});

Deno.test("readDefinition: a definition named by a UUID wins over one holding it as id", async () => {
  const uuid = crypto.randomUUID();
  const { service, lookups } = definitionLookups({
    byName: Definition.create({ name: uuid }),
    byId: Definition.create({ id: uuid, name: "holds-the-id" }),
  });
  const result = await service.readDefinition("worker-1", {
    definitionType: "@acme/invoices",
    idOrName: uuid,
  }) as { definition: { name: string } };
  assertEquals(result.definition.name, uuid);
  assertEquals(lookups, [`name:${uuid}`]);
});

Deno.test("readDefinition: only a whole UUID reaches the lookup by id, which builds a path from it", async () => {
  const uuid = crypto.randomUUID();
  for (
    const idOrName of [
      "my-invoice",
      `../../${uuid}`,
      `${uuid}/../secret`,
      `${uuid}\n`,
      "",
    ]
  ) {
    const { service, lookups } = definitionLookups({
      byId: Definition.create({ name: "never" }),
    });
    assertEquals(
      await service.readDefinition("worker-1", {
        definitionType: "@acme/invoices",
        idOrName,
      }),
      { found: false, definition: null },
    );
    assertEquals(lookups, [`name:${idOrName}`]);
  }
});

Deno.test("readDefinition: a control-plane id is refused before either lookup", async () => {
  const grant = Definition.create({ name: "grant" });
  const { service, lookups } = definitionLookups({ byId: grant });
  assertEquals(
    await service.readDefinition("worker-1", {
      definitionType: "@swamp/grant",
      idOrName: grant.id,
    }),
    { found: false, definition: null },
  );
  assertEquals(lookups, []);
});

Deno.test("readDefinition and resolveModel: send the definition's data form, not its private fields", async () => {
  const definition = Definition.create({
    type: "@acme/invoices",
    name: "my-invoice",
    tags: { owner: "team-a" },
    globalArguments: { region: "eu" },
    methods: { run: { arguments: { dryRun: true } } },
  });
  const { service } = definitionLookups({ byName: definition });
  const read = await service.readDefinition("worker-1", {
    definitionType: "@acme/invoices",
    idOrName: "my-invoice",
  }) as { definition: unknown };
  assertEquals(read.definition, definition.toData());

  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({
    byNameGlobal: { definition, type: ModelType.create("@acme/invoices") },
  });
  const resolved = await recordingService(recorded, dispatches).resolveModel(
    "worker-1",
    { modelIdOrName: "my-invoice" },
  ) as { definition: unknown };
  assertEquals(resolved.definition, definition.toData());
});

Deno.test("readOutput: a control-plane type reads as empty in each branch's shape", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  const service = recordingService(recorded, dispatches);
  const definitionId = crypto.randomUUID();
  assertEquals(
    await service.readOutput("worker-1", {
      modelType: "@swamp/grant",
      methodName: "create",
      outputId: crypto.randomUUID(),
    }),
    { result: null },
  );
  assertEquals(
    await service.readOutput("worker-1", {
      modelType: "@swamp/grant",
      definitionId,
      latestOnly: true,
    }),
    { result: null },
  );
  assertEquals(
    await service.readOutput("worker-1", {
      modelType: "@swamp/grant",
      definitionId,
    }),
    { result: [] },
  );
  assertEquals(
    await service.readOutput("worker-1", { modelType: "swamp/group" }),
    { result: [] },
  );
  assertEquals(recorded.outputReads, []);
});

Deno.test("listVersions: a control-plane type lists no versions", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const service = recordingService(recordingRepoContext(), dispatches);
  assertEquals(
    await service.listVersions("worker-1", {
      modelType: "@swamp/grant",
      modelId: "m-1",
      dataName: "grant",
    }),
    [],
  );
  assertEquals(
    await service.listVersions("worker-1", {
      modelType: "@acme/invoices",
      modelId: "m-1",
      dataName: "result",
    }),
    [1, 2],
  );
});

Deno.test("resolveModel: a control-plane record named like a user model does not shadow it", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const grant = {
    definition: Definition.create({ name: "shared" }),
    type: ModelType.create("@swamp/grant"),
  };
  const userModel = {
    definition: Definition.create({ name: "shared" }),
    type: ModelType.create("@acme/invoices"),
  };
  const recorded = recordingRepoContext({
    byNameGlobal: grant,
    allDefinitions: [grant, userModel],
  });
  const result = await recordingService(recorded, dispatches).resolveModel(
    "worker-1",
    { modelIdOrName: "shared" },
  ) as { found: boolean; modelType?: string };
  assertEquals(result.found, true);
  assertEquals(result.modelType, "@acme/invoices");
});

Deno.test("resolveModel: a control-plane record alone resolves as not found", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const grant = {
    definition: Definition.create({ name: "admins" }),
    type: ModelType.create("@swamp/grant"),
  };
  const recorded = recordingRepoContext({
    byNameGlobal: grant,
    allDefinitions: [grant],
  });
  assertEquals(
    await recordingService(recorded, dispatches).resolveModel("worker-1", {
      modelIdOrName: "admins",
    }),
    { found: false },
  );
});

Deno.test("readDefinition: an ambiguous dispatch is refused until the read names its dispatch", async () => {
  const dispatches = new DispatchRegistry();
  withTypedDispatch(dispatches, "swamp/fleet-probe", "d-1");
  withTypedDispatch(dispatches, "swamp/fleet-probe", "d-2");
  const service = recordingService(recordingRepoContext(), dispatches);
  await assertRejects(
    () =>
      service.readDefinition("worker-1", {
        definitionType: "swamp/fleet-probe",
        idOrName: "probe",
      }),
    Error,
    "dispatchId is required",
  );
  const scoped = await service.readDefinition("worker-1", {
    definitionType: "swamp/fleet-probe",
    idOrName: "probe",
    dispatchId: "d-2",
  }) as { found: boolean };
  assertEquals(scoped.found, true);
});

function auditedService(
  recorded: RecordingContext,
  dispatches: DispatchRegistry,
): { service: CapabilityService; events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  const service = new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: recorded.context,
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
    audit: () => ({
      emitter: {
        emit: (e: AuditEvent) => events.push(e),
      } as unknown as AuditEmitter,
      instanceId: "serve-1",
    }),
  });
  return { service, events };
}

const IDLE_READS: Array<
  [
    string,
    (service: CapabilityService, dispatchId?: string) => Promise<unknown>,
  ]
> = [
  [
    "readDefinition",
    (service, dispatchId) =>
      service.readDefinition("worker-1", {
        definitionType: "@acme/invoices",
        idOrName: "my-invoice",
        dispatchId,
      }),
  ],
  [
    "resolveModel",
    (service, dispatchId) =>
      service.resolveModel("worker-1", { modelIdOrName: "u-1", dispatchId }),
  ],
  ["readOutput", (service, dispatchId) =>
    service.readOutput("worker-1", {
      modelType: "@acme/invoices",
      methodName: "run",
      outputId: crypto.randomUUID(),
      dispatchId,
    })],
  ["readOutput", (service, dispatchId) =>
    service.readOutput("worker-1", {
      modelType: "@acme/invoices",
      definitionId: crypto.randomUUID(),
      latestOnly: true,
      dispatchId,
    })],
  ["readOutput", (service, dispatchId) =>
    service.readOutput("worker-1", {
      modelType: "@acme/invoices",
      dispatchId,
    })],
  ["listVersions", (service, dispatchId) =>
    service.listVersions("worker-1", {
      modelType: "@acme/invoices",
      modelId: "m-1",
      dataName: "result",
      dispatchId,
    })],
];

function userModelRepo(): RecordingContext {
  const userModel = {
    definition: Definition.create({ name: "my-invoice" }),
    type: ModelType.create("@acme/invoices"),
  };
  return recordingRepoContext({
    byNameGlobal: userModel,
    allDefinitions: [userModel],
  });
}

Deno.test("worker reads: a worker with no active dispatch is refused, reads nothing and is audited", async () => {
  for (const [verb, read] of IDLE_READS) {
    const recorded = userModelRepo();
    const { service, events } = auditedService(
      recorded,
      new DispatchRegistry(),
    );
    await assertRejects(
      () => read(service),
      Error,
      `${verb}: worker 'worker-1' has no active dispatch`,
    );
    assertEquals(recorded.definitionReads, [], verb);
    assertEquals(recorded.outputReads, [], verb);
    assertEquals(events.length, 1, verb);
    assertEquals(events[0].outcome, "denied");
    assertEquals(events[0].action, "worker.capability.refused");
    assertEquals(events[0].principalKind, "worker");
    assertEquals(events[0].principalId, "worker-1");
    assertEquals(events[0].detail, `${verb}; no active dispatch`);
  }
});

Deno.test("worker reads: a dispatch released before the read is refused", async () => {
  for (const [verb, read] of IDLE_READS) {
    const dispatches = new DispatchRegistry();
    withDispatch(dispatches);
    dispatches.unregister("worker-1", "d-1");
    const { service } = auditedService(userModelRepo(), dispatches);
    await assertRejects(
      () => read(service, "d-1"),
      Error,
      "no active dispatch",
      verb,
    );
  }
});

Deno.test("worker reads: a worker running a step reads as before and is not audited", async () => {
  for (const [verb, read] of IDLE_READS) {
    for (const dispatchId of [undefined, "d-1"]) {
      const dispatches = new DispatchRegistry();
      withDispatch(dispatches);
      const { service, events } = auditedService(userModelRepo(), dispatches);
      await read(service, dispatchId);
      assertEquals(events, [], verb);
    }
  }
});

Deno.test("worker reads: several dispatches without an id are refused and audited", async () => {
  for (const [verb, read] of IDLE_READS) {
    const dispatches = new DispatchRegistry();
    withTypedDispatch(dispatches, "acme/invoices", "d-1");
    withTypedDispatch(dispatches, "acme/invoices", "d-2");
    const { service, events } = auditedService(userModelRepo(), dispatches);
    await assertRejects(() => read(service), Error, "dispatchId is required");
    assertEquals(events.map((e) => e.detail), [`${verb}; ambiguous dispatch`]);
  }
});

Deno.test("worker reads: without a dispatch registry every read is answered", async () => {
  for (const [, read] of IDLE_READS) {
    await read(recordingService(userModelRepo()));
  }
});

function scopeCheckingVault(): CapabilityService {
  const checked = (vault: string, action: "read" | "write") =>
    currentVaultAccess()?.check(
      vault,
      action,
      action === "read" ? "get" : "put",
    ) ?? Promise.resolve();
  return new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: stubRepoContext(),
    dispatches: scopedDispatches(),
    createVaultService: () =>
      Promise.resolve({
        get: async (vault: string) => {
          await checked(vault, "read");
          return "secret";
        },
        getAnnotation: async (vault: string) => {
          await checked(vault, "read");
          return null;
        },
        put: (vault: string) => checked(vault, "write"),
        putAnnotation: (vault: string) => checked(vault, "write"),
        deleteAnnotation: (vault: string) => checked(vault, "write"),
      } as never),
  });
}

function scopedDispatches(): DispatchRegistry {
  const dispatches = new DispatchRegistry();
  dispatches.register({
    workerName: "worker-1",
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef: {} as never,
    modelType: ModelType.create("acme/invoices"),
    modelId: "m-1",
    methodName: "run",
    definitionName: "my-invoice",
    definitionTags: {},
    vaultAccess: RunVaultAccess.create({ allowedVaults: ["roomcontrol"] }),
  });
  return dispatches;
}

const SCOPED_CALLS: {
  name: string;
  call: (s: CapabilityService, vaultName: string) => Promise<unknown>;
}[] = [
  {
    name: "resolveSecret value",
    call: (s, vaultName) =>
      s.resolveSecret("worker-1", { vaultName, secretKey: "k" }),
  },
  {
    name: "resolveSecret annotation",
    call: (s, vaultName) =>
      s.resolveSecret("worker-1", {
        vaultName,
        secretKey: "k",
        annotation: true,
      }),
  },
  {
    name: "putSecret put",
    call: (s, vaultName) =>
      s.putSecret("worker-1", { vaultName, secretKey: "k", secretValue: "v" }),
  },
  {
    name: "putSecret putAnnotation",
    call: (s, vaultName) =>
      s.putSecret("worker-1", {
        vaultName,
        secretKey: "k",
        annotation: {} as never,
      }),
  },
  {
    name: "putSecret deleteAnnotation",
    call: (s, vaultName) =>
      s.putSecret("worker-1", {
        vaultName,
        secretKey: "k",
        deleteAnnotation: true,
      }),
  },
];

for (const { name, call } of SCOPED_CALLS) {
  Deno.test(`CapabilityService: ${name} is held to the dispatching run's vault scope`, async () => {
    const service = scopeCheckingVault();
    await assertRejects(
      () => call(service, "erp"),
      VaultAccessDeniedError,
    );
    await call(service, "roomcontrol");
  });
}

Deno.test("resolveSecret: refuses resource claims before a vault read and allows direct reads and annotations", async () => {
  const reads: string[] = [];
  const serviceFor = () => {
    const dispatches = new DispatchRegistry();
    dispatches.register({
      workerName: "worker-1",
      dispatchId: "d-1",
      leaseId: "l-1",
      modelDef: {} as never,
      modelType: ModelType.create("acme/invoices"),
      modelId: "m-1",
      methodName: "run",
      definitionName: "my-invoice",
      definitionTags: {},
      allowedSecrets: { staticRefs: [], hasDynamicRefs: true },
    });
    return new CapabilityService({
      repoDir: "/tmp/test",
      repoContext: stubRepoContext(),
      dispatches,
      createVaultService: () =>
        Promise.resolve({
          get: (_vault: string, key: string) => {
            reads.push(key);
            return Promise.resolve("s3cret");
          },
          getAnnotation: () => Promise.resolve("a note"),
        } as never),
    });
  };

  await assertRejects(
    () =>
      serviceFor().resolveSecret("worker-1", {
        vaultName: "default",
        secretKey: "token",
        resource: { name: "state-main", version: 1 },
      }),
    Error,
    "read a resource's sensitive fields through /data/secrets",
  );
  assertEquals(reads, []);
  assertEquals(
    await serviceFor().resolveSecret("worker-1", {
      vaultName: "default",
      secretKey: "token",
    }),
    { value: "s3cret" },
  );
  assertEquals(
    await serviceFor().resolveSecret("worker-1", {
      vaultName: "default",
      secretKey: "token",
      annotation: true,
    }),
    { value: "a note" },
  );
  assertEquals(reads, ["token"]);
});

function pagedService(
  recorded: RecordingContext,
  dispatches?: DispatchRegistry,
): CapabilityService {
  return new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: recorded.context,
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
    readPageSize: 2,
  });
}

function records(count: number): unknown[] {
  return Array.from(
    { length: count },
    (_, i) => ({ id: String(i), modelType: "acme/invoices" }),
  );
}

async function collectPages(
  pages: AsyncIterable<unknown[]>,
): Promise<unknown[][]> {
  const collected: unknown[][] = [];
  for await (const page of pages) collected.push(page);
  return collected;
}

Deno.test("streamQueryData: pages through the matches sorted by createdAt, each page after the last", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const pages = await collectPages(
    pagedService(recorded, dispatches).streamQueryData("worker-1", {
      predicate: "true",
      options: { loadAttributes: true },
    }),
  );
  assertEquals(pages.map((page) => page.length), [2, 2, 1]);
  assertEquals(
    pages.flat().map((r) => (r as { id: string }).id),
    ["0", "1", "2", "3", "4"],
  );
  const calls = recorded.queryOptions as {
    limit: number;
    loadAttributes: boolean;
    sort: { field: string; direction: string };
    after?: { key: string };
    excludeModelTypes: string[];
  }[];
  assertEquals(calls.length, 3);
  assertEquals(calls.map((c) => c.after?.key), [undefined, "1", "3"]);
  for (const call of calls) {
    assertEquals(call.limit, 2);
    assertEquals(call.loadAttributes, true);
    assertEquals(call.sort, { field: "createdAt", direction: "asc" });
    assertEquals(call.excludeModelTypes.includes("@swamp/grant"), true);
  }
});

Deno.test("streamQueryData: a worker limit caps the total across pages", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const pages = await collectPages(
    pagedService(recorded, dispatches).streamQueryData(
      "worker-1",
      { predicate: "true", options: { limit: 3 } },
    ),
  );
  assertEquals(pages.flat().length, 3);
  assertEquals(
    (recorded.queryOptions as { limit: number }[]).map((c) => c.limit),
    [2, 1],
  );
});

Deno.test("streamQueryData: a limit of zero or less answers nothing without querying", async () => {
  for (const limit of [0, -1]) {
    const dispatches = new DispatchRegistry();
    withDispatch(dispatches);
    const recorded = recordingRepoContext({ queryResult: records(5) });
    const result = await pagedService(recorded, dispatches).queryData(
      "worker-1",
      { predicate: "true", options: { limit } },
    );
    assertEquals(result, [], `limit ${limit}`);
    assertEquals(recorded.queryOptions, [], `limit ${limit}`);
  }
});

Deno.test("streamQueryData: a fractional limit keeps the unpaged result", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const pages = await collectPages(
    pagedService(recorded, dispatches).streamQueryData(
      "worker-1",
      { predicate: "true", options: { limit: 2.5 } },
    ),
  );
  assertEquals(pages.flat().length, 3);
});

Deno.test("streamQueryData: refusals are raised before any query runs", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const service = pagedService(recorded, dispatches);
  await assertRejects(
    () =>
      service.streamQueryData("worker-1", {
        predicate: "true",
        options: { select: "name" },
      }).next(),
    Error,
    "Select projections",
  );
  await assertRejects(
    () =>
      service.streamQueryData("worker-1", { predicate: "p".repeat(5000) })
        .next(),
    Error,
    "maximum length",
  );
  await assertRejects(
    () => service.streamQueryData("worker-2", { predicate: "true" }).next(),
    Error,
    "no active dispatch",
  );
  assertEquals(recorded.queryOptions, []);
});

Deno.test("streamQueryData: a dispatch released between pages stops the read before the next query", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const pages = pagedService(recorded, dispatches).streamQueryData(
    "worker-1",
    { predicate: "true" },
  );
  assertEquals(((await pages.next()).value as unknown[]).length, 2);
  dispatches.unregister("worker-1", "d-1");
  await assertRejects(() => pages.next(), Error, "dispatch ended");
  assertEquals(recorded.queryOptions.length, 1);
});

Deno.test("streamQueryData: a hidden record on a later page fails that page after the earlier ones were yielded", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({
    queryResult: [...records(2), { id: "g", modelType: "@swamp/grant" }],
  });
  const pages = pagedService(recorded, dispatches).streamQueryData(
    "worker-1",
    { predicate: "true" },
  );
  assertEquals(((await pages.next()).value as unknown[]).length, 2);
  await assertRejects(() => pages.next(), Error, "not permitted from workers");
});

Deno.test("streamQueryData: without a dispatch registry it pages to the end with no liveness check", async () => {
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const pages = await collectPages(
    pagedService(recorded).streamQueryData("worker-1", { predicate: "true" }),
  );
  assertEquals(pages.flat().length, 5);
  assertEquals(recorded.queryOptions.length, 3);
});

function withOutputPages(
  recorded: RecordingContext,
  pages: unknown[][],
): { pageSizes: number[] } {
  const seen = { pageSizes: [] as number[] };
  (recorded.context.outputRepo as unknown as {
    findPages: (
      type: ModelType,
      options: { pageSize: number },
    ) => AsyncGenerator<unknown[]>;
  }).findPages = async function* (type, options) {
    recorded.outputReads.push(type.normalized);
    seen.pageSizes.push(options.pageSize);
    yield* pages;
  };
  return seen;
}

Deno.test("streamOutputList: yields each page of outputs and readOutput collects them", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  const seen = withOutputPages(recorded, [[{ id: "a" }, { id: "b" }], [{
    id: "c",
  }]]);
  const service = pagedService(recorded, dispatches);
  assertEquals(
    await collectPages(
      service.streamOutputList("worker-1", { modelType: "acme/invoices" }),
    ),
    [[{ id: "a" }, { id: "b" }], [{ id: "c" }]],
  );
  assertEquals(
    await service.readOutput("worker-1", { modelType: "acme/invoices" }),
    { result: [{ id: "a" }, { id: "b" }, { id: "c" }] },
  );
  assertEquals(seen.pageSizes, [2, 2]);
});

Deno.test("streamOutputList: a control-plane type yields nothing without reading", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  withOutputPages(recorded, [[{ id: "a" }]]);
  assertEquals(
    await collectPages(
      pagedService(recorded, dispatches).streamOutputList("worker-1", {
        modelType: "@swamp/grant",
      }),
    ),
    [],
  );
  assertEquals(recorded.outputReads, []);
});

Deno.test("streamOutputList: a dispatch released between pages stops the read", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext();
  withOutputPages(recorded, [[{ id: "a" }], [{ id: "b" }]]);
  const pages = pagedService(recorded, dispatches).streamOutputList(
    "worker-1",
    { modelType: "acme/invoices" },
  );
  assertEquals((await pages.next()).value, [{ id: "a" }]);
  dispatches.unregister("worker-1", "d-1");
  await assertRejects(() => pages.next(), Error, "dispatch ended");
});

Deno.test("queryData: the control-socket verb reads the whole reply in one sorted query", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const result = await pagedService(recorded, dispatches).queryData(
    "worker-1",
    { predicate: "true" },
  );
  assertEquals(result.length, 5);
  const calls = recorded.queryOptions as {
    limit: number;
    sort: { field: string; direction: string };
  }[];
  assertEquals(calls.length, 1);
  assertEquals(calls[0].limit, Infinity);
  assertEquals(calls[0].sort, { field: "createdAt", direction: "asc" });
});

Deno.test("streamQueryData: a dispatch re-registered under the same id between pages stops the read", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(5) });
  const pages = pagedService(recorded, dispatches).streamQueryData(
    "worker-1",
    { predicate: "true" },
  );
  assertEquals(((await pages.next()).value as unknown[]).length, 2);
  dispatches.unregister("worker-1", "d-1");
  withDispatch(dispatches);
  await assertRejects(() => pages.next(), Error, "dispatch ended");
  assertEquals(recorded.queryOptions.length, 1);
});

Deno.test("CapabilityService: a read page size below one pages one record at a time", async () => {
  const dispatches = new DispatchRegistry();
  withDispatch(dispatches);
  const recorded = recordingRepoContext({ queryResult: records(3) });
  const service = new CapabilityService({
    repoDir: "/tmp/test",
    repoContext: recorded.context,
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
    readPageSize: 0,
  });
  const pages = await collectPages(
    service.streamQueryData("worker-1", { predicate: "true" }),
  );
  assertEquals(pages.map((page) => page.length), [1, 1, 1]);
});

function runModelService(run?: ActiveDispatch["runModel"]) {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches);
  const dispatch = dispatches.forDispatch("worker-1", "d-1")!;
  dispatch.runModel = run;
  return { dispatch, service: createService(dispatches) };
}

const RUN_REQUEST = { definition: "ledger", method: "record" };
const RUN_PARAMS = { ...RUN_REQUEST, dispatchId: "d-1" };

Deno.test("CapabilityService: runModel is refused without a dispatch that can start runs", async () => {
  const { service } = runModelService();
  const signal = new AbortController().signal;
  await assertRejects(() =>
    service.runModel("worker-1", { ...RUN_PARAMS, dispatchId: "other" }, signal)
  );
  await assertRejects(() => service.runModel("worker-1", RUN_PARAMS, signal));
});

Deno.test("CapabilityService: runModel passes the request on and returns handles without attributes", async () => {
  const seen: unknown[] = [];
  const { service } = runModelService((options) => {
    seen.push(options);
    return Promise.resolve({
      ok: true,
      resources: [{ name: "entry", attributes: { raw: "x" } }] as never,
    });
  });
  const result = await service.runModel(
    "worker-1",
    RUN_PARAMS,
    new AbortController().signal,
  );
  assertEquals(result as unknown, { ok: true, resources: [{ name: "entry" }] });
  assertEquals(seen, [RUN_REQUEST]);
});

Deno.test("CapabilityService: a failed nested run reaches the worker whole, masked, with no stack or repo path", async () => {
  const long = "x".repeat(500);
  const { service, dispatch } = runModelService(() =>
    Promise.resolve({
      ok: false,
      error: {
        message: `/tmp/test/models/a.yaml run-canary step-canary ${long}`,
        stack: "at /tmp/test/a.ts",
      },
    })
  );
  dispatch.runRedactor = new SecretRedactor();
  dispatch.runRedactor.addSecret("run-canary");
  dispatch.redactor = new SecretRedactor();
  dispatch.redactor.addSecret("step-canary");
  assertEquals(
    await service.runModel(
      "worker-1",
      RUN_PARAMS,
      new AbortController().signal,
    ),
    {
      ok: false,
      error: { message: `<repo>/models/a.yaml *** *** ${long}` },
    },
  );
});

Deno.test("CapabilityService: a secret read by the worker is masked by the run's redactor too", async () => {
  const dispatches = new DispatchRegistry();
  withDispatchAndSecrets(dispatches, { staticRefs: [], hasDynamicRefs: true });
  const dispatch = dispatches.forDispatch("worker-1", "d-1")!;
  dispatch.runRedactor = new SecretRedactor();
  const service = createServiceWithVault(dispatches, { key: "loaded-canary" });
  await service.resolveSecret("worker-1", {
    vaultName: "v",
    secretKey: "key",
    dispatchId: "d-1",
  });
  assertEquals(dispatch.runRedactor.redact("a loaded-canary"), "a ***");
});
