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
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { waitFor } from "@swamp-club/swamp-testing";
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { walk } from "@std/fs";
import { z } from "zod";
import type { ModelDefinition } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { SERVE_SHARE_MODEL_TYPE } from "../src/domain/models/serve/serve_share_names.ts";
import { ControlPlaneVaultProvider } from "../src/domain/vaults/control_plane_vault_provider.ts";
import { FederationHub } from "../src/serve/federation/federation_hub.ts";
import {
  repoMemberMethodRunner,
  repoMemberRecords,
} from "../src/serve/federation/member_record_store.ts";
import { repoShareRecords } from "../src/serve/federation/share_record_store.ts";
import {
  acceptedShareCaps,
  installedShareDeclarations,
} from "../src/serve/federation/declared_shares.ts";
import {
  FEDERATION_SHARES_PATH_PREFIX,
  handleFederationRequest,
} from "../src/serve/federation/hub_routes.ts";
import { HubClient } from "../src/serve/federation/hub_client.ts";
import { HubLinkStore } from "../src/serve/federation/hub_link_store.ts";
import { MemberCheckInService } from "../src/serve/federation/member_check_in_service.ts";
import { MemberCredentialVault } from "../src/serve/federation/member_credential_vault.ts";
import {
  collectOnThisNode,
  NodeLocalShares,
} from "../src/serve/federation/member_shares.ts";
import {
  AtomicMemoryStore,
  TEST_FINGERPRINT,
} from "../src/serve/federation/member_check_in_test_helpers.ts";
import { resetRateLimitState } from "../src/serve/rate_limiter.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const VERSION = "20261218.120000.0";
const EXTENSION = "@test/instance-sbom";
const SHARE = `${EXTENSION}/sbom`;
const MODEL_TYPE = ModelType.create(EXTENSION);
const FAST = 0.02;

// stands in for the pulled extension's bundle, which serve loads through its model registry
function sbomModel(components: () => string[]): ModelDefinition {
  return {
    type: MODEL_TYPE,
    version: "2026.12.18.1",
    globalArguments: z.object({}),
    resources: {
      sbom: {
        schema: z.object({}).passthrough(),
        lifetime: "infinite",
        garbageCollection: 1,
      },
    },
    methods: {
      collect: {
        description: "this instance's components",
        arguments: z.object({}),
        execute: async (_args, context) => {
          await context.writeResource!("sbom", "sbom", {
            instanceId: context.serve?.instanceId,
            components: components(),
          });
          return {};
        },
      },
    },
  };
}

function nodeLocalShares(
  repo: Repo,
  instanceId: string,
  names: string[],
  components: () => string[],
): NodeLocalShares {
  const model = sbomModel(components);
  return new NodeLocalShares({
    names,
    declared: installedShareDeclarations({
      repoDir: repo.dir,
      lockfilePath: repo.lockfilePath,
      localDirs: [],
      ttlMs: 0,
    }),
    collector: collectOnThisNode({
      repoDir: repo.dir,
      instanceId,
      lookupModel: (type) =>
        Promise.resolve(
          type.normalized === MODEL_TYPE.normalized ? model : undefined,
        ),
    }),
    intervalMs: 10,
  });
}

async function removeDir(dir: string): Promise<void> {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}

interface Repo extends AsyncDisposable {
  readonly dir: string;
  readonly lockfilePath: string;
  readonly context: RepositoryContext;
}

