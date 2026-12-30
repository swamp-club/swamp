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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../../libswamp/repo/init.ts";
import { collect } from "../../libswamp/testing.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { serveMemberCommand } from "./serve_member.ts";
import { withLocalHubForMember } from "./serve_member_local.ts";
import { sampleFingerprint } from "../../domain/serve/federation_test_helpers.ts";
import { InstanceId } from "../../domain/serve/instance_id.ts";
import { MemberCredential } from "../../domain/serve/member_credential.ts";
import { createRepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { repoShareRecords } from "../../serve/federation/share_record_store.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

const VERSION = "20261126.120000.0";
const HUB_YAML = "version: 2\nfederation:\n  role: hub\n  name: central\n";

async function withRepo(
  serveYaml: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-member-" });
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
    await Deno.writeTextFile(join(dir, ".swamp", "serve.yaml"), serveYaml);
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function runJson(args: string[]): Promise<unknown> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await new Command()
      .throwErrors()
      .globalOption("--json", "JSON output")
      .command("member", serveMemberCommand)
      .parse(["member", ...args, "--json"]);
  } finally {
    console.log = originalLog;
  }
  return JSON.parse(logs[logs.length - 1]);
}

Deno.test("serveMemberCommand: lists, gets and removes members, and manages join tokens", () => {
  assertEquals(
    serveMemberCommand.getCommands().map((c) => c.getName()),
    ["list", "get", "remove", "token", "share"],
  );
  const token = serveMemberCommand.getCommand("token")!;
  assertEquals(
    token.getCommands().map((c) => c.getName()),
    ["create", "list", "revoke"],
  );
  const share = serveMemberCommand.getCommand("share")!;
  assertEquals(share.getCommands().map((c) => c.getName()), ["list", "get"]);
  for (const command of [...serveMemberCommand.getCommands(), token, share]) {
    for (const sub of [command, ...command.getCommands()]) {
      if (sub.getName() === "token" || sub.getName() === "share") continue;
      assert(sub.getOption("server"), `${sub.getName()} takes --server`);
    }
  }
});

Deno.test("serve member: local mode refuses unless serve.yaml is a version 2 hub", async () => {
  await withRepo(HUB_YAML.replace("version: 2\n", ""), async (dir) => {
    await assertRejects(
      () => runJson(["token", "list", "--repo-dir", dir]),
      UserError,
      "not a federation hub",
    );
  });
  await withRepo("port: 9090\n", async (dir) => {
    await assertRejects(
      () => runJson(["list", "--repo-dir", dir]),
      UserError,
      "not a federation hub",
    );
  });
});

