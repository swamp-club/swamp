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
import { join } from "@std/path";
import { assertErrors, collect } from "../testing.ts";
import { hostedWorkspaceCreate } from "./create.ts";
import { writeHostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import { hostedWorkspaceDelete } from "./delete.ts";
import { hostedWorkspaceGet } from "./get.ts";
import {
  type HostedWorkspaceDeps,
  type HostedWorkspaceLogBatch,
  type HostedWorkspaceLogOwner,
  type HostedWorkspaceLogPosition,
  type HostedWorkspaceLogs,
  type HostedWorkspaceLogTail,
  hostedWorkspaceNames,
} from "./deps.ts";
import {
  ALICE,
  ctx,
  OAUTH_ACCESS,
  testHost,
} from "./hosted_workspace_test_helpers.ts";
import {
  hostedWorkspaceLog,
  type HostedWorkspaceLogEvent,
  type HostedWorkspaceLogRead,
  LOG_UNAVAILABLE_CODE,
} from "./log.ts";

const line = (message: string) => ({
  time: "2026-12-01T10:00:00.000Z",
  source: "record",
  level: "info",
  message,
});

class FakeLogs implements HostedWorkspaceLogs {
  owners = new Map<string, string>();
  tailOf: HostedWorkspaceLogTail | null = {
    lines: [line("one"), line("two")],
    skipped: 1,
    truncated: false,
    end: { identity: 7, offset: 120 },
  };
  asked: number[] = [];
  followedFrom: HostedWorkspaceLogPosition[] = [];
  /** set an owner while the tail is read, as a name reused mid-read would */
  ownerDuringTail: string | undefined;
  batches: HostedWorkspaceLogBatch[] = [];

  notAFile = false;

  owner(name: string): Promise<HostedWorkspaceLogOwner> {
    if (this.notAFile) return Promise.resolve({ kind: "not_a_file" });
    const folder = this.owners.get(name);
    return Promise.resolve(
      folder === undefined ? { kind: "absent" } : { kind: "found", folder },
    );
  }
  tail(name: string, lines: number): Promise<HostedWorkspaceLogTail | null> {
    this.asked.push(lines);
    if (this.ownerDuringTail !== undefined) {
      this.owners.set(name, this.ownerDuringTail);
    }
    return Promise.resolve(this.tailOf);
  }
  follow(_name: string, from: HostedWorkspaceLogPosition) {
    this.followedFrom.push(from);
    return Promise.resolve({
      poll: () =>
        Promise.resolve(
          this.batches.shift() ?? { lines: [], skipped: 0, truncated: false },
        ),
    });
  }
}

async function created(
  host: Awaited<ReturnType<typeof testHost>>,
  logs: FakeLogs,
): Promise<{ deps: HostedWorkspaceDeps; folder: string }> {
  const deps = host.deps({ logs });
  await collect(hostedWorkspaceCreate(ctx, deps, {
    name: "edge-dns",
    caller: ALICE,
    access: OAUTH_ACCESS,
  }));
  const listed = (await hostedWorkspaceNames(deps)).workspaces.get("edge-dns");
  assert(listed !== undefined);
  return { deps, folder: listed.folder };
}

async function readOf(
  events: AsyncIterable<HostedWorkspaceLogEvent>,
): Promise<HostedWorkspaceLogRead> {
  const all = await collect(events);
  const last = all[all.length - 1];
  assert(last.kind === "completed", JSON.stringify(last));
  return last.data;
}

Deno.test("hostedWorkspaceLog: reads the tail while the log's owner names the workspace's folder, 200 lines unless asked", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  logs.owners.set("edge-dns", folder);
  const read = await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
  );
  assertEquals(read.data, {
    name: "edge-dns",
    lines: [line("one"), line("two")],
    skipped: 1,
    truncated: false,
  });
  await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns", lines: 1000 }),
  );
  assertEquals(logs.asked, [200, 1000]);
});

Deno.test("hostedWorkspaceLog: a follow starts where the tail ended", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  logs.owners.set("edge-dns", folder);
  const read = await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
  );
  logs.batches.push({ lines: [line("three")], skipped: 0, truncated: false });
  const follow = await read.follow();
  assertEquals(logs.followedFrom, [{ identity: 7, offset: 120 }]);
  assertEquals(await follow.check(), null);
  assertEquals((await follow.poll()).lines, [line("three")]);
});

Deno.test("hostedWorkspaceLog: a workspace with no log yet reads no lines, and its follow starts at the beginning", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  const read = await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
  );
  assertEquals(read.data.lines, []);
  assertEquals(logs.asked, []);
  const follow = await read.follow();
  assertEquals(logs.followedFrom, [{ identity: null, offset: 0 }]);
  assertEquals(await follow.check(), null);
  logs.owners.set("edge-dns", folder);
  assertEquals(await follow.check(), null);
  // once seen, an owner that goes means the log went with its workspace
  logs.owners.delete("edge-dns");
  assertEquals(await follow.check(), "deleted");
});

Deno.test("hostedWorkspaceLog: an owner that is not a regular file is refused", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps } = await created(host, logs);
  logs.notAFile = true;
  await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
    LOG_UNAVAILABLE_CODE,
  );
  assertEquals(logs.asked, []);
});

