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
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { z } from "zod";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { Data } from "../src/domain/data/data.ts";
import { CompositeUnifiedDataRepository } from "../src/domain/data/composite_data_repository.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { ResourceOutputSpec } from "../src/domain/models/model.ts";
import {
  createFileWriterFactory,
  createResourceReader,
  createResourceWriter,
  SENSITIVE_FIELDS_TAG,
  SENSITIVE_FIELDS_VERSION,
  SENSITIVE_FIELDS_VERSION_TAG,
  sensitiveVaultReferences,
} from "../src/domain/models/data_writer.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { ResourceSensitiveFieldsInvalidError } from "../src/domain/vaults/secret_reference_errors.ts";
import {
  isSecretNotFoundError,
  SECRET_NOT_FOUND_CODE,
  SecretNotFoundError,
} from "../src/domain/vaults/secret_not_found_error.ts";
import { SecretNotFoundError as ExtensionSecretNotFoundError } from "../packages/testing/vault_types.ts";
import { PathTraversalError } from "../src/infrastructure/persistence/safe_path.ts";
import { createEphemeralStore } from "../src/infrastructure/persistence/ephemeral_store.ts";
import { SecretRedactor } from "../src/domain/secrets/secret_redactor.ts";
import { extractVaultReferences } from "../src/domain/expressions/vault_reference_extractor.ts";
import type { VaultExtractionResult } from "../src/domain/expressions/vault_reference_extractor.ts";
import { RpcChannel } from "../src/domain/remote/rpc_channel.ts";
import { bagReferenceId } from "../src/serve/dispatch_registry.ts";
import {
  type DispatchParams,
  LEGACY_PLAINTEXT_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
} from "../src/domain/remote/protocol.ts";
import { bridgeCapabilityVerbs } from "../src/worker/runner_bridge.ts";
import { DataPlaneClient } from "../src/worker/data_plane_client.ts";
import { createRemoteMethodContext } from "../src/worker/remote_method_context.ts";
import { dataContentPath } from "../src/serve/capability_service.ts";
import {
  BASELINE_VAULT,
  type BaselineOrchestrator,
  type BaselineOrchestratorOptions,
  canary,
  startBaselineOrchestrator,
  withTempDir,
} from "./remote_secrets_baseline_harness.ts";

await initializeLogging({});

const WORKER = "w-read-resource";
const SPEC = "secret";

const RESOURCE_SPECS: Record<string, ResourceOutputSpec> = {
  [SPEC]: {
    description: "a resource with one sensitive field",
    schema: z.object({
      password: z.string().meta({ sensitive: true }),
      note: z.string(),
    }),
    lifetime: "infinite",
    garbageCollection: 5,
  },
};

interface Fixture {
  o: BaselineOrchestrator;
  typeA: ModelType;
  modelIdA: string;
  typeB: ModelType;
  modelIdB: string;
  dispatchId: string;
  context: ReturnType<typeof createRemoteMethodContext>["context"];
  credential: string;
}

function vaultRef(key: string): string {
  return `\${{ vault.get('${BASELINE_VAULT}', '${key}') }}`;
}

async function seedResource(
  o: BaselineOrchestrator,
  type: ModelType,
  modelId: string,
  name: string,
  content: Record<string, unknown>,
  extraTags: Record<string, string> = {},
): Promise<void> {
  const data = Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "resource", specName: SPEC, ...extraTags },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: modelId,
    },
  });
  await o.repoContext.unifiedDataRepo.save(
    type,
    modelId,
    data,
    new TextEncoder().encode(JSON.stringify(content)),
  );
}

function channelPair(): [RpcChannel, RpcChannel] {
  const a: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => b.handleRaw(data)),
  });
  const b: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => a.handleRaw(data)),
  });
  return [a, b];
}

