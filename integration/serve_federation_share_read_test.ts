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
import type { AuditEvent } from "../src/domain/serve_audit/audit_event.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { FederationHub } from "../src/serve/federation/federation_hub.ts";
import {
  repoMemberMethodRunner,
  repoMemberRecords,
} from "../src/serve/federation/member_record_store.ts";
import { repoShareRecords } from "../src/serve/federation/share_record_store.ts";
import { CONTENT_PART_CHARS } from "../src/serve/data_get_parts.ts";
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { shareList } from "../src/libswamp/serve/share_list.ts";
import {
  shareGet,
  type ShareGetInput,
} from "../src/libswamp/serve/share_get.ts";
import { assembleShareReply } from "../src/cli/commands/serve_member_share_get.ts";
import type { FederationShareGetResponse } from "../src/serve/protocol.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const SBOM = "@swamp/instance-sbom/sbom";
const PACKAGES = "@swamp/instance-sbom/packages";
const MEMBER_ID = "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11";
const A = "aaaa1111-2222-4333-8444-555555555555";
const B = "aaaa2222-2222-4333-8444-555555555555";
const BIG = { blob: "x".repeat(CONTENT_PART_CHARS + 1024) };

const FEDERATION_READ = grant({
  actions: ["read"],
  resource: { kind: "access", pattern: "swamp/federation" },
});
const DATA_READ = grant({
  actions: ["read"],
  resource: { kind: "data", pattern: "edge-1" },
});

async function storedHub(repo: ServeRepo): Promise<FederationHub> {
  const records = repoShareRecords({
    repoDir: repo.repoDir,
    repoContext: repo.repoContext,
  });
  const store = (
    instanceId: string,
    share: string,
    digest: string,
    document: unknown,
  ) =>
    records.run("edge-1", {
      method: "store",
      inputs: {
        memberId: MEMBER_ID,
        instanceId,
        share,
        digest,
        receivedAt: "2026-12-18T12:00:00.000Z",
        document,
      },
    });
  await store(A, SBOM, "a".repeat(64), { n: 1 });
  await store(A, SBOM, "b".repeat(64), { n: 2 });
  await store(B, SBOM, "c".repeat(64), BIG);
  await store(B, PACKAGES, "d".repeat(64), { n: 4 });
  await records.run("edge-1", {
    method: "withdraw",
    inputs: { instanceId: B, share: PACKAGES },
  });
  return new FederationHub({
    store: new FileSystemControlPlaneStore(swampPath(repo.repoDir)),
    hubName: "central",
    members: repoMemberRecords(repo.repoContext),
    runMemberMethod: repoMemberMethodRunner({
      repoDir: repo.repoDir,
      repoContext: repo.repoContext,
    }),
    shares: { records, accepted: () => Promise.resolve(new Map()) },
  });
}

function reply(frames: Frame[], type: string): Record<string, unknown> {
  const frame = frames.find((f) => f.type === type);
  assert(frame, `no ${type} reply in ${JSON.stringify(frames).slice(0, 500)}`);
  return frame.payload as Record<string, unknown>;
}

async function localGet(hub: FederationHub, input: ShareGetInput) {
  const events = await collect(
    shareGet(createLibSwampContext(), { shares: hub }, input),
  );
  return events.at(-1)!;
}

Deno.test({
  name:
    "share read: locally, list and get resolve an instance by id or prefix, a share by name, and a version",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const hub = await storedHub(repo);
      const listed = (await collect(
        shareList(createLibSwampContext(), { shares: hub }),
      )).at(-1)!;
      assert(listed.kind === "completed");
      assertEquals(
        listed.data.shares.map((s) => [s.instanceId, s.share, s.withdrawn]),
        [[A, SBOM, false], [B, PACKAGES, true], [B, SBOM, false]],
      );

      for (const instance of [A, "aaaa1"]) {
        const got = await localGet(hub, { member: "edge-1", instance });
        assert(got.kind === "completed", instance);
        assertEquals(got.data.record.document, { n: 2 });
        assertEquals([got.data.version, got.data.versions], [2, [1, 2]]);
      }
      const first = await localGet(hub, {
        member: "edge-1",
        instance: "aaaa1",
        version: 1,
      });
      assert(first.kind === "completed");
      assertEquals(first.data.record.document, { n: 1 });
      assertEquals(first.data.record.digest, "a".repeat(64));

      const ambiguous = await localGet(hub, {
        member: "edge-1",
        instance: "aaaa",
      });
      assert(ambiguous.kind === "error");
      assertEquals(ambiguous.error.code, "ambiguous_instance");
      const several = await localGet(hub, { member: "edge-1", instance: B });
      assert(several.kind === "error");
      assertEquals(several.error.code, "ambiguous_share");
      const withdrawn = await localGet(hub, {
        member: "edge-1",
        instance: B,
        share: PACKAGES,
      });
      assert(withdrawn.kind === "completed");
      assertEquals(withdrawn.data.record.withdrawn, true);
      assertEquals(withdrawn.data.record.document, { n: 4 });
    });
  },
});

