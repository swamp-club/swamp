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
import "../src/domain/models/models.ts";
import {
  Definition,
  type DefinitionId,
} from "../src/domain/definitions/definition.ts";
import type { DefinitionRepository } from "../src/domain/definitions/repositories.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  type DispatchParams,
  REMOTE_PROTOCOL_VERSION,
} from "../src/domain/remote/protocol.ts";
import { RpcChannel } from "../src/domain/remote/rpc_channel.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../src/infrastructure/persistence/paths.ts";
import type { RepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { CapabilityService } from "../src/serve/capability_service.ts";
import { DispatchRegistry } from "../src/serve/dispatch_registry.ts";
import type { DataPlaneClient } from "../src/worker/data_plane_client.ts";
import { createRemoteMethodContext } from "../src/worker/remote_method_context.ts";

await initializeLogging({});

const WORKER = "w-definitions";
const CALLER_TYPE = ModelType.create("@acme/caller");
const HELPER_TYPE = ModelType.create("@acme/helper");
const OTHER_TYPE = ModelType.create("@acme/other");
const GRANT_TYPE = ModelType.create("swamp/grant");

interface Fixture {
  local: DefinitionRepository;
  remote: DefinitionRepository;
  primary: Definition;
  auto: Definition;
  grant: Definition;
}

function remoteRepository(
  repoDir: string,
  definitionRepo: DefinitionRepository,
): DefinitionRepository {
  const dispatches = new DispatchRegistry();
  dispatches.register({
    workerName: WORKER,
    dispatchId: "d-1",
    leaseId: "l-1",
    modelDef: {} as never,
    modelType: CALLER_TYPE,
    modelId: "m-1",
    methodName: "run",
    definitionName: "caller",
    definitionTags: {},
  });
  const service = new CapabilityService({
    repoDir,
    repoContext: { definitionRepo } as unknown as RepositoryContext,
    dispatches,
    createVaultService: () => Promise.reject(new Error("no vault")),
  });
  const worker: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => serve.handleRaw(data)),
  });
  const serve: RpcChannel = new RpcChannel({
    send: (data) => void Promise.resolve().then(() => worker.handleRaw(data)),
  });
  service.registerHandlers(serve, WORKER);
  const dispatch: DispatchParams = {
    dispatchId: "d-1",
    leaseId: "l-1",
    execution: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      modelType: CALLER_TYPE.normalized,
      modelId: "m-1",
      methodName: "run",
      globalArgs: {},
      methodArgs: {},
      definitionMeta: { id: "m-1", name: "caller", version: 1, tags: {} },
    },
    bundleFingerprint: "caller",
    reportBundleFingerprints: [],
    extensionBundles: [],
    environmentSnapshot: {},
  };
  return createRemoteMethodContext({
    channel: worker,
    client: {} as DataPlaneClient,
    dispatch,
    scratchDir: repoDir,
    signal: new AbortController().signal,
    dataPlaneCapabilities: [],
  }).context.definitionRepository;
}

async function removeRepo(repoDir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(repoDir, { recursive: true });
  }
}

async function withFixture(
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-remote-defs-" });
  try {
    const primary = Definition.create({
      type: HELPER_TYPE.normalized,
      name: "helper",
      tags: { owner: "team-a" },
      globalArguments: { region: "eu", limits: { max: 3 } },
      methods: { run: { arguments: { dryRun: true } } },
    });
    const auto = Definition.create({
      type: HELPER_TYPE.normalized,
      name: "auto-helper",
      tags: { owner: "team-b" },
    });
    const grant = Definition.create({
      type: GRANT_TYPE.normalized,
      name: "admins",
    });
    const writer = new YamlDefinitionRepository(repoDir);
    await writer.save(HELPER_TYPE, primary);
    await writer.save(GRANT_TYPE, grant);
    await new YamlDefinitionRepository(
      repoDir,
      undefined,
      swampPath(repoDir, SWAMP_SUBDIRS.autoDefinitions),
      false,
    ).save(HELPER_TYPE, auto);
    // each side reads through its own repository, so neither warms the other
    await fn({
      local: new YamlDefinitionRepository(repoDir),
      remote: remoteRepository(repoDir, new YamlDefinitionRepository(repoDir)),
      primary,
      auto,
      grant,
    });
  } finally {
    await removeRepo(repoDir);
  }
}