async function withFixture(
  fn: (f: Fixture) => Promise<void>,
  allowedSecrets: VaultExtractionResult | null = extractVaultReferences(
    {},
    {},
  ),
  // The current version reads sensitive fields through the protected load
  // route; a version 5 dispatch reads them through resolveSecret.
  protocolVersion: number = REMOTE_PROTOCOL_VERSION,
  orchestratorOptions: BaselineOrchestratorOptions = {},
): Promise<void> {
  await withTempDir(async (dir) => {
    const o = await startBaselineOrchestrator(dir, orchestratorOptions);
    const abort = new AbortController();
    const suffix = crypto.randomUUID().slice(0, 8);
    const typeA = ModelType.create(`test/baseline-rr-a-${suffix}`);
    const typeB = ModelType.create(`test/baseline-rr-b-${suffix}`);
    const modelIdA = crypto.randomUUID();
    const modelIdB = crypto.randomUUID();
    const dispatchId = `d-${crypto.randomUUID()}`;
    try {
      o.dispatches.register({
        workerName: WORKER,
        dispatchId,
        leaseId: `l-${dispatchId}`,
        modelDef: {} as never,
        modelType: typeA,
        modelId: modelIdA,
        methodName: "run",
        definitionName: "baseline-rr",
        definitionTags: {},
        allowedSecrets: allowedSecrets ?? undefined,
        bagReferences: new Set(
          (allowedSecrets?.staticRefs ?? []).map((ref) =>
            bagReferenceId(ref.vaultName, ref.secretKey)
          ),
        ),
        protocolVersion,
      });
      const record = o.gateway.sessions.issueForDispatch(WORKER, dispatchId);

      const [serveSide, supervisorSide] = channelPair();
      o.capabilityService.registerHandlers(serveSide, WORKER);
      const [bridgeChild, runner] = channelPair();
      bridgeCapabilityVerbs({
        childChannel: bridgeChild,
        orchestratorChannel: supervisorSide,
        dispatchId,
        signal: abort.signal,
      });
      const client = new DataPlaneClient({
        baseUrl: o.dataPlaneUrl,
        credential: () => record.credential,
      });
      const dispatch: DispatchParams = {
        dispatchId,
        leaseId: `l-${dispatchId}`,
        execution: {
          protocolVersion,
          modelType: typeA.normalized,
          modelId: modelIdA,
          methodName: "run",
          globalArgs: {},
          methodArgs: {},
          definitionMeta: {
            id: modelIdA,
            name: "baseline-rr",
            version: 1,
            tags: {},
          },
        },
        bundleFingerprint: "builtin:baseline",
        reportBundleFingerprints: [],
        extensionBundles: [],
        environmentSnapshot: {},
      };
      const { context } = createRemoteMethodContext({
        channel: runner,
        client,
        dispatch,
        scratchDir: dir,
        resourceSpecs: RESOURCE_SPECS,
        signal: abort.signal,
        dataPlaneCapabilities: [],
      });
      await fn({
        o,
        typeA,
        modelIdA,
        typeB,
        modelIdB,
        dispatchId,
        context,
        credential: record.credential,
      });
    } finally {
      abort.abort();
      o.gateway.sessions.revokeDispatch(WORKER, dispatchId);
      o.dispatches.unregister(WORKER, dispatchId);
      await o.shutdown();
    }
  });
}

async function readLocally(
  f: Fixture,
  name: string,
): Promise<Record<string, unknown> | null> {
  const vault = await VaultService.fromRepository(f.o.repoDir);
  return await createResourceReader(
    f.o.repoContext.unifiedDataRepo,
    f.typeA,
    f.modelIdA,
    vault,
    new SecretRedactor(),
    RESOURCE_SPECS,
  )(name);
}

