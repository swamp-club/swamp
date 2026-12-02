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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Principal } from "../src/domain/access/principal.ts";
import { promotionRecordKey } from "../src/domain/promotion/promotion_record.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { PromotionRecordFileRepository } from "../src/infrastructure/persistence/promotion_record_file_repository.ts";
import {
  type Outcome,
  type Promote,
  type PromoteHost,
  REPO_ID,
  withPromote,
} from "./workspace_promote_fixture.ts";
import {
  ADMIN,
  type HostRoot,
  OTHER,
  READER,
  withHostRoot,
  WRITER,
} from "./workspace_promote_root_fixture.ts";

await initializeLogging({});

function sent(outcome: Outcome) {
  const { data, error } = outcome;
  assert(data && !data.dryRun, error?.message ?? "a dry run");
  return data;
}

function refused(outcome: Outcome, code: string): string {
  assertEquals(outcome.error?.code, code, outcome.error?.message);
  return outcome.error!.message;
}

async function recorded(p: Promote, host: PromoteHost) {
  const read = await new PromotionRecordFileRepository(p.config).find(
    promotionRecordKey("edge", host.address),
    REPO_ID,
  );
  return read.kind === "found" ? read.record : null;
}

async function withFirst(
  fn: (p: Promote, root: HostRoot) => Promise<void>,
  options: { starts?: "ready" | "crash" } = {},
): Promise<void> {
  await withPromote(async (p) => {
    await p.behavior("here", "dns");
    await withHostRoot((root) => fn(p, root), options);
  });
}

function hostAs(
  p: Promote,
  root: HostRoot,
  caller: () => Principal,
  options: Parameters<Promote["host"]>[0] = {},
): PromoteHost {
  return p.host({ root: root.root(caller), ...options });
}

Deno.test("workspace promote: the first promote creates, starts and waits for a workspace the server lacks, sends to it, and a second sends nothing", async () => {
  await withFirst(async (p, root) => {
    await using host = hostAs(p, root, () => ADMIN);
    const first = sent(await p.promote(host, { existing: false }));
    assertEquals(
      [first.creates, first.created, first.resumed],
      [true, true, true],
    );
    assertEquals(first.sent.map(({ key }) => key), ["behavior:dns"]);
    const lifecycle = host.requests.filter((type) =>
      type.startsWith("workspace.")
    );
    assertEquals(lifecycle.slice(0, 3), [
      "workspace.get",
      "workspace.create",
      "workspace.resume",
    ]);
    assert(lifecycle.slice(3).every((type) => type === "workspace.get"));
    assertEquals(root.spawned, ["edge"]);
    assertEquals([...(await recorded(p, host))!.sent.keys()], [
      "behavior:dns",
    ]);

    const second = sent(await p.promote(host, { existing: false }));
    assertEquals(
      [second.creates, second.created, second.resumed],
      [false, false, false],
    );
    assertEquals(second.sent, []);
  });
});

Deno.test("workspace promote: a dry run against a server that lacks the workspace plans it as new and sends only reads", async () => {
  await withFirst(async (p, root) => {
    const { data, error } = await p.run({
      root: root.root(() => ADMIN),
      existing: false,
    });
    assert(data?.dryRun, error?.message);
    assertEquals(data.creates, true);
    assertEquals(data.items.map(({ action }) => action), ["create_and_edit"]);
    assertEquals(root.spawned, []);
  });
});