const HELPER_SPELLINGS = [HELPER_TYPE, "@acme/helper", "@Acme::Helper"];

Deno.test("remote definitionRepository: finds a behavior that never ran, by name and by id, as the local one does", async () => {
  await withFixture(async ({ local, remote, primary, auto }) => {
    for (const expected of [primary, auto]) {
      for (const repo of [local, remote]) {
        for (const type of HELPER_SPELLINGS) {
          const byName = await repo.findByName(type, expected.name);
          const byId = await repo.findById(type, expected.id);
          for (const found of [byName, byId]) {
            assert(found);
            assertEquals(found.toData(), expected.toData());
            assertEquals(found.tags, expected.tags);
            assertEquals(found.globalArguments, expected.globalArguments);
            assertEquals(
              found.getMethodArguments("run"),
              expected.getMethodArguments("run"),
            );
          }
        }
        const global = await repo.findByNameGlobal(expected.name);
        assertEquals(global?.definition.toData(), expected.toData());
        assertEquals(global?.type.normalized, HELPER_TYPE.normalized);
      }
    }
  });
});

Deno.test("remote definitionRepository: an unknown name or id, and one given as the other, are not found on either side", async () => {
  await withFixture(async ({ local, remote, primary, auto }) => {
    for (const repo of [local, remote]) {
      for (const type of HELPER_SPELLINGS) {
        assertEquals(await repo.findByName(type, "missing"), null);
        assertEquals(
          await repo.findById(type, crypto.randomUUID() as DefinitionId),
          null,
        );
        for (const { id, name } of [primary, auto]) {
          assertEquals(await repo.findByName(type, id), null);
          assertEquals(await repo.findById(type, name as DefinitionId), null);
        }
      }
      assertEquals(await repo.findByNameGlobal("missing"), null);
      assertEquals(await repo.findByNameGlobal(primary.id), null);
      assertEquals(await repo.findByName(OTHER_TYPE, "helper"), null);
      assertEquals(await repo.findById("@acme/other", primary.id), null);
    }
  });
});

Deno.test("remote definitionRepository: a type string picks between two types holding one name", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-remote-defs-" });
  try {
    const helper = Definition.create({ name: "shared" });
    const other = Definition.create({ name: "shared" });
    const writer = new YamlDefinitionRepository(repoDir);
    await writer.save(HELPER_TYPE, helper);
    await writer.save(OTHER_TYPE, other);
    const local = new YamlDefinitionRepository(repoDir);
    const remote = remoteRepository(
      repoDir,
      new YamlDefinitionRepository(repoDir),
    );
    for (const repo of [local, remote]) {
      const inHelper = await repo.findByName("@acme/helper", "shared");
      const inOther = await repo.findByName("@acme/other", "shared");
      assertEquals(inHelper?.id, helper.id);
      assertEquals(inOther?.id, other.id);
    }
  } finally {
    await removeRepo(repoDir);
  }
});

Deno.test("remote definitionRepository: a control-plane definition is not found from a worker by name or id, under its own type or another", async () => {
  await withFixture(async ({ local, remote, grant }) => {
    assertEquals((await local.findById(GRANT_TYPE, grant.id))?.id, grant.id);
    for (
      const type of [GRANT_TYPE, "swamp/grant", "@swamp/grant", "Swamp::Grant"]
    ) {
      assertEquals(await remote.findByName(type, "admins"), null);
      assertEquals(await remote.findById(type, grant.id), null);
    }
    assertEquals(await remote.findById(HELPER_TYPE, grant.id), null);
    assertEquals(await remote.findByNameGlobal("admins"), null);
  });
});