Deno.test({
  name:
    "remote secrets baseline: readResource: getData is held to the dispatch's behavior type",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withFixture(async (f) => {
      await seedResource(f.o, f.typeA, f.modelIdA, "own", { note: "a" });
      await seedResource(f.o, f.typeB, f.modelIdB, "other", { note: "b" });

      assertEquals(await f.context.readResource!("own"), { note: "a" });

      const repo = f.context.dataRepository;
      await assertRejects(
        () => repo.findByName(f.typeB, f.modelIdB, "other"),
        Error,
        `getData: behavior type '${f.typeB.normalized}' is outside the active dispatch scope`,
      );
    });
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: the data-plane bytes read is held to the dispatch's behavior type",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withFixture(async (f) => {
      const otherSecret = canary("rr-bytes");
      await seedResource(f.o, f.typeB, f.modelIdB, "other", {
        note: otherSecret,
      });

      const response = await fetch(
        `${f.o.dataPlaneUrl}${
          dataContentPath(f.typeB.normalized, f.modelIdB, "other", 1)
        }`,
        { headers: { authorization: `Bearer ${f.credential}` } },
      );
      assertEquals(response.status, 403);
      const body = await response.text();
      assertStringIncludes(
        body,
        `Behavior type '${f.typeB.normalized}' is outside the active dispatch scope`,
      );
      assertEquals(body.includes(otherSecret), false);
    });
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: a tagged sensitive field resolves through a resource claim serve verifies against the record, with the allowlist empty (swamp-club#3529)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const secret = canary("rr-tagged");
    const other = `rr-other-${crypto.randomUUID()}`;
    await withFixture(
      async (f) => {
        await f.o.putSecret(other, canary("rr-other"));
        const { writeResource } = createResourceWriter(
          f.o.repoContext.unifiedDataRepo,
          f.typeA,
          f.modelIdA,
          RESOURCE_SPECS,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          await VaultService.fromRepository(f.o.repoDir),
          "run",
        );
        const handle = await writeResource(SPEC, "tagged", {
          password: secret,
          note: "n",
        });
        assertEquals(
          handle.tags[SENSITIVE_FIELDS_VERSION_TAG],
          SENSITIVE_FIELDS_VERSION,
        );
        const [{ key }] = sensitiveVaultReferences(handle.attributes!, [
          "password",
        ]);
        await seedResource(f.o, f.typeA, f.modelIdA, "plain", {
          password: vaultRef(other),
          note: "n",
        });

        // the allowlist is empty, so the read resolves only because the reader
        // claims the record and serve verifies the claim against that record's
        // tagged fields
        assertEquals(await f.context.readResource!("tagged"), {
          password: secret,
          note: "n",
        });

        const resolve = (
          secretKey: string,
          resource?: { name: string; version: number },
        ) =>
          f.o.capabilityService.resolveSecret(WORKER, {
            vaultName: BASELINE_VAULT,
            secretKey,
            dispatchId: f.dispatchId,
            ...(resource ? { resource } : {}),
          });
        await assertRejects(
          () => resolve(key),
          Error,
          `resolveSecret: secret '${key}' is not referenced by the dispatched step`,
        );
        const refused = (k: string, name: string, reason: string) =>
          `resolveSecret: secret '${k}' is not a tagged sensitive field of resource '${name}' (${reason})`;
        await assertRejects(
          () => resolve(key, { name: "missing", version: 1 }),
          Error,
          refused(
            key,
            "missing",
            "no such resource of the dispatched behavior",
          ),
        );
        await assertRejects(
          () => resolve(other, { name: "tagged", version: 1 }),
          Error,
          refused(other, "tagged", "its sensitive fields do not reference it"),
        );
        await assertRejects(
          () => resolve(other, { name: "plain", version: 1 }),
          Error,
          refused(other, "plain", "the record has no sensitive fields"),
        );
        await assertRejects(
          () => resolve(key, { name: "tagged", version: 2 }),
          Error,
          refused(key, "tagged", "no such resource of the dispatched behavior"),
        );
      },
      undefined,
      LEGACY_PLAINTEXT_PROTOCOL_VERSION,
    );
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: legacy forged tags and unvaulted dotted keys cannot authorize a secret (swamp-club#3529)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const key = `rr-preplanted-${crypto.randomUUID()}`;
    for (
      const [version, reason] of [
        [
          LEGACY_PLAINTEXT_PROTOCOL_VERSION,
          "the record predates verified sensitive-field writes",
        ],
        [REMOTE_PROTOCOL_VERSION, "resource_claim_refused"],
      ] as const
    ) {
      await withFixture(
        async (f) => {
          await f.o.putSecret(key, canary("rr-preplanted"));
          // shapes older writers could persist: a caller-supplied tag on an
          // ordinary field, or a dotted own key skipped by vaulting; neither
          // has the corrected writer's version stamp
          for (
            const { name, content, tag } of [
              {
                name: "forged-tag",
                content: { note: vaultRef(key) },
                tag: '["note"]',
              },
              {
                name: "dotted-key",
                content: { "a.b": vaultRef(key) },
                tag: "*",
              },
            ]
          ) {
            await seedResource(f.o, f.typeA, f.modelIdA, name, content, {
              [SENSITIVE_FIELDS_TAG]: tag,
            });
            await assertRejects(
              () => f.context.readResource!(name),
              Error,
              reason,
            );
          }
        },
        undefined,
        version,
      );
    }
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: overlapping sensitive fields retain writer references through redaction and claim authorization",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withFixture(async (f) => {
      const secret = canary("overlapping");
      const host = "192.0.2.10";
      const redactor = new SecretRedactor();
      redactor.addSecret(host);
      const { writeResource } = createResourceWriter(
        f.o.repoContext.unifiedDataRepo,
        f.typeA,
        f.modelIdA,
        {
          [SPEC]: {
            schema: z.object({
              credentials: z.object({
                token: z.string().meta({ sensitive: true }),
                note: z.string(),
              }).meta({ sensitive: true }),
            }),
            sensitiveOutput: true,
            lifetime: "infinite",
            garbageCollection: 5,
          },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        await VaultService.fromRepository(f.o.repoDir),
        "run",
        undefined,
        redactor,
      );
      const name = `overlapping-${host}`;
      await writeResource(SPEC, name, {
        credentials: { token: secret, note: "preserved" },
      });
      const expected = {
        credentials: JSON.stringify({ token: secret, note: "preserved" }),
      };
      assertEquals(await f.context.readResource!(name), expected);
      assertEquals(await readLocally(f, name), expected);
    });
  },
});

