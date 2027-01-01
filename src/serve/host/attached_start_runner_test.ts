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

import type { PendingGrant } from "../../domain/serve/pending_grant.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import type {
  HostRecordView,
  ObservedWorkspace,
} from "../../domain/serve/attached_start.ts";
import {
  ATTACHED_START_CAPABILITY,
  type HostRecordFields,
  type HostStopReason,
} from "../../domain/serve/host_record.ts";
import {
  HostedWorkspace,
  type HostedWorkspaceRead,
  type HostedWorkspaceRepository,
} from "../../domain/serve/hosted_workspace.ts";
import {
  type AttachedStartDeps,
  type AttachedStartEvent,
  runAttachedStart,
} from "./attached_start_runner.ts";
import type { WorkspaceLogLine } from "./workspace_log_follower.ts";
import type { DetachedStartOutcome } from "./detached_host_launcher.ts";
import type { HostStopOutcome } from "./host_stop.ts";

const FOLDER = "/srv/repos/edge-dns";
const HOST = "http://127.0.0.1:8080";
const ADDRESS = `${HOST}/w/edge-dns`;

function liveHost(
  over: Partial<{ state: "starting" | "listening"; caps: string[] }> = {},
): HostRecordView {
  return {
    kind: "found",
    liveness: "live",
    record: {
      pid: 7,
      version: "1.0.0",
      capabilities: over.caps ?? [ATTACHED_START_CAPABILITY],
      address: HOST,
      startedBy: "foreground",
      state: over.state ?? "listening",
    },
  };
}

function hostRecord(
  liveness: "live" | "stopped" | "stale",
  over: Partial<HostRecordFields> = {},
): HostRecordView {
  return {
    kind: "found",
    liveness,
    record: {
      pid: 7,
      version: "1.0.0",
      capabilities: [ATTACHED_START_CAPABILITY],
      address: HOST,
      startedBy: "detached",
      state: "listening",
      ...over,
    },
  };
}

/** an in-memory host: the test's tick moves it along as the real one would */
class World {
  clock = Date.parse("2026-12-01T10:00:00.000Z");
  host: HostRecordView = liveHost();
  hostLockHeld = false;
  /** what the read of host.yaml refuses with; null when it sets no root: */
  hostRootRefusal: Error | null = null;
  rootFolder: string | null = null;
  record: HostedWorkspaceRead = { kind: "absent" };
  status: ObservedWorkspace | null | undefined = null;
  lockHeldByOther = false;
  envFile = false;
  imports = 0;
  saves: HostedWorkspace[] = [];
  released = 0;
  warnings: string[] = [];
  lines: WorkspaceLogLine[] = [];
  pidOne = false;
  bareApiKey = false;
  /** what the pre-launch read of the host's key file throws; null when it reads */
  keyFileError: Error | null = null;
  keyFileChecks = 0;
  replacedPids: number[] = [];
  /** what a detached start does to the world, and what it reports */
  launch: (world: World) => DetachedStartOutcome = (w) => {
    w.host = liveHost();
    return { kind: "listening" };
  };
  launches = 0;
  logTail: string[] = [];
  repoRefusal: Error | null = null;
  version = "1.0.0";
  activeBesideRoot: string[] = [];
  stopRequests: HostStopReason[] = [];
  stopPids: number[] = [];
  /** what a stop request does to the world, and what it reports */
  stop: (world: World, reason: HostStopReason) => HostStopOutcome = (
    w,
    reason,
  ) => {
    w.host = hostRecord("stopped", { state: "stopped", stopReason: reason });
    return { kind: "stopped", pid: 7, stopReason: reason };
  };
  approval: PendingGrant | null = null;
  readonly abort = new AbortController();
  /** runs at each sleep, as time passes */
  tick: (world: World) => void = () => {};
  failAt: Partial<
    Record<"writeEnv" | "save" | "removeEnv" | "release", Error>
  > = {};

  now = () => new Date(this.clock);

  statusAt(
    state: ObservedWorkspace["state"],
    wanted: ObservedWorkspace["wanted"] = "active",
    reason: string | null = null,
  ): ObservedWorkspace {
    return { state, wanted, reason, updatedAt: this.now().toISOString() };
  }

  current(): HostedWorkspace | null {
    return this.record.kind === "found" ? this.record.workspace : null;
  }

