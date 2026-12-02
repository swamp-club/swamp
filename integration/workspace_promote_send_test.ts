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
import { join } from "@std/path";
import { PromotionItem } from "../src/domain/promotion/promotion_item.ts";
import { promotionRecordKey } from "../src/domain/promotion/promotion_record.ts";
import { PromotionRecordFileRepository } from "../src/infrastructure/persistence/promotion_record_file_repository.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createServeCtx,
  grant,
  sendRequest,
  type ServeRepo,
} from "./serve_request_harness.ts";
import {
  type Outcome,
  type Promote,
  type PromoteHost,
  REPO_ID,
  sentBehavior,
  startRecord,
  withPromote,
  zone,
} from "./workspace_promote_fixture.ts";

await initializeLogging({});

const SCHEDULE = { trigger: { schedule: "0 3 * * *" } };

function sent(outcome: Outcome) {
  const { data, error } = outcome;
  assert(data && !data.dryRun, error?.message ?? "a dry run");
  return data;
}

const WRITES: ReadonlySet<string> = new Set([
  "extension.pull",
  "serve.reload",
  "vault.create",
  "model.create",
  "model.edit",
  "workflow.create",
  "workflow.edit",
  "workflow.schedule.pause",
]);

function writes(host: PromoteHost, from = 0): string[] {
  return host.requests.slice(from).filter((type) => WRITES.has(type));
}

async function schedules(repo: ServeRepo) {
  const ctx = createServeCtx(repo);
  ctx.controlPlaneStore = new FileSystemControlPlaneStore(
    join(repo.repoDir, ".swamp"),
  );
  const frames = await sendRequest(ctx, {
    type: "workflow.schedule.list",
    id: crypto.randomUUID(),
  });
  const reply = frames.find((frame) => frame.type === "workflow.schedule.list");
  return (reply?.payload?.data as {
    schedules: { workflowName: string; paused: boolean }[];
  }).schedules.map(({ workflowName, paused }) => [workflowName, paused]);
}

async function vault(p: Promote, side: "here" | "there", name: string) {
  await p.vault(side, name);
}

/** a vault, a changed and a new behavior, and two workflows that add a schedule */
async function workspace(p: Promote) {
  await vault(p, "here", "prod");
  await p.behavior("here", "dns", zone("new"));
  await p.behavior("there", "dns", zone("old"));
  await p.behavior("here", "fresh", zone("a"));
  await p.workflow("here", "nightly", SCHEDULE);
  await p.workflow("here", "changed", SCHEDULE);
  await p.workflow("there", "changed");
}

function sentWorkflow(name: string): PromotionItem {
  const made = PromotionItem.workflow({
    id: crypto.randomUUID(),
    name,
    version: 1,
    jobs: [{
      name: "main",
      steps: [{
        name: "run",
        task: {
          type: "model_method",
          modelIdOrName: "dns",
          methodName: "run",
        },
      }],
    }],
  }, { behaviors: [], workflows: [] });
  assert(made.ok);
  return made.item;
}

/** what was last sent of the server's items, as a record holds it */
function lastSent(p: Promote) {
  return {
    sent: [sentBehavior(p.type, "dns", "old"), sentWorkflow("changed")],
  };
}

async function inSync(p: Promote, host: PromoteHost): Promise<void> {
  const from = host.requests.length;
  const again = sent(await p.promote(host));
  assertEquals([again.sent, again.stopped], [[], null]);
  assertEquals(writes(host, from), []);
  assertEquals(
    again.items.filter(({ state }) => state !== "in_sync").map(({ key }) =>
      key
    ),
    [],
  );
}

