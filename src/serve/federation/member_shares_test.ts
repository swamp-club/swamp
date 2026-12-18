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
import { Data } from "../../domain/data/data.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { InstanceId } from "../../domain/serve/instance_id.ts";
import {
  type ShareDeclaration,
  ShareDigest,
  ShareName,
} from "../../domain/serve/share_name.ts";
import { RepoMemberShares } from "./member_shares.ts";

const TYPE = "@swamp/instance-sbom";
const SHARE = "@swamp/instance-sbom/sbom";
const INSTANCE = InstanceId.create("6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11");
const encoder = new TextEncoder();

function declaration(
  overrides: Partial<ShareDeclaration> = {},
): ShareDeclaration {
  return {
    name: ShareName.parse(SHARE),
    dataType: TYPE,
    dataName: "sbom-{instanceId}",
    maxBytes: 1024,
    ...overrides,
  };
}

interface Item {
  modelId: string;
  name: string;
  version: number;
  createdAt: number;
  content: string;
  deleted?: boolean;
}

function repo(items: Item[]) {
  const reads: string[] = [];
  const dataRepo = {
    findAllForType: (type: unknown) => {
      assertEquals(String(type), TYPE);
      return Promise.resolve(items.map((item) => {
        const data = Data.create({
          name: item.name,
          version: item.version,
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
          createdAt: new Date(item.createdAt),
        });
        return {
          data: item.deleted
            ? data.withDeletionMarker({ version: item.version + 1 })
            : data,
          modelId: item.modelId,
          modelType: ModelType.create(TYPE),
        };
      }));
    },
    getContent: (
      _type: unknown,
      modelId: string,
      name: string,
      version?: number,
    ) => {
      reads.push(`${modelId}/${name}@${version}`);
      const item = items.find((i) =>
        i.modelId === modelId && i.name === name && i.version === version
      );
      return Promise.resolve(
        item === undefined ? null : encoder.encode(item.content),
      );
    },
  } as unknown as Pick<UnifiedDataRepository, "findAllForType" | "getContent">;
  return { dataRepo, reads };
}

function shares(
  items: Item[],
  declared: Map<string, ShareDeclaration> = new Map([[SHARE, declaration()]]),
  names: string[] = [SHARE],
) {
  const { dataRepo, reads } = repo(items);
  return {
    source: new RepoMemberShares({
      names,
      declared: () => Promise.resolve(declared),
      dataRepo,
      instanceId: INSTANCE,
    }),
    reads,
  };
}

const OWN = `sbom-${INSTANCE.value}`;

Deno.test("RepoMemberShares: reads this instance's data item, newest definition first, with the exact bytes' digest", async () => {
  const { source } = shares([
    { modelId: "old", name: OWN, version: 3, createdAt: 1, content: '{"v":1}' },
    {
      modelId: "new",
      name: OWN,
      version: 1,
      createdAt: 2,
      content: '{"v": 2}',
    },
    {
      modelId: "other",
      name: "sbom-11111111-2222-4333-8444-555555555555",
      version: 1,
      createdAt: 3,
      content: '{"v":3}',
    },
  ]);
  const collected = await source.collect();
  const doc = collected?.get(SHARE);
  assertEquals(new TextDecoder().decode(doc?.bytes), '{"v": 2}');
  assertEquals(
    doc?.digest.value,
    (await ShareDigest.of(encoder.encode('{"v": 2}'))).value,
  );
});

Deno.test("RepoMemberShares: an undeclared name, missing or deleted data, data over the cap or not JSON is not sent", async () => {
  const cases: Array<[Item[], Map<string, ShareDeclaration>]> = [
    [
      [{ modelId: "m", name: OWN, version: 1, createdAt: 1, content: "{}" }],
      new Map(),
    ],
    [[], new Map([[SHARE, declaration()]])],
    [
      [{
        modelId: "m",
        name: OWN,
        version: 1,
        createdAt: 1,
        content: "{}",
        deleted: true,
      }],
      new Map([[SHARE, declaration()]]),
    ],
    [
      [{ modelId: "m", name: OWN, version: 1, createdAt: 1, content: "{}" }],
      new Map([[SHARE, declaration({ maxBytes: 1 })]]),
    ],
    [
      [{ modelId: "m", name: OWN, version: 1, createdAt: 1, content: "{nope" }],
      new Map([[SHARE, declaration()]]),
    ],
  ];
  for (const [items, declared] of cases) {
    const { source } = shares(items, declared);
    assertEquals((await source.collect())?.size, 0);
  }
});

Deno.test("RepoMemberShares: an unchanged version is not read again", async () => {
  const items: Item[] = [
    { modelId: "m", name: OWN, version: 1, createdAt: 1, content: "{}" },
  ];
  const { source, reads } = shares(items);
  await source.collect();
  await source.collect();
  assertEquals(reads.length, 1);
  items[0] = { ...items[0], version: 2, content: '{"a":1}' };
  const collected = await source.collect();
  assertEquals(reads.length, 2);
  assertEquals(
    new TextDecoder().decode(collected?.get(SHARE)?.bytes),
    '{"a":1}',
  );
});

Deno.test("RepoMemberShares: a read that fails sends no list, so nothing is withdrawn", async () => {
  const source = new RepoMemberShares({
    names: [SHARE],
    declared: () => Promise.reject(new Error("disk gone")),
    dataRepo: repo([]).dataRepo,
    instanceId: INSTANCE,
  });
  assertEquals(await source.collect(), undefined);
});