  deps(): AttachedStartDeps {
    const repository: HostedWorkspaceRepository = {
      findByName: () => Promise.resolve(this.record),
      save: (workspace) => {
        if (this.failAt.save) return Promise.reject(this.failAt.save);
        this.saves.push(workspace);
        this.record = { kind: "found", workspace };
        return Promise.resolve();
      },
      remove: () => Promise.resolve(),
    };
    return {
      command: "swamp serve --via-host",
      stateDir: "/state",
      version: this.version,
      readHostRecord: () => Promise.resolve(this.host),
      probeHostLock: () => Promise.resolve(this.hostLockHeld),
      refuseHostRoot: () =>
        this.hostRootRefusal === null
          ? Promise.resolve()
          : Promise.reject(this.hostRootRefusal),
      pidOne: this.pidOne,
      bareApiKey: this.bareApiKey,
      checkHostKeyFile: () => {
        this.keyFileChecks++;
        if (this.keyFileError !== null) throw this.keyFileError;
      },
      executableReplaced: (pid) => this.replacedPids.includes(pid),
      startDetachedHost: () => {
        this.launches++;
        return Promise.resolve(this.launch(this));
      },
      activeWorkspacesBesideRoot: () => Promise.resolve(this.activeBesideRoot),
      stopHost: (reason, expectPid) => {
        this.stopRequests.push(reason);
        this.stopPids.push(expectPid);
        return Promise.resolve(this.stop(this, reason));
      },
      hostLogPath: "/state/logs/host.log",
      readHostLogTail: () => Promise.resolve(this.logTail),
      rootFolder: () => Promise.resolve(this.rootFolder),
      repoFolder: (path) =>
        this.repoRefusal === null
          ? Promise.resolve(path)
          : Promise.reject(this.repoRefusal),
      importRepo: (path) => {
        this.imports++;
        return Promise.resolve({
          name: "edge-dns",
          path,
          alreadyRegistered: true,
        });
      },
      takeOwnerLock: () =>
        Promise.resolve(
          this.lockHeldByOther ? null : {
            release: () => {
              this.released++;
              if (this.failAt.release) throw this.failAt.release;
            },
          },
        ),
      withNameLock: (_name, fn) => fn(),
      repository,
      readStatus: () => Promise.resolve(this.status),
      readApproval: () => Promise.resolve(this.approval),
      writeEnvFile: () => {
        if (this.failAt.writeEnv) return Promise.reject(this.failAt.writeEnv);
        this.envFile = true;
        return Promise.resolve();
      },
      removeEnvFile: () => {
        if (this.failAt.removeEnv) {
          return Promise.reject(this.failAt.removeEnv);
        }
        this.envFile = false;
        return Promise.resolve();
      },
      followLog: () =>
        Promise.resolve({
          poll: () => {
            const lines = this.lines.splice(0);
            return Promise.resolve(
              lines.map((line) => ({ kind: "line" as const, line })),
            );
          },
        }),
      sleep: (ms, signal) => {
        if (signal?.aborted) return Promise.reject(signal.reason);
        this.clock += ms;
        this.tick(this);
        if (signal?.aborted) return Promise.reject(signal.reason);
        return Promise.resolve();
      },
      now: this.now,
      warn: (message) => this.warnings.push(message),
      signal: this.abort.signal,
    };
  }
}

async function run(world: World): Promise<AttachedStartEvent[]> {
  const events: AttachedStartEvent[] = [];
  for await (const event of runAttachedStart(FOLDER, world.deps())) {
    events.push(event);
  }
  return events;
}

const kinds = (events: AttachedStartEvent[]) => events.map((e) => e.kind);

/** the host takes the attach and starts it; Ctrl-C once it is ready; the host stops it */
function hostThatStartsThenCtrlC(world: World) {
  let ticks = 0;
  world.tick = (w) => {
    ticks++;
    const current = w.current();
    if (current?.wanted === "active" && ticks === 1) {
      w.status = w.statusAt("starting");
      w.lines.push({
        time: "t",
        source: "record",
        level: "info",
        message: "booting",
      });
    } else if (current?.wanted === "active" && ticks === 2) {
      w.status = w.statusAt("ready");
    } else if (current?.wanted === "active" && ticks === 3) {
      w.abort.abort();
    } else if (current?.wanted === "suspended") {
      w.status = w.statusAt("stopped", "suspended");
    }
  };
}

Deno.test("runAttachedStart: an attach registers, writes start attached with the folder, follows to ready, and Ctrl-C suspends, waits for stopped and cleans up", async () => {
  const world = new World();
  hostThatStartsThenCtrlC(world);
  const events = await run(world);
  assertEquals(kinds(events), [
    "registered",
    "owning",
    "waiting",
    "log",
    "waiting",
    "ready",
    "stopping",
    "stopped",
  ]);
  assertEquals(events[5], {
    kind: "ready",
    name: "edge-dns",
    address: ADDRESS,
  });
  assertEquals(world.saves.length, 2);
  assertEquals(world.saves[0].wanted, "active");
  assertEquals(world.saves[0].start, "attached");
  assertEquals(world.saves[0].folder, FOLDER);
  assertEquals(world.saves[1].wanted, "suspended");
  assertEquals(world.saves[1].start, "attached");
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: with no host and a free host lock it starts one detached, once, then attaches to it", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  hostThatStartsThenCtrlC(world);
  const events = await run(world);
  assertEquals(world.launches, 1);
  assertEquals(kinds(events).slice(0, 3), [
    "starting-host",
    "host-started",
    "registered",
  ]);
  assertEquals(events[0], {
    kind: "starting-host",
    logPath: "/state/logs/host.log",
  });
});