Deno.test("serve member: local mode refuses a v2 custom datastore, whose control plane serve keeps remotely", async () => {
  const type = `test-member-store-${crypto.randomUUID()}`;
  datastoreTypeRegistry.register({
    type,
    name: "Test member store",
    description: "A custom datastore for the local member refusal",
    isBuiltIn: false,
    createProvider: () => ({
      createLock: () => ({}),
      createVerifier: () => ({}),
      resolveDatastorePath: (repoDir: string) => repoDir,
      resolveCachePath: (repoDir: string) => join(repoDir, ".cache"),
    }),
  } as never);
  try {
    await withRepo(HUB_YAML, async (dir) => {
      const path = join(dir, ".swamp.yaml");
      const existing = await Deno.readTextFile(path);
      await Deno.writeTextFile(
        path,
        `${existing.trimEnd()}\ndatastore:\n  type: '${type}'\n  config:\n    bucket: b\n`,
      );
      for (
        const args of [
          ["token", "create", "edge-1"],
          ["token", "list"],
          ["token", "revoke", "edge-1"],
          ["list"],
          ["get", "edge-1"],
          ["remove", "edge-1"],
        ]
      ) {
        await assertRejects(
          () => runJson([...args, "--repo-dir", dir]),
          UserError,
          "shared control-plane store. Pass --server",
          args.join(" "),
        );
      }
    });
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test({
  name:
    "serve member token: on a hub, local create prints the token once, list shows it unused, revoke ends it",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withRepo(HUB_YAML, async (dir) => {
      const created = await runJson([
        "token",
        "create",
        "edge-1",
        "--duration",
        "2h",
        "--repo-dir",
        dir,
      ]) as { token: Record<string, unknown>; joinToken: string };
      assert(created.joinToken.startsWith("edge-1."));
      assertEquals(
        Date.parse(created.token.expiresAt as string) -
          Date.parse(created.token.createdAt as string),
        2 * 60 * 60 * 1000,
      );

      const listed = await runJson([
        "token",
        "list",
        "--repo-dir",
        dir,
      ]) as { tokens: Array<Record<string, unknown>> };
      assertEquals(listed.tokens.map((t) => [t.memberName, t.state]), [
        ["edge-1", "unused"],
      ]);
      assertEquals(JSON.stringify(listed).includes(created.joinToken), false);

      const revoked = await runJson([
        "token",
        "revoke",
        "edge-1",
        "--repo-dir",
        dir,
      ]) as { token: Record<string, unknown> };
      assertEquals(revoked.token.state, "revoked");

      await assertRejects(
        () =>
          runJson([
            "token",
            "create",
            "central",
            "--repo-dir",
            dir,
          ]),
        UserError,
        "this hub's own name",
      );
      await assertRejects(
        () =>
          runJson([
            "token",
            "create",
            "edge-2",
            "--duration",
            "31d",
            "--repo-dir",
            dir,
          ]),
        UserError,
        "at most 30d",
      );
      const members = await runJson(["list", "--repo-dir", dir]) as {
        members: unknown[];
        now: string;
      };
      assertEquals(members.members, []);
      assertEquals(Number.isNaN(Date.parse(members.now)), false);
    });
  },
});

Deno.test({
  name:
    "serve member list/get: local mode shows each member's live view from the hub's seen records",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withRepo(HUB_YAML, async (dir) => {
      const instance = InstanceId.create(crypto.randomUUID());
      const runtime = {
        team: { role: "single" as const, nodes: 1 },
        startedAt: "2026-11-26T11:00:00.000Z",
        ready: true,
      };
      await withLocalHubForMember(
        { repoDir: dir, outputMode: "json" },
        "edge-1",
        async (hub) => {
          const { plaintext } = await hub.createToken("edge-1");
          const joined = await hub.join(
            plaintext,
            crypto.randomUUID(),
            sampleFingerprint(),
          );
          if (joined.kind !== "joined") throw new Error(joined.kind);
          const outcome = await hub.checkIn(
            MemberCredential.parse(joined.credential),
            instance,
            sampleFingerprint(runtime),
          );
          assertEquals(outcome.kind, "checked-in");
          await hub.settled();
        },
      );

      const listed = await runJson(["list", "--repo-dir", dir]) as {
        members: Array<{ name: string; live: Record<string, unknown> }>;
      };
      assertEquals(listed.members.map((m) => m.name), ["edge-1"]);
      const live = listed.members[0].live as {
        lastSeenAt: string;
        instances: Array<Record<string, unknown>>;
      };
      assertEquals(live.instances, [{
        instanceId: instance.value,
        lastSeenAt: live.lastSeenAt,
        runtime,
      }]);

      const got = await runJson(["get", "edge-1", "--repo-dir", dir]) as {
        member: { live: unknown };
      };
      assertEquals(got.member.live, live);
    });
  },
});

Deno.test({
  name:
    "serve member: every local refusal carries the hub's code, and a bad --duration is refused as invalid_duration before --server is reached",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withRepo(HUB_YAML, async (dir) => {
      const codeOf = async (args: string[]) =>
        (await assertRejects(
          () => runJson([...args, "--repo-dir", dir]),
          UserError,
        )).code;

      for (const duration of ["0s", "abc", "31d", "0h"]) {
        assertEquals(
          await codeOf(["token", "create", "edge-1", "--duration", duration]),
          "invalid_duration",
          duration,
        );
      }
      assertEquals(
        await codeOf([
          "token",
          "create",
          "edge-1",
          "--duration",
          "31d",
          "--server",
          "ws://127.0.0.1:9",
        ]),
        "invalid_duration",
      );
      for (const name of ["a".repeat(65), "bad-name!"]) {
        assertEquals(
          await codeOf(["token", "create", name]),
          "invalid_name",
          name,
        );
      }
      assertEquals(await codeOf(["token", "create", "central"]), "hub_name");
      assertEquals(await codeOf(["get", "nobody"]), "not_found");
      assertEquals(await codeOf(["remove", "nobody"]), "not_found");
      assertEquals(await codeOf(["token", "revoke", "nobody"]), "not_found");
    });
  },
});

const SHARE = "@swamp/instance-sbom/sbom";
const OTHER_SHARE = "@swamp/instance-sbom/packages";
const SHARE_MEMBER_ID = "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11";
const SHARE_A = "aaaa1111-2222-4333-8444-555555555555";
const SHARE_B = "aaaa2222-2222-4333-8444-555555555555";