Deno.test({
  name:
    "share read: through serve, share.get needs data read on the member's share definition, is audited as a data read, and answers in parts",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withServeRepo(async (repo) => {
      const hub = await storedHub(repo);
      const audit: AuditEvent[] = [];
      const ctxFor = (grants: ReturnType<typeof grant>[]) =>
        ({
          ...createServeCtx(repo, grants, { federationHub: hub }),
          auditEmitter: { emit: (event: AuditEvent) => audit.push(event) },
        }) as unknown as ConnectionContext;
      const reader = ctxFor([FEDERATION_READ]);
      const both = ctxFor([FEDERATION_READ, DATA_READ]);
      const send = (
        ctx: ConnectionContext,
        type: string,
        payload: Record<string, unknown>,
      ) => sendRequest(ctx, { type, id: crypto.randomUUID(), payload });

      const listed = reply(
        await send(reader, "federation.share.list", { member: "edge-1" }),
        "federation.share.list",
      ).shares as Array<Record<string, unknown>>;
      assertEquals(listed.length, 3);

      const refused = errorFrame(
        await send(reader, "federation.share.get", {
          member: "edge-1",
          instance: "aaaa1",
        }),
      );
      assertEquals(refused?.error?.code, "unauthorized");
      const noFederation = errorFrame(
        await send(ctxFor([DATA_READ]), "federation.share.get", {
          member: "edge-1",
          instance: "aaaa1",
        }),
      );
      assertEquals(noFederation?.error?.code, "unauthorized");

      const got = reply(
        await send(both, "federation.share.get", {
          member: "edge-1",
          instance: "aaaa1",
          version: 1,
        }),
        "federation.share.get",
      ) as unknown as FederationShareGetResponse;
      assertEquals(got.record.document, { n: 1 });
      assertEquals(got.versions, [1, 2]);

      const codeOf = async (payload: Record<string, unknown>) =>
        errorFrame(await send(both, "federation.share.get", payload))?.error
          ?.code;
      assertEquals(
        await codeOf({ member: "edge-1", instance: "aaaa" }),
        "ambiguous_instance",
      );
      assertEquals(
        await codeOf({ member: "edge-1", instance: B }),
        "ambiguous_share",
      );
      assertEquals(
        await codeOf({ member: "edge-1", instance: A, version: 9 }),
        "not_found",
      );

      const withdrawn = reply(
        await send(both, "federation.share.get", {
          member: "edge-1",
          instance: B,
          share: PACKAGES,
        }),
        "federation.share.get",
      ) as unknown as FederationShareGetResponse;
      assertEquals(withdrawn.record.withdrawn, true);

      const frames = await send(both, "federation.share.get", {
        member: "edge-1",
        instance: "aaaa2",
        share: SBOM,
        inParts: true,
      });
      const parts = frames.filter((f) => f.type === "federation.share.get.part")
        .map((f) => f.payload);
      assertEquals(parts.length, 2);
      const summary = reply(
        frames,
        "federation.share.get",
      ) as unknown as FederationShareGetResponse;
      assertEquals(summary.record.document, null);
      assertEquals(
        assembleShareReply(summary, parts).record.document,
        BIG,
      );

      const shareGets = audit.filter((e) =>
        e.action === "federation.share.get"
      );
      assert(shareGets.length > 0);
      for (const event of shareGets) {
        assertEquals(event.category, "data");
        assertEquals(event.resourceKind, "data");
      }
      assertEquals(
        shareGets.some((e) => e.resourceName === `edge-1 ${PACKAGES}`),
        true,
      );
      const shareLists = audit.filter((e) =>
        e.action === "federation.share.list"
      );
      assertEquals(shareLists.map((e) => [e.category, e.resourceName]), [[
        "admin",
        "edge-1",
      ]]);
      await hub.settled();
    });
  },
});