Deno.test("runAttachedStart: a folder that is no swamp repo is refused before a host is started", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.repoRefusal = new UserError("isn't a swamp folder");
  await assertRejects(() => run(world), UserError, "isn't a swamp folder");
  assertEquals(world.launches, 0);
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: as PID 1 with no host it is refused naming swamp serve host as the entrypoint, starting and registering nothing", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.pidOne = true;
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "PID 1");
  assertStringIncludes(error.message, "swamp serve host");
  assertEquals(world.launches, 0);
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: with no host and a bare SWAMP_API_KEY it is refused naming SWAMP_API_KEY_FILE, starting and registering nothing", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.bareApiKey = true;
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "SWAMP_API_KEY_FILE");
  assertStringIncludes(error.message, "swamp auth login");
  assertEquals(world.launches, 0);
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: a key file the host could not read is reported before a host is launched or announced", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.keyFileError = new UserError(
    "SWAMP_API_KEY_FILE file is empty: /run/key",
  );
  const events: AttachedStartEvent[] = [];
  const error = await assertRejects(async () => {
    for await (const event of runAttachedStart(FOLDER, world.deps())) {
      events.push(event);
    }
  }, UserError);
  assertStringIncludes(error.message, "SWAMP_API_KEY_FILE file is empty");
  assertEquals(world.launches, 0);
  assertEquals(world.imports, 0);
  assertEquals(kinds(events).includes("starting-host"), false);
});

Deno.test("runAttachedStart: attaching to a running host neither checks the key file nor refuses a bare key", async () => {
  const world = new World();
  world.bareApiKey = true;
  world.keyFileError = new UserError("unreadable");
  hostThatStartsThenCtrlC(world);
  const events = await run(world);
  assert(kinds(events).includes("ready"));
  assertEquals(world.keyFileChecks, 0);
  assertEquals(world.launches, 0);
});

Deno.test("runAttachedStart: a host whose binary an update replaced is refused naming swamp serve host stop, starting and registering nothing", async () => {
  const world = new World();
  world.replacedPids = [7];
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "pid 7");
  assertStringIncludes(error.message, "replaced");
  assertStringIncludes(error.message, "swamp serve host stop");
  assertEquals(world.launches, 0);
  assertEquals(world.imports, 0);
  assertEquals(world.saves.length, 0);
});

Deno.test("runAttachedStart: a detached start that fails is refused with the end of the host's log, registering nothing", async () => {
  for (const why of ["exited", "timeout"] as const) {
    const world = new World();
    world.host = { kind: "absent" };
    world.launch = () => ({
      kind: "fail",
      why,
      logTail: ["Cannot listen on 127.0.0.1:8080: address in use"],
    });
    const error = await assertRejects(() => run(world), UserError);
    assertStringIncludes(
      error.message,
      why === "exited" ? "exited before it listened" : "within 30 s",
    );
    assertStringIncludes(error.message, "/state/logs/host.log");
    assertStringIncludes(
      error.message,
      "  Cannot listen on 127.0.0.1:8080: address in use",
    );
    assertEquals(world.imports, 0);
  }
});

Deno.test("runAttachedStart: a detached start that finds an old host is refused as one", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.launch = () => ({ kind: "refuse", why: "old", detail: null });
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "writes no host record");
});

Deno.test("runAttachedStart: a host that listened and is gone again is not started a second time, and the end of its log is shown", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.launch = () => ({ kind: "listening" });
  world.logTail = ["panic: out of memory"];
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(
    error.message,
    "listened, then stopped before this workspace could attach",
  );
  assertStringIncludes(error.message, "  panic: out of memory");
  assertEquals(world.launches, 1);
});

Deno.test("runAttachedStart: a host process that cannot be started at all is refused with the reason, naming swamp serve host", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.launch = () => ({ kind: "unstarted", reason: "conhost.exe not found" });
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "conhost.exe not found");
  assertStringIncludes(error.message, "swamp serve host");
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: a timed-out start says the host may still be starting and how to stop it; an empty log says so", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.launch = () => ({ kind: "fail", why: "timeout", logTail: [] });
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "may still be starting");
  assertStringIncludes(error.message, "swamp serve host status");
  assertStringIncludes(error.message, "swamp serve host stop");
  assertStringIncludes(error.message, "is empty or missing");
});