async function storeShares(dir: string): Promise<void> {
  const records = repoShareRecords({
    repoDir: dir,
    repoContext: createRepositoryContext({ repoDir: dir }),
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
        memberId: SHARE_MEMBER_ID,
        instanceId,
        share,
        digest,
        receivedAt: "2026-12-18T12:00:00.000Z",
        document,
      },
    });
  await store(SHARE_A, SHARE, "a".repeat(64), { n: 1 });
  await store(SHARE_A, SHARE, "b".repeat(64), { n: 2 });
  await store(SHARE_B, SHARE, "c".repeat(64), { n: 3 });
  await store(SHARE_B, OTHER_SHARE, "d".repeat(64), { n: 4 });
  await records.run("edge-1", {
    method: "withdraw",
    inputs: { instanceId: SHARE_B, share: OTHER_SHARE },
  });
}

Deno.test({
  name:
    "serve member share: local list and get read the hub's stored shares by instance id or prefix, share and version",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withRepo(HUB_YAML, async (dir) => {
      await storeShares(dir);
      const listed = await runJson(["share", "list", "--repo-dir", dir]) as {
        shares: Array<Record<string, unknown>>;
      };
      assertEquals(
        listed.shares.map((s) => [s.instanceId, s.share, s.withdrawn]),
        [
          [SHARE_A, SHARE, false],
          [SHARE_B, OTHER_SHARE, true],
          [SHARE_B, SHARE, false],
        ],
      );
      const none = await runJson([
        "share",
        "list",
        "edge-2",
        "--repo-dir",
        dir,
      ]) as { shares: unknown[] };
      assertEquals(none.shares, []);

      const latest = await runJson([
        "share",
        "get",
        "edge-1",
        "aaaa1",
        "--repo-dir",
        dir,
      ]) as {
        record: Record<string, unknown>;
        version: number;
        versions: number[];
      };
      assertEquals(latest.record.document, { n: 2 });
      assertEquals([latest.version, latest.versions], [2, [1, 2]]);
      const first = await runJson([
        "share",
        "get",
        "edge-1",
        SHARE_A,
        "--version",
        "1",
        "--repo-dir",
        dir,
      ]) as { record: Record<string, unknown> };
      assertEquals(first.record.document, { n: 1 });
      const withdrawn = await runJson([
        "share",
        "get",
        "edge-1",
        "aaaa2",
        "--share",
        OTHER_SHARE,
        "--repo-dir",
        dir,
      ]) as { record: Record<string, unknown> };
      assertEquals(withdrawn.record.withdrawn, true);
      assertEquals(withdrawn.record.document, { n: 4 });

      const codeOf = async (args: string[]) =>
        (await assertRejects(
          () => runJson(["share", "get", ...args, "--repo-dir", dir]),
          UserError,
        )).code;
      assertEquals(await codeOf(["edge-1", "aaaa"]), "ambiguous_instance");
      assertEquals(await codeOf(["edge-1", "aaaa2"]), "ambiguous_share");
      assertEquals(await codeOf(["edge-1", "ffff"]), "not_found");
      assertEquals(await codeOf(["nobody", "aaaa1"]), "not_found");
      assertEquals(
        await codeOf(["edge-1", SHARE_A, "--version", "9"]),
        "not_found",
      );
      assertEquals(await codeOf(["bad name", "aaaa1"]), "invalid_name");
    });
  },
});

Deno.test({
  name:
    "serve member remove: local mode deletes the member's stored shares and leaves another member's",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await withRepo(HUB_YAML, async (dir) => {
      const memberIds: Record<string, string> = {};
      for (const name of ["edge-1", "edge-2"]) {
        await withLocalHubForMember(
          { repoDir: dir, outputMode: "json" },
          name,
          async (hub) => {
            const { plaintext } = await hub.createToken(name);
            const joined = await hub.join(
              plaintext,
              crypto.randomUUID(),
              sampleFingerprint(),
            );
            if (joined.kind !== "joined") throw new Error(joined.kind);
            memberIds[name] = joined.memberId;
          },
        );
      }
      const records = repoShareRecords({
        repoDir: dir,
        repoContext: createRepositoryContext({ repoDir: dir }),
      });
      for (const name of ["edge-1", "edge-2"]) {
        await records.run(name, {
          method: "store",
          inputs: {
            memberId: memberIds[name],
            instanceId: SHARE_A,
            share: SHARE,
            digest: "a".repeat(64),
            receivedAt: "2026-12-18T12:00:00.000Z",
            document: {},
          },
        });
      }
      await runJson(["remove", "edge-1", "--repo-dir", dir]);
      const listed = await runJson(["share", "list", "--repo-dir", dir]) as {
        shares: Array<Record<string, unknown>>;
      };
      assertEquals(listed.shares.map((s) => s.member), ["edge-2"]);
    });
  },
});