Deno.test("workspace promote: sends a new and a changed item of each kind, pauses the schedules it added, and a second promote sends nothing", async () => {
  await withPromote(async (p) => {
    await workspace(p);
    await using host = p.host();
    const data = sent(await p.promote(host, { record: lastSent(p) }));
    assertEquals(data.stopped, null);
    assertEquals(data.sent.map(({ key }) => key), [
      "vault:prod",
      "behavior:dns",
      "behavior:fresh",
      "workflow:changed",
      "workflow:nightly",
    ]);
    assertEquals(writes(host), [
      "vault.create",
      "model.edit",
      "model.create",
      "model.edit",
      "workflow.edit",
      "workflow.schedule.pause",
      "workflow.create",
      "workflow.edit",
      "workflow.schedule.pause",
    ]);
    assertEquals(await schedules(p.repo), [
      ["changed", true],
      ["nightly", true],
    ]);
    assertEquals(host.upgrades, ["/", "/w/edge"]);
    await inSync(p, host);
  });
});

// each write is dropped before and after the serve handles it
Deno.test("workspace promote: one stopped at any write finishes when run again, with --send only for a create stopped before its digest was recorded", async () => {
  const sequence = [
    "vault.create",
    "model.edit",
    "model.create",
    "model.edit",
    "workflow.edit",
    "workflow.schedule.pause",
    "workflow.create",
    "workflow.edit",
    "workflow.schedule.pause",
  ];
  for (let at = 0; at < sequence.length; at++) {
    for (const when of ["before", "after"] as const) {
      await withPromote(async (p) => {
        await workspace(p);
        let seen = 0;
        await using host = p.host({
          drop: ({ type }) =>
            WRITES.has(type) && seen++ === at ? when : undefined,
        });
        const where = `${sequence[at]} #${at} dropped ${when}`;
        const first = await p.promote(host, { record: lastSent(p) });
        const stopped = sent(first);
        assert(stopped.stopped, where);
        assertEquals(first.failed, true, where);
        assertEquals(stopped.stopped.mayHaveLanded, true, where);

        seen = Number.NEGATIVE_INFINITY;
        const look = sent(
          await p.promote(host, { confirm: () => Promise.resolve(false) }),
        );
        const conflicts = look.items
          .filter(({ reason }) => reason === "conflict").map(({ key }) => key);
        if (conflicts.length > 0) {
          assertEquals(conflicts, [stopped.stopped.key], where);
          assertEquals(sequence[at].endsWith(".create"), true, where);
        }
        const second = sent(await p.promote(host, { send: conflicts }));
        assertEquals(second.stopped, null, where);
        assertEquals(await schedules(p.repo), [
          ["changed", true],
          ["nightly", true],
        ], where);
        await inSync(p, host);
      });
    }
  }
});

Deno.test("workspace promote: --send of each refused kind sends nothing and fails", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("a"));
    await p.behavior("here", "literal", { globalArguments: { scalar: "x" } });
    await p.behavior("here", "conflict", zone("b"));
    await p.behavior("there", "conflict", zone("c"));
    await using host = p.host();
    const outcome = await p.promote(host, {
      existing: true,
      send: [
        "behavior:dns",
        "behavior:literal",
        "behavior:conflict",
        "behavior:none",
      ],
    });
    const data = sent(outcome);
    assertEquals(data.refusedSends, [
      { key: "behavior:dns", reason: "not_sendable_state" },
      { key: "behavior:literal", reason: "vault_rule" },
      { key: "behavior:none", reason: "unknown_item" },
    ]);
    assertEquals(outcome.failed, true);
    assertEquals(writes(host), []);
  });
});

Deno.test("workspace promote: --send overwrites a conflict, and makes again one removed on the server", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "both", zone("mine"));
    await p.behavior("there", "both", zone("theirs"));
    await p.behavior("here", "gone", zone("mine"));
    await using host = p.host();
    const record = {
      sent: [
        sentBehavior(p.type, "both", "old"),
        sentBehavior(p.type, "gone", "old"),
      ],
    };
    const held = sent(await p.promote(host, { record }));
    assertEquals(
      held.items.map(({ key, reason }) => [key, reason]),
      [["behavior:both", "conflict"], ["behavior:gone", "conflict"]],
    );
    assertEquals(writes(host), []);
    const from = host.requests.length;
    const data = sent(
      await p.promote(host, { send: ["behavior:both", "behavior:gone"] }),
    );
    assertEquals(data.stopped, null);
    assertEquals(writes(host, from), [
      "model.edit",
      "model.create",
      "model.edit",
    ]);
    await inSync(p, host);
  });
});