Deno.test({
  name:
    "remote secrets baseline: resource claims refuse content shadowed by an ephemeral file between metadata and content reads",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withFixture(
      async (f) => {
        const persistent = f.o.repoContext.unifiedDataRepo;
        const ephemeral = createEphemeralStore(persistent.namespace);
        try {
          const repo = new CompositeUnifiedDataRepository(
            persistent,
            ephemeral.repo,
          );
          const dispatch = f.o.dispatches.forDispatch(WORKER, f.dispatchId);
          assertExists(dispatch);
          dispatch.dataRepo = repo;
          const target = `shadow-target-${crypto.randomUUID()}`;
          await f.o.putSecret(target, canary("shadow-target"));
          const original = canary("shadow-original");
          const { writeResource } = createResourceWriter(
            repo,
            f.typeA,
            f.modelIdA,
            RESOURCE_SPECS,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            await VaultService.fromRepository(f.o.repoDir),
            "run",
          );
          const resource = await writeResource(SPEC, "state", {
            password: original,
            note: "persistent",
          });
          const [{ vaultName, key }] = sensitiveVaultReferences(
            resource.attributes!,
            ["password"],
          );
          // straight to the ephemeral store: the composite refuses a file over
          // the persistent resource, and the verifier must still refuse one
          // an older binary left there
          const { createFileWriter } = createFileWriterFactory(
            ephemeral.repo,
            f.typeA,
            f.modelIdA,
            {
              shadow: {
                contentType: "application/json",
                lifetime: "ephemeral",
                garbageCollection: 5,
              },
            },
          );
          const findByName = repo.findByName.bind(repo);
          let shadowWritten = false;
          repo.findByName = async (...args) => {
            const metadata = await findByName(...args);
            if (!shadowWritten) {
              shadowWritten = true;
              // complete a normal file write after persistent metadata was
              // selected and before the claim verifier asks for its content
              const shadow = await createFileWriter("shadow", "state")
                .writeText(
                  JSON.stringify({ password: vaultRef(target) }),
                );
              assertEquals(shadow.version, resource.version);
            }
            return metadata;
          };
          const resolve = (secretKey: string) =>
            f.o.capabilityService.resolveSecret(WORKER, {
              dispatchId: f.dispatchId,
              vaultName,
              secretKey,
              resource: { name: "state", version: resource.version },
            });
          await assertRejects(
            () => resolve(target),
            Error,
            "the record content does not match its checksum",
          );
          assertEquals(shadowWritten, true);
          // A failed check must not cache the shadow file's arbitrary reference.
          // Once it is gone, only the genuine writer's reference is admitted.
          await ephemeral.repo.delete(f.typeA, f.modelIdA, "state");
          await assertRejects(
            () => resolve(target),
            Error,
            "its sensitive fields do not reference it",
          );
          assertEquals(await resolve(key), { value: original });
        } finally {
          ephemeral.dispose();
        }
      },
      undefined,
      LEGACY_PLAINTEXT_PROTOCOL_VERSION,
    );
  },
});