async function repoWithExtension(prefix: string): Promise<Repo> {
  const dir = await Deno.makeTempDir({ prefix });
  const events = await collect(
    repoInit(createLibSwampContext(), createRepoInitDeps(VERSION), {
      path: dir,
      force: false,
      version: VERSION,
      tools: [],
    }),
  );
  assertEquals(events.some((event) => event.kind === "error"), false);
  const lockfilePath = join(dir, "share_test_lock.json");
  await Deno.writeTextFile(
    lockfilePath,
    JSON.stringify({
      [EXTENSION]: {
        version: "2026.12.18.1",
        pulledAt: "2026-12-18T00:00:00Z",
      },
    }),
  );
  const extensionDir = swampPath(
    dir,
    "pulled-extensions",
    "@test",
    "instance-sbom",
  );
  await Deno.mkdir(extensionDir, { recursive: true });
  await Deno.writeTextFile(
    join(extensionDir, "manifest.yaml"),
    stringifyYaml({
      manifestVersion: 1,
      name: EXTENSION,
      version: "2026.12.18.1",
      models: ["sbom.ts"],
      shares: [{
        name: "sbom",
        collect: { type: EXTENSION, method: "collect", resource: "sbom" },
      }],
    }),
  );
  const context = createRepositoryContext({ repoDir: dir });
  return {
    dir,
    lockfilePath,
    context,
    async [Symbol.asyncDispose]() {
      context.catalogStore.close();
      await removeDir(dir);
    },
  };
}

Deno.test("federation share: a collected share goes up once, again when it changes, is withdrawn when dropped, and is deleted with its member", async () => {
  resetRateLimitState();
  await using hubRepo = await repoWithExtension("swamp-share-hub-");
  await using memberRepo = await repoWithExtension("swamp-share-member-");

  const runner = { repoDir: hubRepo.dir, repoContext: hubRepo.context };
  const shares = repoShareRecords(runner);
  const hub = new FederationHub({
    store: new FileSystemControlPlaneStore(swampPath(hubRepo.dir)),
    hubName: "central",
    members: repoMemberRecords(hubRepo.context),
    runMemberMethod: repoMemberMethodRunner(runner),
    shares: {
      records: shares,
      accepted: acceptedShareCaps(installedShareDeclarations({
        repoDir: hubRepo.dir,
        lockfilePath: hubRepo.lockfilePath,
        localDirs: [],
        ttlMs: 0,
      })),
    },
  });
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (req, info) =>
      await handleFederationRequest(req, {
        hub,
        clientAddress: info.remoteAddr.hostname,
      }) ?? new Response("Not found", { status: 404 }),
  );
  const url = `http://127.0.0.1:${server.addr.port}`;

  const instanceId = crypto.randomUUID();
  let components = ["zod@4.1.0"];
  const store = new AtomicMemoryStore();
  const provider = new ControlPlaneVaultProvider(store, { migrate: false });
  await provider.initialize();
  const links = new HubLinkStore(store);
  const credentials = new MemberCredentialVault(provider);
  const { plaintext } = await hub.createToken("edge-1");
  const requests: string[] = [];
  const recording: typeof fetch = (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    requests.push(new URL(target).pathname);
    return fetch(input, init);
  };
  let checkIns = 0;
  const member = (names: string[]) => {
    const client = new HubClient({ hubUrl: url, fetch: recording });
    return new MemberCheckInService({
      hubUrl: url,
      joinTokenFile: "join-token.txt",
      instanceId,
      links,
      credentials,
      client: {
        join: (...args) => client.join(...args),
        checkIn: async (...args) => {
          const outcome = await client.checkIn(...args);
          if (outcome.kind === "ok") checkIns++;
          return outcome;
        },
        uploadShare: (...args) => client.uploadShare(...args),
        dispose: () => client.dispose(),
      },
      fingerprint: () => Promise.resolve(TEST_FINGERPRINT),
      readJoinToken: () => Promise.resolve(plaintext),
      shares: nodeLocalShares(memberRepo, instanceId, names, () => components),
      schedule: {
        intervalBounds: { minSeconds: 0.005, maxSeconds: FAST },
        maxBackoffMs: 100,
        livenessMs: 50,
        joinWaitMs: 50,
        random: () => 0.5,
      },
    });
  };
  const uploads = () =>
    requests.filter((p) => p.startsWith(FEDERATION_SHARES_PATH_PREFIX)).length;

  try {
    const sharing = member([SHARE]);
    sharing.start();
    try {
      await waitFor(
        async () => (await shares.list("edge-1")).length === 1,
        "a stored share",
      );
      const stored = (await shares.list("edge-1"))[0];
      assertEquals(stored.share, SHARE);
      assertEquals(stored.instanceId, instanceId);
      assertEquals(stored.withdrawn, false);
      const latestRecord = async () => {
        const content = await hubRepo.context.unifiedDataRepo.getContent(
          SERVE_SHARE_MODEL_TYPE,
          stored.modelId,
          stored.dataName,
        );
        return content === null
          ? null
          : JSON.parse(new TextDecoder().decode(content));
      };
      // a version's metadata, which lists it, is written before its content
      await waitFor(
        async () => (await latestRecord()) !== null,
        "the stored share's content",
      );
      const record = await latestRecord();
      assertEquals(record.document, {
        instanceId,
        components: ["zod@4.1.0"],
      });
      assertEquals(record.memberName, "edge-1");

      const after = checkIns;
      await waitFor(() => checkIns >= after + 3, "three more check-ins");
      assertEquals(uploads(), 1);
      assertEquals(
        await hubRepo.context.unifiedDataRepo.listVersions(
          SERVE_SHARE_MODEL_TYPE,
          stored.modelId,
          stored.dataName,
        ),
        [1],
      );

      components = ["zod@4.1.0", "yaml@2.6.0"];
      // the version list and the latest content are separate reads, so wait for the content itself
      const latestComponents = async () =>
        (await latestRecord())?.document.components;
      await waitFor(
        async () => (await latestComponents())?.length === 2,
        "the changed document stored",
      );
      assertEquals(await latestComponents(), ["zod@4.1.0", "yaml@2.6.0"]);
      assertEquals(
        await hubRepo.context.unifiedDataRepo.listVersions(
          SERVE_SHARE_MODEL_TYPE,
          stored.modelId,
          stored.dataName,
        ),
        [1, 2],
      );
      assertEquals(uploads(), 2);
    } finally {
      await sharing.stop();
    }

    const dropped = member([]);
    dropped.start();
    try {
      await waitFor(
        async () => (await shares.list("edge-1"))[0]?.withdrawn === true,
        "the share withdrawn",
      );
    } finally {
      await dropped.stop();
    }
    assertEquals(uploads(), 2);

    await hub.removeMember("edge-1");
    assertEquals(await shares.list("edge-1"), []);
  } finally {
    await server.shutdown();
    await hub.settled();
  }
});