Deno.test("workspace promote: a pause the serve has not loaded is settled on the stored schedule", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    let drop = true;
    await using host = p.host({
      changeCtx: (ctx) => {
        // a scheduler that has loaded nothing
        ctx.scheduledExecution = {
          listSchedules: () => [],
          getTriggerOverrides: () => [],
        } as unknown as typeof ctx.scheduledExecution;
      },
      drop: ({ type }) =>
        drop && type === "workflow.schedule.pause" ? "before" : undefined,
    });
    const first = sent(await p.promote(host));
    assertEquals(first.stopped?.step, "pause");
    assertStringIncludes(first.stopped!.message, "may be running");
    drop = false;
    const next = sent(await p.promote(host));
    assertEquals(next.settledPauses.map(({ outcome }) => outcome), ["paused"]);
    assertEquals(await schedules(p.repo), [["nightly", true]]);
  });
});

Deno.test("workspace promote: a schedule left unpaused by a stop is paused first by the next promote", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    let drop = true;
    await using host = p.host({
      drop: ({ type }) =>
        drop && type === "workflow.schedule.pause" ? "before" : undefined,
    });
    assertEquals(sent(await p.promote(host)).stopped?.step, "pause");
    assertEquals(await schedules(p.repo), [["nightly", false]]);
    drop = false;
    const from = host.requests.length;
    const next = sent(await p.promote(host));
    assertEquals(next.settledPauses.map(({ outcome }) => outcome), ["paused"]);
    assertEquals(writes(host, from), ["workflow.schedule.pause"]);
    assertEquals(await schedules(p.repo), [["nightly", true]]);
    await inSync(p, host);
  });
});

async function pendingPausesOf(address: string) {
  const read = await new PromotionRecordFileRepository().find(
    promotionRecordKey("edge", address),
    REPO_ID,
  );
  assert(read.kind === "found");
  return read.record.pendingPauses;
}

Deno.test("workspace promote: a pending pause in the record of an earlier repo of the workspace is paused once the record is replaced", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    let drop = true;
    await using host = p.host({
      drop: ({ type }) =>
        drop && type === "workflow.schedule.pause" ? "before" : undefined,
    });
    assertEquals(sent(await p.promote(host)).stopped?.step, "pause");
    drop = false;
    // the workspace was made again, so the record is of another repo
    await startRecord(host.address, {
      repoId: "an-earlier-repo",
      pendingPauses: await pendingPausesOf(host.address),
    });
    const from = host.requests.length;
    const next = await p.promote(host);
    const data = sent(next);
    assertEquals(data.lostPauses, null);
    assertEquals(data.settledPauses.map(({ outcome }) => outcome), ["paused"]);
    assertEquals(writes(host, from), ["workflow.schedule.pause"]);
    assertEquals(await schedules(p.repo), [["nightly", true]]);
    assertEquals(await pendingPausesOf(host.address), []);
    assertEquals(next.failed, false);
  });
});

Deno.test("workspace promote: a pending pause in a replaced record of another server workspace is told as lost, and fails", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    await using host = p.host();
    await startRecord(host.address, {
      repoId: "an-earlier-repo",
      serverName: "old",
      pendingPauses: [{ workflow: "nightly", serverWorkflowId: "w-old" }],
    });
    const next = await p.promote(host);
    const data = sent(next);
    assertEquals(data.lostPauses?.serverWorkspace, "old");
    assertEquals(data.lostPauses?.workflows, ["nightly"]);
    assertStringIncludes(data.lostPauses!.workspaceTarget, "/w/old");
    assertEquals(data.settledPauses, []);
    assertEquals(await pendingPausesOf(host.address), []);
    assertEquals(next.failed, true);
  });
});

