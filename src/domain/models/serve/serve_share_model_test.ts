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

import { assertEquals, assertRejects } from "@std/assert";
import { getLogger } from "@logtape/logtape";
import { generateDataId } from "../../data/data_id.ts";
import type {
  DataHandle,
  MethodContext,
  ResourceWriteOverrides,
} from "../model.ts";
import { InstanceId } from "../../serve/instance_id.ts";
import { ShareName } from "../../serve/share_name.ts";
import {
  SERVE_SHARE_MODEL_TYPE,
  serveShareModel,
} from "./serve_share_model.ts";
import { shareDataName } from "./serve_share_names.ts";

const SHARE = "@swamp/instance-sbom/sbom";
const RECEIVED_AT = "2026-12-18T12:00:00.000Z";

interface Written {
  readonly data: Record<string, unknown>;
  readonly tags: Record<string, string>;
}

function harness(name = "edge-1") {
  const versions = new Map<string, Written[]>();
  const context = {
    signal: new AbortController().signal,
    repoDir: "/tmp",
    modelType: SERVE_SHARE_MODEL_TYPE,
    modelId: crypto.randomUUID(),
    globalArgs: {},
    definition: { id: "test-id", name, version: 1, tags: {} },
    methodName: "test",
    logger: getLogger(["test"]),
    writeResource: (
      specName: string,
      dataName: string,
      data: Record<string, unknown>,
      overrides?: ResourceWriteOverrides,
    ): Promise<DataHandle> => {
      const list = versions.get(dataName) ?? [];
      list.push({ data: structuredClone(data), tags: overrides?.tags ?? {} });
      versions.set(dataName, list);
      return Promise.resolve({
        name: dataName,
        specName,
        kind: "resource",
        dataId: generateDataId(),
        version: list.length,
        size: 1,
        tags: overrides?.tags ?? {},
        metadata: {} as DataHandle["metadata"],
      });
    },
    readResource: (dataName: string) => {
      const list = versions.get(dataName);
      return Promise.resolve(
        list === undefined ? null : structuredClone(list.at(-1)!.data),
      );
    },
  } as unknown as MethodContext;
  return { context, versions };
}

function storeArgs(overrides: Record<string, unknown> = {}) {
  return {
    memberId: "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11",
    instanceId: "11111111-2222-4333-8444-555555555555",
    share: SHARE,
    digest: "a".repeat(64),
    receivedAt: RECEIVED_AT,
    document: { components: [{ name: "zod" }] },
    ...overrides,
  };
}

async function dataNameOf(instanceId = storeArgs().instanceId) {
  return await shareDataName(
    ShareName.parse(SHARE),
    InstanceId.create(instanceId),
  );
}

Deno.test("serveShareModel.store: writes the record and tags under a data name safe for any share", async () => {
  const { context, versions } = harness();
  await serveShareModel.methods.store.execute(storeArgs(), context);
  const dataName = await dataNameOf();
  assertEquals(/^share-[0-9a-f]{32}-[0-9a-f-]{36}$/.test(dataName), true);
  const written = versions.get(dataName)!;
  assertEquals(written.length, 1);
  assertEquals(written[0].data, {
    memberName: "edge-1",
    memberId: storeArgs().memberId,
    instanceId: storeArgs().instanceId,
    share: SHARE,
    digest: "a".repeat(64),
    receivedAt: RECEIVED_AT,
    withdrawn: false,
    document: { components: [{ name: "zod" }] },
  });
  assertEquals(written[0].tags, {
    share: SHARE,
    instanceId: storeArgs().instanceId,
    memberId: storeArgs().memberId,
    digest: "a".repeat(64),
    withdrawn: "false",
  });
});

Deno.test("serveShareModel.store: an unchanged digest writes no version; a new digest does", async () => {
  const { context, versions } = harness();
  await serveShareModel.methods.store.execute(storeArgs(), context);
  const again = await serveShareModel.methods.store.execute(
    storeArgs({ receivedAt: "2026-12-18T13:00:00.000Z" }),
    context,
  );
  assertEquals(again.dataHandles, []);
  await serveShareModel.methods.store.execute(
    storeArgs({ digest: "b".repeat(64), document: { components: [] } }),
    context,
  );
  const written = versions.get(await dataNameOf())!;
  assertEquals(written.length, 2);
  assertEquals(written[1].data.digest, "b".repeat(64));
});

Deno.test("serveShareModel.withdraw: keeps the last document flagged withdrawn, once", async () => {
  const { context, versions } = harness();
  await serveShareModel.methods.store.execute(storeArgs(), context);
  const args = { instanceId: storeArgs().instanceId, share: SHARE };
  await serveShareModel.methods.withdraw.execute(args, context);
  const repeat = await serveShareModel.methods.withdraw.execute(args, context);
  assertEquals(repeat.dataHandles, []);
  const written = versions.get(await dataNameOf())!;
  assertEquals(written.length, 2);
  assertEquals(written[1].data.withdrawn, true);
  assertEquals(written[1].data.document, { components: [{ name: "zod" }] });
  assertEquals(written[1].tags.withdrawn, "true");
});

Deno.test("serveShareModel.store: a withdrawn share sent again with the same digest is current again", async () => {
  const { context, versions } = harness();
  await serveShareModel.methods.store.execute(storeArgs(), context);
  await serveShareModel.methods.withdraw.execute({
    instanceId: storeArgs().instanceId,
    share: SHARE,
  }, context);
  await serveShareModel.methods.store.execute(storeArgs(), context);
  const written = versions.get(await dataNameOf())!;
  assertEquals(written.length, 3);
  assertEquals(written[2].data.withdrawn, false);
});

Deno.test("serveShareModel.withdraw: a share never stored writes nothing", async () => {
  const { context, versions } = harness();
  const result = await serveShareModel.methods.withdraw.execute({
    instanceId: storeArgs().instanceId,
    share: SHARE,
  }, context);
  assertEquals(result.dataHandles, []);
  assertEquals(versions.size, 0);
});

Deno.test("serveShareModel: instances and shares each get their own data name", async () => {
  const other = await dataNameOf("99999999-2222-4333-8444-555555555555");
  const otherShare = await shareDataName(
    ShareName.parse("@swamp/instance-sbom/lite"),
    InstanceId.create(storeArgs().instanceId),
  );
  const names = new Set([await dataNameOf(), other, otherShare]);
  assertEquals(names.size, 3);
});

Deno.test("serveShareModel: arguments are validated", async () => {
  const { context } = harness();
  for (
    const bad of [
      { share: "sbom" },
      { digest: "A".repeat(64) },
      { instanceId: "nope" },
      { memberId: "nope" },
    ]
  ) {
    await assertRejects(async () => {
      const parsed = serveShareModel.methods.store.arguments.parse(
        storeArgs(bad),
      );
      await serveShareModel.methods.store.execute(parsed, context);
    });
  }
});