Deno.test("hostedWorkspaceLog: a follow reads nothing while no owner names the workspace's folder", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  const follow = await (await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
  )).follow();
  logs.batches.push({ lines: [line("stale")], skipped: 0, truncated: false });
  assertEquals((await follow.poll()).lines, []);
  logs.owners.set("edge-dns", folder);
  assertEquals((await follow.poll()).lines, [line("stale")]);
});

Deno.test("hostedWorkspaceLog: a log written for another folder is never read", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps } = await created(host, logs);
  logs.owners.set("edge-dns", "/srv/other-repo");
  const error = await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
    LOG_UNAVAILABLE_CODE,
  );
  assert(!error.message.includes("/srv/other-repo"), error.message);
  assertEquals(logs.asked, []);
});

Deno.test("hostedWorkspaceLog: an owner that changes while the tail is read refuses what was read", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  logs.owners.set("edge-dns", folder);
  logs.ownerDuringTail = "/srv/other-repo";
  await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
    LOG_UNAVAILABLE_CODE,
  );
});

Deno.test("hostedWorkspaceLog: a follow ends when the name passes to another folder or the workspace is deleted", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  logs.owners.set("edge-dns", folder);
  const follow = await (await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
  )).follow();
  logs.owners.set("edge-dns", "/srv/other-repo");
  assertEquals(await follow.check(), "owner_changed");
  logs.owners.set("edge-dns", folder);
  await collect(hostedWorkspaceDelete(ctx, deps, { name: "edge-dns" }));
  assertEquals(await follow.check(), "deleted");
  await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
    "not_found",
  );
});

Deno.test("hostedWorkspaceLog: a log file the host did not write is refused", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  logs.owners.set("edge-dns", folder);
  logs.tailOf = null;
  await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
    LOG_UNAVAILABLE_CODE,
  );
});

Deno.test("hostedWorkspaceLog: an unknown name, a bad name, a bad line count or a root with no logs is refused", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps } = await created(host, logs);
  await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "missing" }),
    "not_found",
  );
  await assertErrors(
    hostedWorkspaceLog(ctx, deps, { name: "../edge-dns" }),
    "user_error",
  );
  for (const lines of [0, 1001, 2.5]) {
    await assertErrors(
      hostedWorkspaceLog(ctx, deps, { name: "edge-dns", lines }),
      "user_error",
    );
  }
  const { logs: _, ...withoutLogs } = deps;
  await assertErrors(
    hostedWorkspaceLog(ctx, withoutLogs, { name: "edge-dns" }),
    LOG_UNAVAILABLE_CODE,
  );
});

Deno.test("hostedWorkspaceLog: a follow ends once the registry moves its name to another folder, though the live serve still writes the old one's log", async () => {
  await using host = await testHost();
  const logs = new FakeLogs();
  const { deps, folder } = await created(host, logs);
  logs.owners.set("edge-dns", folder);
  const follow = await (await readOf(
    hostedWorkspaceLog(ctx, deps, { name: "edge-dns" }),
  )).follow();
  const moved = join(host.root, "elsewhere");
  await Deno.mkdir(moved);
  await Deno.writeTextFile(join(moved, ".swamp.yaml"), "repoId: moved\n");
  await host.store.registry.update((r) => {
    r.remove("edge-dns");
    r.register({
      name: "edge-dns",
      path: moved,
      createdAt: "2026-11-17T11:00:00.000Z",
    });
  });
  // the test host's clock moves a second a read; the roster is read again every five
  const ends = [];
  for (let i = 0; i < 6; i++) ends.push(await follow.check());
  assertEquals(ends.includes("owner_changed"), true);
  assertEquals(
    ends.slice(0, ends.indexOf("owner_changed")).every((e) => e === null),
    true,
  );
});

Deno.test("hostedWorkspaceGet: a reader with logs is pointed to the log too, except for a failed removal", async () => {
  await using host = await testHost();
  const { deps } = await created(host, new FakeLogs());
  const reasonFor = async (
    state: "failed" | "starting" | "stopped",
    wanted: "active" | "deleted",
  ) => {
    await writeHostedWorkspaceStatus(host.dir, "edge-dns", {
      state,
      wanted,
      restarts: 5,
      reason: "error: cannot open /srv/secret.yaml",
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
    const all = await collect(
      hostedWorkspaceGet(ctx, deps, { name: "edge-dns" }),
    );
    const last = all[all.length - 1];
    assert(last.kind === "completed", JSON.stringify(last));
    return last.data.reason;
  };
  assertEquals(
    await reasonFor("failed", "active"),
    "Its serve kept exiting, so the host stopped restarting it. Resume it to try again; see its log, or run swamp serve host status on the host's machine, for the details.",
  );
  assertEquals(
    await reasonFor("starting", "active"),
    "The host reported a problem with it; see its log, or run swamp serve host status on the host's machine, for the details.",
  );
  assertEquals(
    await reasonFor("stopped", "deleted"),
    "Removing it failed, and the host tries again at every rescan; run swamp serve host status on the host's machine for the details.",
  );
});