Deno.test("workspace promote: another --name is refused before any request while the recorded server workspace has a pending pause", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    let drop = true;
    await using host = p.host({
      drop: ({ type }) =>
        drop && type === "workflow.schedule.pause" ? "before" : undefined,
    });
    assertEquals(sent(await p.promote(host)).stopped?.step, "pause");
    drop = false;
    const from = host.requests.length;
    const refused = await p.promote(host, { requestedName: "other" });
    assertEquals(refused.error?.code, "pauses_pending_elsewhere");
    assertStringIncludes(refused.error!.message, "--name edge");
    assertEquals(host.requests.slice(from), []);
    assertEquals(
      (await pendingPausesOf(host.address)).map(({ workflow }) => workflow),
      ["nightly"],
    );
    assertEquals(await schedules(p.repo), [["nightly", false]]);
  });
});

Deno.test("workspace promote: a name the server would refuse to create is held, and the rest is sent", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns.v2");
    await p.behavior("here", "dns");
    await p.behavior("here", "Legacy");
    await p.behavior("there", "Legacy");
    await using host = p.host();
    const outcome = await p.promote(host);
    const data = sent(outcome);
    const of = (key: string) => data.items.find((item) => item.key === key);
    assertEquals(of("behavior:dns.v2")?.reason, "name_refused");
    assertStringIncludes(of("behavior:dns.v2")!.nameRule!, "lowercase");
    assertEquals(of("behavior:Legacy")?.state, "in_sync");
    assertEquals(of("behavior:Legacy")?.reason, null);
    assertEquals(data.sent.map(({ key }) => key), ["behavior:dns"]);
    assertEquals(data.stopped, null);
    assertEquals(outcome.failed, true);
  });
});

Deno.test("workspace promote: a pending pause of a workflow the caller may not read is kept and said", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    let drop = true;
    const all = (pattern: (kind: string) => string) =>
      ["model", "vault", "workflow"].map((kind) =>
        grant({
          actions: ["read", "write", "admin", "run"],
          resource: { kind: kind as "model", pattern: pattern(kind) },
        })
      );
    let serve: ConnectionContext | undefined;
    await using host = p.host({
      grants: all(() => "*"),
      changeCtx: (ctx) => serve = ctx,
      drop: ({ type }) =>
        drop && type === "workflow.schedule.pause" ? "before" : undefined,
    });
    assertEquals(sent(await p.promote(host)).stopped?.step, "pause");
    drop = false;
    // the workflow's read is taken away, and the workspace no longer has it
    serve!.policySnapshotLoader = createServeCtx(
      p.repo,
      all((kind) => kind === "workflow" ? "other" : "*"),
    ).policySnapshotLoader;
    await Deno.remove(join(p.dir, "workflows"), { recursive: true });
    const next = await p.promote(host);
    const data = sent(next);
    assertEquals(
      data.settledPauses.map(({ outcome, reason }) => [outcome, reason]),
      [["kept", "not_listed"]],
    );
    assertEquals(data.pendingPauses, []);
    assertEquals(next.failed, false);
  });
});

Deno.test("workspace promote: --drop-pause forgets a pending pause before any request", async () => {
  await withPromote(async (p) => {
    await p.workflow("here", "nightly", SCHEDULE);
    let drop = true;
    await using host = p.host({
      drop: ({ type }) =>
        drop && type === "workflow.schedule.pause" ? "before" : undefined,
    });
    assertEquals(sent(await p.promote(host)).stopped?.step, "pause");
    drop = false;
    const from = host.requests.length;
    const data = sent(await p.promote(host, { dropPauses: ["nightly"] }));
    assertEquals(data.droppedPauses, ["nightly"]);
    assertEquals(data.settledPauses, []);
    assertEquals(writes(host, from), []);
    assertEquals(await schedules(p.repo), [["nightly", false]]);
  });
});