Deno.test("runAttachedStart: Ctrl-C while the host starts leaves it running and stops with nothing to unwind", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  // the launcher's wait rejects with the abort, as its sleep does
  world.launch = (w) => {
    w.abort.abort();
    throw w.abort.signal.reason;
  };
  const events = await run(world);
  assertEquals(kinds(events), ["starting-host"]);
  assertEquals(world.imports, 0);
  assertEquals(world.released, 0);
});

Deno.test("runAttachedStart: a host without attached-start is refused, naming both causes and how to stop it", async () => {
  const world = new World();
  world.host = liveHost({ caps: [] });
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "it runs an older swamp");
  assertStringIncludes(error.message, "started while host.yaml set root:");
  assertStringIncludes(error.message, "daemon disable, adding --user");
  assertStringIncludes(error.message, "swamp serve host stop");
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: a held host lock with no record is waited on for 2 s, then refused as an old host", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  world.hostLockHeld = true;
  const events: AttachedStartEvent[] = [];
  const error = await assertRejects(async () => {
    for await (const e of runAttachedStart(FOLDER, world.deps())) {
      events.push(e);
    }
  }, UserError);
  assertStringIncludes(error.message, "writes no host record");
  assertStringIncludes(error.message, "runs an older swamp");
  assertStringIncludes(
    error.message,
    "daemon enable again instead, adding --user",
  );
  assert(!error.message.includes("SWAMP_EXPERIMENTAL"), error.message);
  assertEquals(kinds(events), ["waiting-host"]);
});

Deno.test("runAttachedStart: a starting host is waited for, and attached to once listening", async () => {
  const world = new World();
  world.host = liveHost({ state: "starting" });
  let ticks = 0;
  world.tick = (w) => {
    if (++ticks === 2) w.host = liveHost();
    if (w.current()?.wanted === "active") w.status = w.statusAt("ready");
    if (ticks === 5) w.abort.abort();
    if (w.current()?.wanted === "suspended") {
      w.status = w.statusAt("stopped", "suspended");
    }
  };
  const events = await run(world);
  assertEquals(kinds(events).slice(0, 5), [
    "waiting-host",
    "registered",
    "owning",
    "waiting",
    "ready",
  ]);
});

Deno.test("runAttachedStart: host-root's own folder is refused before any host is looked for", async () => {
  const world = new World();
  world.rootFolder = FOLDER;
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "host-root");
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: beside a live owner it reports the address and state, changing nothing", async () => {
  const world = new World();
  world.lockHeldByOther = true;
  world.status = world.statusAt("ready");
  const events = await run(world);
  assertEquals(events.at(-1), {
    kind: "reported",
    name: "edge-dns",
    address: ADDRESS,
    state: "ready",
    owned: true,
  });
  assertEquals(world.saves, []);
  assertEquals(world.envFile, false);
});

Deno.test("runAttachedStart: a workspace resumed without an owner and running is reported, and the lock it took is released", async () => {
  const world = new World();
  world.record = {
    kind: "found",
    workspace: HostedWorkspace.active("edge-dns").resume(world.now()),
  };
  world.status = world.statusAt("backoff");
  const events = await run(world);
  assertEquals(events.at(-1)?.kind, "reported");
  assertEquals(world.saves, []);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a takeover of a ready attached workspace is ready without a newer status, and does not restart it", async () => {
  const world = new World();
  const earlier = new Date(world.clock - 60_000);
  world.record = {
    kind: "found",
    workspace: HostedWorkspace.active("edge-dns").attach(FOLDER, earlier),
  };
  world.status = {
    state: "ready",
    wanted: "active",
    reason: null,
    updatedAt: earlier.toISOString(),
  };
  let ticks = 0;
  world.tick = (w) => {
    if (++ticks === 1) w.abort.abort();
    if (w.current()?.wanted === "suspended") {
      w.status = w.statusAt("stopped", "suspended");
    }
  };
  const events = await run(world);
  assertEquals(kinds(events), [
    "registered",
    "owning",
    "ready",
    "stopping",
    "stopped",
  ]);
  assertEquals(events[1], { kind: "owning", name: "edge-dns", takeover: true });
  assertEquals(world.saves[0].wanted, "active");
});