Deno.test("workspace promote: a first promote stopped at any step finishes when run again, with --existing only for a create whose reply was lost, and creates the workspace once", async () => {
  const steps = [
    ["workspace.create", 0, "before"],
    ["workspace.create", 0, "after"],
    ["workspace.resume", 0, "before"],
    ["workspace.resume", 0, "after"],
    ["workspace.get", 1, "before"],
  ] as const;
  for (const [step, nth, when] of steps) {
    await withFirst(async (p, root) => {
      let seen = 0;
      await using host = hostAs(p, root, () => ADMIN, {
        drop: ({ type }) => type === step && seen++ === nth ? when : undefined,
      });
      const where = `${step} #${nth} dropped ${when}`;
      const first = await p.promote(host, { existing: false });
      assert(first.error !== undefined, where);
      assert(await recorded(p, host) !== null, where);

      seen = Number.NEGATIVE_INFINITY;
      const unconfirmed = step === "workspace.create" && when === "after";
      if (unconfirmed) {
        assertStringIncludes(
          refused(await p.promote(host, { existing: false }), "already_exists"),
          "stopped before the server confirmed",
        );
      }
      const again = sent(await p.promote(host, { existing: unconfirmed }));
      assertEquals(again.sent.map(({ key }) => key), ["behavior:dns"], where);
      assertEquals(
        host.requests.filter((type) => type === "workspace.create").length,
        step === "workspace.create" && when === "before" ? 2 : 1,
        where,
      );
      assertEquals(root.spawned, ["edge"], where);
    });
  }
});

Deno.test("workspace promote: a caller with read and write but no admin stops after the create with the command an admin runs, and the same command carries on once it has", async () => {
  await withFirst(async (p, root) => {
    await using host = hostAs(p, root, () => WRITER);
    const message = refused(
      await p.promote(host, { existing: false }),
      "workspace_not_started",
    );
    assertStringIncludes(
      message,
      `swamp serve workspace resume edge --server ${host.address}`,
    );
    assertStringIncludes(message, "run this same command again");
    assertEquals(root.spawned, []);
    assertEquals(
      refused(
        await p.promote(host, { existing: false }),
        "workspace_not_started",
      )
        .length > 0,
      true,
    );

    await root.ask("workspace.resume", "edge");
    const carried = sent(await p.promote(host, { existing: false }));
    assertEquals([carried.created, carried.resumed], [false, false]);
    assertEquals(carried.sent.map(({ key }) => key), ["behavior:dns"]);
    assertEquals(
      host.requests.filter((type) => type === "workspace.create").length,
      1,
    );
  });
});

Deno.test("workspace promote: a name another caller took is already_exists, and a create the root refuses leaves no record", async () => {
  await withFirst(async (p, root) => {
    await using reader = hostAs(p, root, () => READER);
    refused(await p.promote(reader, { existing: false }), "unauthorized");
    assertEquals(await recorded(p, reader), null);

    await root.ask("workspace.create", "edge", OTHER);
    await using host = hostAs(p, root, () => ADMIN);
    const message = refused(
      await p.promote(host, { existing: false }),
      "already_exists",
    );
    assertStringIncludes(message, "--existing");
    assertEquals(
      host.requests.filter((type) => type === "workspace.create"),
      [],
    );
  });
});

Deno.test("workspace promote: a workspace that fails to start stops the wait with its state, and keeps the record", async () => {
  await withFirst(async (p, root) => {
    await using host = hostAs(p, root, () => ADMIN);
    const message = refused(
      await p.promote(host, { existing: false }),
      "workspace_not_ready",
    );
    assertStringIncludes(message, "has failed");
    assertStringIncludes(message, "swamp serve workspace get edge");
    assert(await recorded(p, host) !== null);
  }, { starts: "crash" });
});

Deno.test("workspace promote: a host on this machine refuses the workspace's own name, and creates it under another", async () => {
  await withFirst(async (p, root) => {
    await root.register("edge");
    await using host = hostAs(p, root, () => ADMIN);
    for (const existing of [true, false]) {
      assertStringIncludes(
        refused(await p.promote(host, { existing }), "same_machine_host"),
        "--name",
      );
    }
    const renamed = sent(
      await p.promote(host, { existing: false, requestedName: "edge-2" }),
    );
    assertEquals(renamed.created, true);
    assertEquals(renamed.serverName, "edge-2");
    assertEquals(root.spawned, ["edge-2"]);
  });
});
