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
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { SERVE_SHARE_MODEL_TYPE } from "../src/domain/models/serve/serve_share_names.ts";
import { repoShareRecords } from "../src/serve/federation/share_record_store.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const VERSION = "20261218.120000.0";
const SHARE = "@swamp/instance-sbom/sbom";
const MEMBER_ID = "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11";
const INSTANCE_A = "11111111-2222-4333-8444-555555555555";
const INSTANCE_B = "22222222-2222-4333-8444-555555555555";

async function withRepo(fn: (repoDir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-share-store-" });
  try {
    const events = await collect(
      repoInit(createLibSwampContext(), createRepoInitDeps(VERSION), {
        path: dir,
        force: false,
        version: VERSION,
        tools: [],
      }),
    );
    assertEquals(events.some((event) => event.kind === "error"), false);
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function store(instanceId: string, digest: string, document: unknown) {
  return {
    method: "store" as const,
    inputs: {
      memberId: MEMBER_ID,
      instanceId,
      share: SHARE,
      digest,
      receivedAt: "2026-12-18T12:00:00.000Z",
      document,
    },
  };
}

Deno.test("repoShareRecords: stores, lists by tags, versions only on change, withdraws and deletes", async () => {
  await withRepo(async (repoDir) => {
    const repoContext = createRepositoryContext({ repoDir });
    const records = repoShareRecords({ repoDir, repoContext });
    assertEquals(await records.list(), []);
    assertEquals(await records.list("edge-1"), []);

    await records.run("edge-1", store(INSTANCE_A, "a".repeat(64), { n: 1 }));
    await records.run("edge-1", store(INSTANCE_A, "a".repeat(64), { n: 1 }));
    await records.run("edge-1", store(INSTANCE_B, "b".repeat(64), { n: 2 }));
    await records.run("edge-2", store(INSTANCE_A, "c".repeat(64), { n: 3 }));

    const mine = await records.list("edge-1");
    assertEquals(
      mine.map((s) => [s.instanceId, s.share, s.digest, s.withdrawn]).sort(),
      [
        [INSTANCE_A, SHARE, "a".repeat(64), false],
        [INSTANCE_B, SHARE, "b".repeat(64), false],
      ],
    );
    assertEquals((await records.list()).length, 3);
    const a = mine.find((s) => s.instanceId === INSTANCE_A)!;
    assertEquals(
      await repoContext.unifiedDataRepo.listVersions(
        SERVE_SHARE_MODEL_TYPE,
        a.modelId,
        a.dataName,
      ),
      [1],
    );
    const content = await repoContext.unifiedDataRepo.getContent(
      SERVE_SHARE_MODEL_TYPE,
      a.modelId,
      a.dataName,
    );
    const record = JSON.parse(new TextDecoder().decode(content!));
    assertEquals(record.memberName, "edge-1");
    assertEquals(record.document, { n: 1 });

    await records.run("edge-1", {
      method: "withdraw",
      inputs: { instanceId: INSTANCE_A, share: SHARE },
    });
    const withdrawn = (await records.list("edge-1")).find((s) =>
      s.instanceId === INSTANCE_A
    )!;
    assertEquals(withdrawn.withdrawn, true);
    assertEquals(withdrawn.digest, "a".repeat(64));

    await records.delete(mine);
    assertEquals(await records.list("edge-1"), []);
    assertEquals((await records.list()).length, 1);
    await records.run("edge-1", store(INSTANCE_A, "a".repeat(64), { n: 1 }));
    assertEquals((await records.list("edge-1")).length, 1);
  });
});

Deno.test("repoShareRecords: lists each share with its member and time, and reads a record by version", async () => {
  await withRepo(async (repoDir) => {
    const repoContext = createRepositoryContext({ repoDir });
    const records = repoShareRecords({ repoDir, repoContext });
    await records.run("edge-1", store(INSTANCE_A, "a".repeat(64), { n: 1 }));
    await records.run("edge-1", store(INSTANCE_A, "b".repeat(64), { n: 2 }));
    await records.run("edge-2", store(INSTANCE_B, "c".repeat(64), { n: 3 }));

    const all = await records.list();
    assertEquals(
      all.map((s) => [s.memberName, s.instanceId]).sort(),
      [["edge-1", INSTANCE_A], ["edge-2", INSTANCE_B]],
    );
    for (const stored of all) {
      assertEquals(Number.isNaN(Date.parse(stored.receivedAt)), false);
    }
    const [mine] = await records.list("edge-1");
    assertEquals(mine.memberName, "edge-1");

    const latest = await records.read("edge-1", mine.dataName);
    assertEquals(latest?.version, 2);
    assertEquals(latest?.versions, [1, 2]);
    assertEquals(latest?.record.document, { n: 2 });
    assertEquals(latest?.record.memberName, "edge-1");
    const first = await records.read("edge-1", mine.dataName, 1);
    assertEquals(first?.record.document, { n: 1 });
    assertEquals(first?.record.digest, "a".repeat(64));
    for (const read of [latest, first]) {
      assertEquals(Number.isNaN(Date.parse(read?.updatedAt ?? "")), false);
    }

    assertEquals(await records.read("edge-1", mine.dataName, 3), null);
    assertEquals(await records.read("edge-2", mine.dataName), null);
    assertEquals(await records.read("nobody", mine.dataName), null);
  });
});