Deno.test("workspace promote: a change on the server while the person decides sends nothing", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("mine"));
    await using host = p.host();
    let asked = 0;
    const outcome = await p.promote(host, {
      existing: true,
      confirm: async () => {
        asked++;
        await p.behavior("there", "dns", zone("theirs"));
        return true;
      },
    });
    assertEquals(asked, 1);
    assertEquals(outcome.error?.code, "plan_changed");
    assertEquals(writes(host), []);
  });
});

Deno.test("workspace promote: an edit here while the person decides sends nothing", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("mine"));
    await using host = p.host();
    const outcome = await p.promote(host, {
      existing: true,
      confirm: async () => {
        await p.behavior("here", "dns", zone("edited"));
        return true;
      },
    });
    assertEquals(outcome.error?.code, "plan_changed");
    assertEquals(writes(host), []);
  });
});

Deno.test("workspace promote: a no sends nothing and records nothing", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("mine"));
    await using host = p.host();
    const outcome = await p.promote(host, {
      existing: true,
      confirm: () => Promise.resolve(false),
    });
    assertEquals(sent(outcome).declined, true);
    assertEquals(outcome.failed, false);
    assertEquals(writes(host), []);
    assertEquals(
      (await p.promote(host, { existing: false })).error?.code,
      "already_exists",
    );
  });
});

Deno.test("workspace promote: a server item changed between the plan and its write is not overwritten", async () => {
  await withPromote(async (p) => {
    await vault(p, "here", "prod");
    await p.behavior("here", "dns", zone("new"));
    await p.behavior("there", "dns", zone("old"));
    let changed = false;
    await using host = p.host({
      before: ({ type }) => {
        if (type !== "vault.create" || changed) return;
        changed = true;
        const path = join(p.repo.repoDir, "models", p.type, "dns.yaml");
        Deno.writeTextFileSync(
          path,
          Deno.readTextFileSync(path).replace("zone: old", "zone: theirs"),
        );
      },
    });
    const outcome = await p.promote(host, { record: lastSent(p) });
    const data = sent(outcome);
    assertEquals(data.sent.map(({ key }) => key), ["vault:prod"]);
    assertEquals(data.stopped?.key, "behavior:dns");
    assertEquals(data.stopped?.code, "server_item_changed");
    assertEquals(outcome.failed, true);
    assertEquals(writes(host), ["vault.create"]);
  });
});

Deno.test("workspace promote: names the keys the server's vault lacks, never a value", async () => {
  await withPromote(async (p) => {
    await vault(p, "here", "prod");
    await using host = p.host();
    const data = sent(await p.promote(host, { existing: true }));
    assertEquals(data.sent.map(({ key }) => key), ["vault:prod"]);
    assertEquals(data.missingVaultKeys, []);
    assertEquals(data.uncheckedVaults, []);
  });
});

Deno.test("workspace promote: a send with a token in the env bound to the host never takes it to the workspace", async () => {
  await withPromote(async (p) => {
    await p.behavior("here", "dns", zone("a"));
    await using host = p.host();
    const data = await withMockedEnv(
      { SWAMP_SERVER_TOKEN: "ops.hunter2" },
      async () => sent(await p.promote(host, { existing: true })),
    );
    assertEquals(data.sent.length, 1);
    assertEquals(host.upgrades, ["/", "/w/edge"]);
    assertEquals(host.credentials, ["Bearer ops.hunter2", ""]);
  });
});

Deno.test("workspace promote: a workspace whose marker has no repoId is refused a send before any request", async () => {
  await withPromote(async (p) => {
    const marker = join(p.dir, ".swamp.yaml");
    await Deno.writeTextFile(
      marker,
      (await Deno.readTextFile(marker)).replace(/^repoId:.*\n/m, ""),
    );
    await p.behavior("here", "dns", zone("a"));
    await using host = p.host();
    const outcome = await p.promote(host, { existing: true });
    assertEquals(outcome.error?.code, "no_repo_id");
    assertEquals(host.requests, []);
  });
});