Deno.test({
  name:
    "remote secrets baseline: resource claims refuse symlinks into another behavior's records",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const level of ["resource", "model", "content"] as const) {
      await withFixture(
        async (f) => {
          const repo = f.o.repoContext.unifiedDataRepo;
          const vault = await VaultService.fromRepository(f.o.repoDir);
          const write = async (type: ModelType, modelId: string) => {
            const { writeResource } = createResourceWriter(
              repo,
              type,
              modelId,
              RESOURCE_SPECS,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              vault,
              "run",
            );
            return await writeResource(SPEC, "state", {
              password: canary("symlink-target"),
              note: "n",
            });
          };
          const own = await write(f.typeA, f.modelIdA);
          const other = await write(f.typeB, f.modelIdB);
          const [{ vaultName, key }] = sensitiveVaultReferences(
            other.attributes!,
            ["password"],
          );
          const ownVersion = repo.getPath(
            f.typeA,
            f.modelIdA,
            "state",
            own.version,
          );
          const otherVersion = repo.getPath(
            f.typeB,
            f.modelIdB,
            "state",
            other.version,
          );
          const atLevel = (version: string) =>
            level === "content"
              ? join(version, "raw")
              : level === "resource"
              ? dirname(version)
              : dirname(dirname(version));
          const linked = atLevel(ownVersion);
          await Deno.remove(linked, { recursive: level !== "content" });
          await Deno.symlink(atLevel(otherVersion), linked, {
            type: level === "content" ? "file" : "dir",
          });
          await assertRejects(
            () =>
              f.o.capabilityService.resolveSecret(WORKER, {
                vaultName,
                secretKey: key,
                dispatchId: f.dispatchId,
                resource: { name: "state", version: own.version },
              }),
            PathTraversalError,
          );
        },
        undefined,
        LEGACY_PLAINTEXT_PROTOCOL_VERSION,
      );
    }
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: a legacy tagged reference still resolves when the arguments independently allow it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const key = `rr-authorized-${crypto.randomUUID()}`;
    const secret = canary("rr-authorized");
    await withFixture(async (f) => {
      await f.o.putSecret(key, secret);
      await seedResource(f.o, f.typeA, f.modelIdA, "legacy-tagged", {
        password: vaultRef(key),
        note: "n",
      }, { [SENSITIVE_FIELDS_TAG]: '["password"]' });
      assertEquals(await f.context.readResource!("legacy-tagged"), {
        password: secret,
        note: "n",
      });
    }, {
      staticRefs: [{ vaultName: BASELINE_VAULT, secretKey: key }],
      hasDynamicRefs: false,
    });
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: an untagged record resolves from the resource schema remotely as locally (swamp-club#3530)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const key = `rr-untagged-${crypto.randomUUID()}`;
    const secret = canary("rr-untagged");
    // no allowlist at all, so the resolveSecret for the schema-sensitive field
    // is allowed; under a dispatch's default empty allowlist serve refuses it
    // and the read fails loudly
    await withFixture(
      async (f) => {
        await f.o.putSecret(key, secret);
        await seedResource(f.o, f.typeA, f.modelIdA, "untagged", {
          password: vaultRef(key),
          note: "n",
        });

        assertEquals(await f.context.readResource!("untagged"), {
          password: secret,
          note: "n",
        });
        assertEquals(await readLocally(f, "untagged"), {
          password: secret,
          note: "n",
        });
      },
      null,
      LEGACY_PLAINTEXT_PROTOCOL_VERSION,
    );
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: a version 6 read of an untagged record resolves a reference in the dispatch's bag, and is refused for any other, with no schema fallback on serve (typed-secrets 5.2)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const key = `rr-untagged-v6-${crypto.randomUUID()}`;
    const secret = canary("rr-untagged-v6");
    // the route verifies tagged claims only: a reference an untagged record
    // holds is admitted by the bag, and refused otherwise
    await withFixture(async (f) => {
      await f.o.putSecret(key, secret);
      await seedResource(f.o, f.typeA, f.modelIdA, "untagged", {
        password: vaultRef(key),
        note: "n",
      });
      assertEquals(await f.context.readResource!("untagged"), {
        password: secret,
        note: "n",
      });
    }, {
      staticRefs: [{ vaultName: BASELINE_VAULT, secretKey: key }],
      hasDynamicRefs: false,
    });
    await withFixture(async (f) => {
      await f.o.putSecret(key, secret);
      await seedResource(f.o, f.typeA, f.modelIdA, "untagged", {
        password: vaultRef(key),
        note: "n",
      });
      const error = await assertRejects(
        () => f.context.readResource!("untagged"),
        Error,
        "resource_claim_refused",
      );
      assertEquals(error.message.includes(secret), false);
    }, { staticRefs: [], hasDynamicRefs: true });
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: a malformed sensitive-fields tag fails the read on both executors (swamp-club#3530)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const malformed of ['["password"', "[1,2]"]) {
      const key = `rr-malformed-${crypto.randomUUID()}`;
      const secret = canary("rr-malformed");
      await withFixture(async (f) => {
        await f.o.putSecret(key, secret);
        await seedResource(f.o, f.typeA, f.modelIdA, "malformed", {
          password: vaultRef(key),
          note: "n",
        }, { [SENSITIVE_FIELDS_TAG]: malformed });

        for (
          const read of [
            () => f.context.readResource!("malformed"),
            () => readLocally(f, "malformed"),
          ]
        ) {
          const error = await assertRejects(
            read,
            ResourceSensitiveFieldsInvalidError,
            "malformed",
          );
          assertEquals(error.code, "secret_reference_invalid", malformed);
        }
      }, null);
    }
  },
});