async function treeOf(dir: string): Promise<string[]> {
  const entries: string[] = [];
  for await (const entry of walk(dir)) {
    const info = await Deno.lstat(entry.path);
    entries.push(
      `${entry.path} ${info.size} ${info.mtime?.getTime() ?? "-"}`,
    );
  }
  return entries.sort();
}

Deno.test("federation share: collecting on a member commits nothing to its repository", async () => {
  await using memberRepo = await repoWithExtension("swamp-share-local-");
  const instanceId = crypto.randomUUID();
  const before = await treeOf(memberRepo.dir);
  const catalogBefore = await memberRepo.context.unifiedDataRepo
    .findAllGlobal();

  const shares = nodeLocalShares(
    memberRepo,
    instanceId,
    [SHARE],
    () => ["zod@4.1.0"],
  );
  for (let i = 0; i < 3; i++) await shares.collectNow();
  const document = (await shares.collect())?.get(SHARE);
  assertEquals(
    JSON.parse(new TextDecoder().decode(document!.bytes)),
    { instanceId, components: ["zod@4.1.0"] },
  );

  assertEquals(
    await memberRepo.context.unifiedDataRepo.findAllGlobal(),
    catalogBefore,
  );
  assertEquals(await treeOf(memberRepo.dir), before);
});