Deno.test("runAttachedStart: a root admin's resume makes the owner complete without writing, removing its file and releasing the lock", async () => {
  const world = new World();
  world.tick = (w) => {
    const current = w.current();
    if (current?.start === "attached") {
      w.record = { kind: "found", workspace: current.resume(w.now()) };
      w.status = w.statusAt("ready");
    }
  };
  const events = await run(world);
  assertEquals(events.at(-1), {
    kind: "replaced",
    name: "edge-dns",
    wanted: "active",
  });
  assertEquals(world.saves.length, 1);
  assertEquals(world.current()?.start, null);
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a failed workspace exits non-zero with its reason, and backoff is waited through", async () => {
  const world = new World();
  let ticks = 0;
  world.tick = (w) => {
    ticks++;
    if (ticks === 1) w.status = w.statusAt("backoff", "active", "exit 75");
    if (ticks === 2) w.status = w.statusAt("failed", "active", "exit 1");
  };
  const events: AttachedStartEvent[] = [];
  const error = await assertRejects(async () => {
    for await (const e of runAttachedStart(FOLDER, world.deps())) {
      events.push(e);
    }
  }, UserError);
  assertStringIncludes(error.message, "exit 1");
  assert(kinds(events).includes("backoff"));
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a host run in a terminal that goes away while followed exits non-zero naming swamp serve host", async () => {
  const world = new World();
  world.tick = (w) => {
    w.host = { ...liveHost(), liveness: "stale" } as HostRecordView;
  };
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "Start it again with swamp serve host");
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: the wait after Ctrl-C ends when the host goes away", async () => {
  const world = new World();
  let ticks = 0;
  world.tick = (w) => {
    if (++ticks === 1) {
      w.status = w.statusAt("ready");
      w.abort.abort();
    } else if (w.current()?.wanted === "suspended") {
      w.host = { kind: "absent" };
    }
  };
  const events = await run(world);
  assertEquals(events.at(-1), {
    kind: "stopped",
    name: "edge-dns",
    why: "host-gone",
  });
});

Deno.test("runAttachedStart: an unreadable wanted file is refused naming it, and nothing is written", async () => {
  const world = new World();
  world.record = {
    kind: "unreadable",
    reason: "The wanted file /state/edge-dns.wanted.yaml cannot be read: bad",
  };
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "/state/edge-dns.wanted.yaml");
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a workspace being deleted is refused", async () => {
  const world = new World();
  world.record = {
    kind: "found",
    workspace: HostedWorkspace.active("edge-dns").markDeleted(world.now()),
  };
  await assertRejects(() => run(world), UserError, "being deleted");
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: Ctrl-C while waiting for the host leaves nothing behind", async () => {
  const world = new World();
  world.host = liveHost({ state: "starting" });
  world.tick = (w) => w.abort.abort();
  const events = await run(world);
  assertEquals(kinds(events), ["waiting-host"]);
  assertEquals(world.imports, 0);
  assertEquals(world.released, 0);
});