async function writeState(
  f: Fixture,
): Promise<{ vaultName: string; key: string }> {
  const { writeResource } = createResourceWriter(
    f.o.repoContext.unifiedDataRepo,
    f.typeA,
    f.modelIdA,
    RESOURCE_SPECS,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    await VaultService.fromRepository(f.o.repoDir),
    "run",
  );
  const written = await writeResource(SPEC, "state", {
    password: canary("session"),
    note: "n",
  });
  const [{ vaultName, key }] = sensitiveVaultReferences(
    written.attributes!,
    ["password"],
  );
  return { vaultName, key };
}

Deno.test({
  name:
    "remote secrets baseline: readResource: a deleted vault key rejects with secret_not_found over resolveSecret and the load route",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (
      const version of [
        LEGACY_PLAINTEXT_PROTOCOL_VERSION,
        REMOTE_PROTOCOL_VERSION,
      ]
    ) {
      await withFixture(
        async (f) => {
          const { vaultName, key } = await writeState(f);
          const vault = await VaultService.fromRepository(f.o.repoDir);
          await vault.delete(vaultName, key);
          const error = await assertRejects(
            () => f.context.readResource!("state"),
            SecretNotFoundError,
          );
          assertEquals(error.code, SECRET_NOT_FOUND_CODE);
          assertEquals(error.vaultName, vaultName);
          assertEquals(error.key, key);
        },
        undefined,
        version,
      );
    }
  },
});

Deno.test({
  name:
    "remote secrets baseline: readResource: an extension store's own SecretNotFoundError class reaches the worker as secret_not_found, and its other failures do not",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const missing of [true, false]) {
      let target: string | undefined;
      await withFixture(
        async (f) => {
          target = (await writeState(f)).key;
          const error = await assertRejects(() =>
            f.context.readResource!("state")
          );
          assertEquals(isSecretNotFoundError(error), missing);
          assertEquals(error instanceof SecretNotFoundError, missing);
        },
        undefined,
        REMOTE_PROTOCOL_VERSION,
        {
          wrapDataPlaneVault: (vault) => {
            const get = vault.get.bind(vault);
            vault.get = (vaultName, key, callerContext) => {
              if (key !== target) return get(vaultName, key, callerContext);
              return Promise.reject(
                missing
                  ? new ExtensionSecretNotFoundError(vaultName, key)
                  : new Error("vault token expired"),
              );
            };
            return vault;
          },
        },
      );
    }
  },
});