Deno.test("runAttachedStart: an environment write that fails removes any file and releases the lock, surfacing its own error", async () => {
  const world = new World();
  world.failAt.writeEnv = new UserError("too big");
  await assertRejects(() => run(world), UserError, "too big");
  assertEquals(world.saves, []);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a record write that fails removes the environment file and releases the lock", async () => {
  const world = new World();
  world.failAt.save = new Error("disk full");
  await assertRejects(() => run(world), Error, "disk full");
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a cleanup that fails is warned about and never replaces the error that ended the run", async () => {
  const world = new World();
  world.failAt.save = new Error("disk full");
  world.failAt.removeEnv = new Error("remove failed");
  world.failAt.release = new Error("release failed");
  await assertRejects(() => run(world), Error, "disk full");
  assertEquals(world.warnings.length, 2);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: an attach stopped by Ctrl-C after the environment file but before its record leaves no file", async () => {
  const world = new World();
  const deps = world.deps();
  const events: AttachedStartEvent[] = [];
  for await (
    const e of runAttachedStart(FOLDER, {
      ...deps,
      writeEnvFile: async (name) => {
        await deps.writeEnvFile(name);
        world.abort.abort();
      },
      withNameLock: (name, fn) => {
        world.abort.signal.throwIfAborted();
        return deps.withNameLock(name, fn);
      },
    })
  ) events.push(e);
  assertEquals(kinds(events), ["registered", "owning"]);
  assertEquals(world.saves, []);
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

const OLD = "20261201.100000.0-sha.aaa";
const NEW = "20261215.100000.0-sha.bbb";

/** an older, idle, detached host; a launch starts one of this version */
function upgradeWorld(): World {
  const world = new World();
  world.version = NEW;
  world.host = hostRecord("live", { version: OLD });
  world.launch = (w) => {
    w.host = hostRecord("live", { pid: 8, version: NEW });
    return { kind: "listening" };
  };
  hostThatStartsThenCtrlC(world);
  return world;
}

Deno.test("runAttachedStart: an older, idle, detached host is stopped with reason restart and one of this version started before the attach", async () => {
  const world = upgradeWorld();
  const events = await run(world);
  assertEquals(kinds(events).slice(0, 4), [
    "restarting-host",
    "starting-host",
    "host-started",
    "registered",
  ]);
  assertEquals(events[0], {
    kind: "restarting-host",
    hostVersion: OLD,
    version: NEW,
  });
  assertEquals(world.stopRequests, ["restart"]);
  assertEquals(world.launches, 1);
  assert(kinds(events).includes("ready"));
});

Deno.test("runAttachedStart: the upgrade restart also replaces a host whose binary an update replaced", async () => {
  const world = upgradeWorld();
  world.replacedPids = [7];
  const events = await run(world);
  assertEquals(events[0].kind, "restarting-host");
  assertEquals(world.stopRequests, ["restart"]);
});

Deno.test("runAttachedStart: an older host with another active workspace is attached to with a warning, never stopped", async () => {
  const world = upgradeWorld();
  world.activeBesideRoot = ["billing"];
  const events = await run(world);
  assertEquals(events[0], {
    kind: "host-version",
    hostVersion: OLD,
    version: NEW,
  });
  assertEquals(world.stopRequests, []);
  assertEquals(world.launches, 0);
});

Deno.test("runAttachedStart: a key file the new host could not read refuses the upgrade before the running host is stopped", async () => {
  const world = upgradeWorld();
  world.keyFileError = new UserError("SWAMP_API_KEY_FILE file is empty");
  await assertRejects(() => run(world), UserError, "file is empty");
  assertEquals(world.stopRequests, []);
  assertEquals(world.launches, 0);
});

Deno.test("runAttachedStart: an upgrade restart stops only the host it judged, and a stop someone made meanwhile is not undone", async () => {
  const world = upgradeWorld();
  world.stop = (w) => {
    w.host = hostRecord("stopped", { state: "stopped", stopReason: "stop" });
    return { kind: "stopped", pid: 7, stopReason: "stop" };
  };
  await assertRejects(
    () => run(world),
    UserError,
    "was stopped while swamp serve --via-host restarted it",
  );
  assertEquals(world.stopPids, [7]);
  assertEquals(world.launches, 0);
});

Deno.test("runAttachedStart: a host of this version that came up since the upgrade verdict is attached to, not restarted", async () => {
  const world = upgradeWorld();
  world.stop = (w) => {
    w.host = hostRecord("live", { pid: 8, version: NEW });
    return { kind: "changed", pid: 8 };
  };
  const events = await run(world);
  assertEquals(world.stopRequests, ["restart"]);
  assertEquals(world.launches, 0);
  assert(kinds(events).includes("registered"));
});

Deno.test("runAttachedStart: Ctrl-C between the upgrade's stop and its start says no host may be running", async () => {
  const world = upgradeWorld();
  world.stop = (w) => {
    w.abort.abort();
    throw w.abort.signal.reason;
  };
  const events = await run(world);
  assertEquals(kinds(events), ["restarting-host", "restart-interrupted"]);
  assertEquals(world.launches, 0);
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: a restart record written long ago was abandoned, so an attach starts a host without waiting on it", async () => {
  const world = new World();
  world.host = {
    ...hostRecord("stopped", { state: "stopped", stopReason: "restart" }),
    writtenAt: world.clock - 3_600_000,
  } as HostRecordView;
  world.launch = (w) => {
    w.host = hostRecord("live", { pid: 8 });
    return { kind: "listening" };
  };
  hostThatStartsThenCtrlC(world);
  const events = await run(world);
  assertEquals(
    events.some((e) => e.kind === "waiting-host" && e.why === "restarting"),
    false,
  );
  assertEquals(world.launches, 1);
});

Deno.test("runAttachedStart: an attach while the host restarts waits for the new host instead of being refused or starting one", async () => {
  const world = new World();
  world.host = hostRecord("live", { state: "stopping", stopReason: "restart" });
  let first = true;
  const rest = new World();
  hostThatStartsThenCtrlC(rest);
  world.tick = (w) => {
    if (first) {
      first = false;
      w.host = hostRecord("live", { pid: 8 });
      return;
    }
    rest.tick(w);
  };
  const events = await run(world);
  assertEquals(events[0], { kind: "waiting-host", why: "restarting" });
  assertEquals(events[1].kind, "registered");
  assertEquals(world.launches, 0);
  assert(kinds(events).includes("ready"));
});

/** follows to ready, then runs each step at the following ticks; suspends are answered */
function followThen(world: World, steps: ((w: World) => void)[]) {
  let tick = 0;
  world.tick = (w) => {
    if (w.current()?.wanted === "suspended") {
      w.status = w.statusAt("stopped", "suspended");
      return;
    }
    if (tick === 0) w.status = w.statusAt("ready");
    else if (tick <= steps.length) steps[tick - 1](w);
    tick++;
  };
}

Deno.test("runAttachedStart: an owner exits on a host stopped with reason stop, cleaning up, and starts nothing", async () => {
  for (
    const host of [
      hostRecord("live", { state: "stopping", stopReason: "stop" }),
      hostRecord("stopped", { state: "stopped", stopReason: "stop" }),
    ]
  ) {
    const world = new World();
    world.host = hostRecord("live");
    followThen(world, [(w) => w.host = host]);
    await assertRejects(() => run(world), UserError, "was stopped");
    assertEquals(world.launches, 0);
    assertEquals(world.envFile, false);
    assertEquals(world.released, 1);
  }
});

Deno.test("runAttachedStart: an owner waits through a restart and follows its workspace on the new host, not reading the old host's status as ready", async () => {
  const world = new World();
  world.host = hostRecord("live");
  let readyAfterBack = 0;
  followThen(world, [
    (w) =>
      w.host = hostRecord("live", { state: "stopping", stopReason: "restart" }),
    (w) =>
      w.host = hostRecord("stopped", {
        state: "stopped",
        stopReason: "restart",
      }),
    (w) => w.host = hostRecord("live", { pid: 8 }),
    () => {},
    (w) => {
      readyAfterBack++;
      w.status = w.statusAt("ready");
    },
    (w) => w.abort.abort(),
  ]);
  const events = await run(world);
  const order = kinds(events);
  assertEquals(world.launches, 0);
  assertEquals(readyAfterBack, 1);
  const back = order.indexOf("host-back");
  assert(order.indexOf("host-lost") < back);
  assertEquals(events[order.indexOf("host-lost")], {
    kind: "host-lost",
    why: "restart",
    logPath: "/state/logs/host.log",
  });
  assertEquals(order[back + 1], "waiting");
  assertEquals(order.lastIndexOf("ready") > back + 1, true);
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a status the old host writes while it drains for a restart is not read as the new host's", async () => {
  const world = new World();
  world.host = hostRecord("live");
  followThen(world, [
    (w) =>
      w.host = hostRecord("live", { state: "stopping", stopReason: "restart" }),
    (w) =>
      w.status = w.statusAt("failed", "active", "killed at the drain deadline"),
    (w) =>
      w.host = hostRecord("stopped", {
        state: "stopped",
        stopReason: "restart",
      }),
    (w) => w.host = hostRecord("live", { pid: 8 }),
    () => {},
    (w) => w.status = w.statusAt("ready"),
    (w) => w.abort.abort(),
  ]);
  const order = kinds(await run(world));
  assert(order.lastIndexOf("ready") > order.indexOf("host-back"));
  assertEquals(world.launches, 0);
});

Deno.test("runAttachedStart: an owner restarts a detached host that died once, and exits with its log on a second death within 10 minutes", async () => {
  const world = new World();
  world.host = hostRecord("live");
  world.logTail = ["panic: out of memory"];
  world.launch = (w) => {
    w.host = hostRecord("live", { pid: 8 });
    return { kind: "listening" };
  };
  followThen(world, [
    (w) => w.host = hostRecord("stale"),
    (w) => w.status = w.statusAt("ready"),
    (w) => w.host = hostRecord("stale", { pid: 8 }),
  ]);
  const events: AttachedStartEvent[] = [];
  const error = await assertRejects(async () => {
    for await (const event of runAttachedStart(FOLDER, world.deps())) {
      events.push(event);
    }
  }, UserError);
  assertEquals(world.launches, 1);
  assertEquals(
    kinds(events).filter((kind) => kind === "host-lost").length,
    1,
  );
  assertStringIncludes(error.message, "died again within 10 minutes");
  assertStringIncludes(error.message, "panic: out of memory");
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a death another owner restarted still counts, so a second one within 10 minutes exits rather than restarting again", async () => {
  const world = new World();
  world.host = hostRecord("live");
  followThen(world, [
    (w) => w.host = hostRecord("stale"),
    (w) => w.status = w.statusAt("ready"),
    (w) => w.host = hostRecord("stale", { pid: 8 }),
  ]);
  const deps = world.deps();
  let reads = 0;
  const error = await assertRejects(async () => {
    for await (
      const _ of runAttachedStart(FOLDER, {
        ...deps,
        readHostRecord: async () => {
          const record = await deps.readHostRecord();
          // another owner's restart lands right after this owner's follow loop saw the death
          if (
            record.kind === "found" && record.liveness === "stale" &&
            reads++ === 0
          ) {
            world.host = hostRecord("live", { pid: 8 });
          }
          return record;
        },
      })
    ) {
      // drain
    }
  }, UserError);
  assertEquals(world.launches, 0);
  assertStringIncludes(error.message, "died again within 10 minutes");
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: an owner waits 30 s for a daemon-run host to come back, then exits naming swamp serve host daemon status", async () => {
  const world = new World();
  world.host = hostRecord("live", { startedBy: "daemon" });
  followThen(world, [
    (w) => w.host = hostRecord("stale", { startedBy: "daemon" }),
  ]);
  const error = await assertRejects(() => run(world), UserError);
  assertStringIncludes(error.message, "swamp serve host daemon status");
  assertEquals(world.launches, 0);
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
});

Deno.test("runAttachedStart: a daemon-run host that comes back within 30 s is followed again", async () => {
  const world = new World();
  world.host = hostRecord("live", { startedBy: "daemon" });
  followThen(world, [
    (w) => w.host = hostRecord("stale", { startedBy: "daemon" }),
    (w) => w.host = hostRecord("live", { pid: 8, startedBy: "daemon" }),
    (w) => w.status = w.statusAt("ready"),
    (w) => w.abort.abort(),
  ]);
  const events = await run(world);
  assert(kinds(events).includes("host-back"));
  assertEquals(world.launches, 0);
  assertEquals(events.at(-1)?.kind, "stopped");
});

Deno.test("runAttachedStart: Ctrl-C while an owner waits on a restarting host removes its environment file and releases its owner lock", async () => {
  const world = new World();
  world.host = hostRecord("live");
  followThen(world, [
    (w) =>
      w.host = hostRecord("live", { state: "stopping", stopReason: "restart" }),
    (w) => w.abort.abort(),
  ]);
  const events = await run(world);
  assert(kinds(events).includes("host-lost"));
  assertEquals(events.at(-1), {
    kind: "stopped",
    name: "edge-dns",
    why: "host-gone",
  });
  assertEquals(world.envFile, false);
  assertEquals(world.released, 1);
  assertEquals(world.launches, 0);
});

Deno.test("runAttachedStart: an approval the workspace waits on is told once per code, and only while it is starting", async () => {
  const world = new World();
  const approval = (userCode: string) => ({
    url: "https://club.example/device",
    userCode,
    expiresAt: "2026-11-17T10:15:00.000Z",
  });
  let ticks = 0;
  world.tick = (w) => {
    ticks++;
    if (w.current()?.wanted === "suspended") {
      w.status = w.statusAt("stopped", "suspended");
      return;
    }
    if (ticks <= 6) w.status = w.statusAt("starting");
    if (ticks === 2) w.approval = approval("CODE-1");
    if (ticks === 5) w.approval = approval("CODE-2");
    if (ticks === 7) w.status = w.statusAt("ready");
    if (ticks === 9) w.abort.abort();
  };
  const events = await run(world);
  assertEquals(events.filter((e) => e.kind === "approval"), [
    { kind: "approval", name: "edge-dns", ...approval("CODE-1") },
    { kind: "approval", name: "edge-dns", ...approval("CODE-2") },
  ]);
  assertEquals(kinds(events).includes("ready"), true);
});

Deno.test("runAttachedStart: a host.yaml that sets root: is refused before a host is started, stopped or registered with", async () => {
  const refusal = new UserError("host.yaml sets root:");
  const noHost = new World();
  noHost.host = { kind: "absent" };
  const rootHost = new World();
  rootHost.host = liveHost({ caps: [] });
  const startingRootHost = new World();
  startingRootHost.host = liveHost({ caps: [], state: "starting" });
  const olderIdleHost = upgradeWorld();
  const hostRootFolder = new World();
  hostRootFolder.rootFolder = FOLDER;
  for (
    const world of [
      noHost,
      rootHost,
      startingRootHost,
      olderIdleHost,
      hostRootFolder,
    ]
  ) {
    world.hostRootRefusal = refusal;
    assertEquals(await assertRejects(() => run(world)), refusal);
    assertEquals(world.launches, 0);
    assertEquals(world.stopRequests, []);
    assertEquals(world.imports, 0);
  }
});

Deno.test("runAttachedStart: a detached start that finds a host with root: is refused for it", async () => {
  const world = new World();
  world.host = { kind: "absent" };
  const refusal = new UserError("host.yaml sets root:");
  world.launch = (w) => {
    w.hostRootRefusal = refusal;
    return { kind: "refuse", why: "old", detail: "1.0.0" };
  };
  assertEquals(await assertRejects(() => run(world)), refusal);
  assertEquals(world.imports, 0);
});

Deno.test("runAttachedStart: a running host that takes attached repos is attached to whatever host.yaml says by now", async () => {
  const world = new World();
  world.hostRootRefusal = new UserError("host.yaml sets root:");
  hostThatStartsThenCtrlC(world);
  assert(kinds(await run(world)).includes("ready"));
});
