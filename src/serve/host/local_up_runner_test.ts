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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import type {
  DatastoreServe,
  LocalServeMark,
  ServeAuthFound,
} from "../../domain/serve/local_serve.ts";
import type { HostedWorkspaceStatus } from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import {
  type LocalRepoFacts,
  type LocalUpDeps,
  type LocalUpEvent,
  runLocalUp,
} from "./local_up_runner.ts";

const REPO = "/repos/shop";
const ROOT = "/ws/host-root";
const ADDRESS = "http://127.0.0.1:8080";
const EXPIRES = "2027-01-30T00:00:00.000Z";

class World {
  repo: LocalRepoFacts = {
    folder: REPO,
    registeredName: null,
    serverAddress: null,
    datastore: {
      type: "filesystem",
      path: "/repos/shop/.swamp",
      shared: false,
      format: 3,
    },
    lifecycles: ["shop/order"],
  };
  username: string | null = "ann";
  auth = new Map<string, ServeAuthFound>();
  rootFolder: string | null = null;
  rootOurs = true;
  signedIn = false;
  hostRuns = false;
  /** the host's status file outlives it */
  workspace: HostedWorkspace | null = null;
  status: HostedWorkspaceStatus | null = null;
  mark: LocalServeMark | null = null;
  owned = false;
  /** what each look at the lease finds, the last one for good */
  otherServes: (DatastoreServe | null)[] = [null];
  /** the serve's state once resumed */
  startsAs: HostedWorkspaceStatus["state"] = "ready";
  /** a host starts the workspaces that are wanted active by itself */
  onHostStart = () => {};
  serviceManager = false;
  lingering: boolean | null = null;
  healthy = true;
  /** how many looks a started host's root is still not answering */
  rootSlowFor = 2;
  /** how many sleeps a suspended serve takes to stop */
  stopsAfter = 0;
  clock = 0;
  reports = 0;
  changes: string[] = [];
  /** the change with this number, from 1, never happens */
  crashAt = 0;

  shared(): this {
    this.repo = {
      ...this.repo,
      datastore: {
        type: "@swamp/s3-datastore",
        path: null,
        shared: true,
        format: 3,
      },
    };
    return this;
  }

  #change(what: string): void {
    if (this.changes.length + 1 === this.crashAt) throw new Error("crash");
    this.changes.push(what);
  }

  report(state: HostedWorkspaceStatus["state"], reason: string | null = null) {
    this.status = {
      state,
      wanted: "active",
      restarts: 0,
      reason,
      updatedAt: String(++this.reports),
    };
  }

  record(): HostRecordView {
    return {
      kind: "found",
      liveness: this.hostRuns ? "live" : "stale",
      record: {
        address: ADDRESS,
        state: "listening",
        startedBy: this.serviceManager ? "daemon" : "detached",
      },
    } as unknown as HostRecordView;
  }

  deps(): LocalUpDeps {
    const serviceManager = this.serviceManager;
    const onHostStart = () => this.onHostStart();
    const startHost = () => {
      if (this.hostRuns) return false;
      this.#change("host");
      return this.hostRuns = true;
    };
    const signIn = (how: string) => {
      this.#change(how);
      this.signedIn = true;
      return Promise.resolve({
        kind: "renewed" as const,
        createdAt: "",
        expiresAt: EXPIRES,
      });
    };
    return {
      repo: () => Promise.resolve(this.repo),
      username: () => Promise.resolve(this.username),
      hostAddress: () => Promise.resolve(ADDRESS),
      root: () =>
        Promise.resolve({ folder: this.rootFolder, ours: this.rootOurs }),
      auth: (folder) => this.auth.get(folder) ?? { kind: "no-file" },
      wanted: () =>
        Promise.resolve(
          this.workspace === null
            ? { kind: "absent" }
            : { kind: "found", workspace: this.workspace },
        ),
      terminalOwns: () => Promise.resolve(this.owned),
      otherServe: () =>
        Promise.resolve(
          this.otherServes.length > 1
            ? this.otherServes.shift()!
            : this.otherServes[0],
        ),
      undo: () => {
        this.#change(
          this.mark?.installedService ? "undo with the service" : "undo",
        );
        this.mark = null;
        return Promise.resolve();
      },
      hostRecord: () => Promise.resolve(this.record()),
      hasSignIn: () => Promise.resolve(this.signedIn),
      register: () => {
        this.#change("register");
        this.repo = { ...this.repo, registeredName: "shop" };
        return Promise.resolve("shop");
      },
      writeTokenAuth: (folder) => {
        this.#change("auth");
        this.auth.set(folder, { kind: "mode", mode: "token" });
        return Promise.resolve();
      },
      prepareRoot: () => {
        assert(!this.hostRuns, "the root's data is held by its serve");
        this.rootFolder = ROOT;
        this.auth.set(ROOT, { kind: "mode", mode: "token" });
        return signIn("prepare-root");
      },
      renewSignIn: () => {
        assert(this.hostRuns && this.rootSlowFor <= 0);
        return signIn("renew");
      },
      findHost: async function* (claimService) {
        if (serviceManager) await claimService();
        if (startHost()) yield { kind: "host-started" };
        onHostStart();
        return ADDRESS;
      },
      rootAnswers: () => Promise.resolve(this.rootSlowFor-- <= 0),
      mark: () => Promise.resolve(this.mark),
      saveMark: (mark) => {
        this.#change("mark");
        this.mark = mark;
        return Promise.resolve();
      },
      resume: (_address, name) => {
        assert(this.rootSlowFor <= 0, "asked before the root answers");
        this.#change(
          this.status?.wanted === "suspended" && this.status.state !== "stopped"
            ? "resume before it stopped"
            : "resume",
        );
        this.workspace = HostedWorkspace.active(name).withFolder(REPO);
        this.report(
          this.startsAs,
          this.startsAs === "ready" ? null : "AccessDenied",
        );
        return Promise.resolve();
      },
      suspend: () => {
        this.#change("suspend");
        this.status = {
          ...this.status!,
          state: this.stopsAfter === 0 ? "stopped" : "starting",
          wanted: "suspended",
        };
        return Promise.resolve();
      },
      status: () => Promise.resolve(this.status),
      problems: () => Promise.resolve(["no grant"]),
      lingering: () => Promise.resolve(this.lingering),
      checkHealth: () =>
        this.healthy
          ? Promise.resolve()
          : Promise.reject(new Error("unhealthy")),
      sleep: (ms) => {
        this.clock += ms;
        if (this.status?.wanted === "suspended" && --this.stopsAfter === 0) {
          this.status = { ...this.status, state: "stopped" };
        }
        return Promise.resolve();
      },
      now: () => this.clock,
    };
  }

  async up(): Promise<LocalUpEvent> {
    let last: LocalUpEvent | undefined;
    for await (const event of runLocalUp(this.deps())) last = event;
    return last!;
  }

  async refused(text: string): Promise<void> {
    await assertRejects(() => this.up(), Error, text);
    assertEquals(this.changes, [], "a refusal comes before any change");
  }
}

const ANN: DatastoreServe = {
  holder: "ann@laptop-1",
  pid: 4121,
  onThisComputer: false,
  address: null,
};

const UP = {
  kind: "up",
  name: "shop",
  folder: REPO,
  address: `${ADDRESS}/w/shop`,
  installedService: false,
  hostLasts: "until-restart",
  signInExpiresAt: EXPIRES,
  problems: ["no grant"],
} as const;

Deno.test("runLocalUp: sets up a new repo, and a second run only renews", async () => {
  const world = new World();
  assertEquals(await world.up(), { ...UP, alreadyRunning: false });
  assertEquals(world.changes, [
    "register",
    "auth",
    "prepare-root",
    "host",
    "mark",
    "resume",
  ]);
  world.changes = [];
  assertEquals(await world.up(), { ...UP, alreadyRunning: true });
  assertEquals(world.changes, ["renew", "mark"]);
});

Deno.test("runLocalUp: says how long the host lasts, also on a second run", async () => {
  const world = new World();
  world.serviceManager = true;
  world.lingering = false;
  for (const alreadyRunning of [false, true]) {
    assertEquals(await world.up(), {
      ...UP,
      alreadyRunning,
      installedService: true,
      hostLasts: "while-signed-in",
    });
  }
});

Deno.test("runLocalUp: a run cut short at any change is finished by the next", async () => {
  for (let at = 1; at <= 6; at++) {
    const world = new World();
    world.crashAt = at;
    await assertRejects(() => world.up(), Error, "crash");
    world.crashAt = 0;
    const event = await world.up();
    assertEquals(event.kind, "up", `cut at change ${at}`);
    assertEquals(world.mark?.folder, REPO);
  }
});

Deno.test("runLocalUp: refuses what it must not touch, before any change", async () => {
  const cases: [string, (world: World) => void][] = [
    ["serverAddress", (w) => {
      w.repo = { ...w.repo, serverAddress: "https://team" };
    }],
    ["type: @swamp/s3-datastore", (w) => {
      w.repo = {
        ...w.repo,
        datastore: {
          type: "@swamp/s3-datastore",
          path: null,
          shared: true,
          format: 2,
        },
      };
    }],
    ["has a lifecycle", (w) => {
      w.repo = { ...w.repo, lifecycles: [] };
    }],
    ["swamp auth login", (w) => {
      w.username = null;
    }],
    ["host's own root", (w) => {
      w.rootFolder = REPO;
    }],
    ["already runs on this repo", (w) => {
      w.otherServes = [{ ...ANN, onThisComputer: true }];
    }],
    ["already runs on this datastore: ann@laptop-1, pid 4121", (w) => {
      w.shared();
      w.otherServes = [ANN];
    }],
    ["The sign-in of this repo is off", (w) => {
      w.auth.set(REPO, { kind: "mode", mode: "none" });
    }],
    ["The sign-in of this repo is off", (w) => {
      w.auth.set(REPO, { kind: "no-mode" });
    }],
    ["cannot be read: bad", (w) => {
      w.auth.set(REPO, { kind: "unreadable", reason: "bad" });
    }],
    ["The sign-in of the serve host's root is off", (w) => {
      w.rootFolder = ROOT;
      w.rootOurs = false;
    }],
    ["swamp auth server-login", (w) => {
      w.rootFolder = ROOT;
      w.rootOurs = false;
      w.auth.set(ROOT, { kind: "mode", mode: "oauth" });
    }],
    ["--via-host serves this workspace", (w) => {
      w.hostRuns = true;
      w.owned = true;
      w.repo = { ...w.repo, registeredName: "shop" };
      w.workspace = HostedWorkspace.active("shop").attach(REPO, new Date(0));
    }],
    // its serve runs with sign-in off, and a new file would not change that until it restarts
    ["The sign-in of this repo is off", (w) => {
      w.hostRuns = true;
      w.rootFolder = ROOT;
      w.auth.set(ROOT, { kind: "mode", mode: "token" });
      w.repo = { ...w.repo, registeredName: "shop" };
      w.workspace = HostedWorkspace.active("shop").withFolder(REPO);
    }],
  ];
  for (const [text, set] of cases) {
    const world = new World();
    set(world);
    await world.refused(text);
  }
});

Deno.test("runLocalUp: another root's own sign-in is used and never renewed", async () => {
  const world = new World();
  world.rootFolder = ROOT;
  world.rootOurs = false;
  world.hostRuns = true;
  world.signedIn = true;
  world.auth.set(ROOT, { kind: "mode", mode: "oauth" });
  world.auth.set(REPO, { kind: "mode", mode: "oauth" });
  world.username = null;
  assertEquals(await world.up(), {
    ...UP,
    alreadyRunning: false,
    signInExpiresAt: null,
  });
  assertEquals(world.changes, ["register", "mark", "resume"]);
});

Deno.test("runLocalUp: says why a serve did not start, and never calls an unhealthy one up", async () => {
  const failed = new World();
  const deps = failed.deps();
  await assertRejects(
    async () => {
      const events = runLocalUp({
        ...deps,
        resume: async (address, name) => {
          await deps.resume(address, name);
          failed.report("failed", "port in use");
        },
      });
      for await (const _ of events);
    },
    Error,
    "port in use",
  );
  const unhealthy = new World();
  unhealthy.healthy = false;
  await assertRejects(() => unhealthy.up(), Error, "unhealthy");
});

Deno.test("runLocalUp: serves a repo on a shared datastore in format 3", async () => {
  const world = new World().shared();
  assertEquals(await world.up(), { ...UP, alreadyRunning: false });
});

Deno.test("runLocalUp: a first failed start on a shared datastore is undone, with its reason and where a sign-in goes", async () => {
  for (const state of ["backoff", "failed"] as const) {
    const world = new World().shared();
    world.startsAs = state;
    const error = await assertRejects(() => world.up(), Error, "AccessDenied");
    assertStringIncludes(error.message, `${REPO}/.swamp/serve.env`);
    assertStringIncludes(error.message, "The repo is not served.");
    assertEquals(world.changes.slice(-2), ["resume", "undo"]);
    assert(world.clock < 10_000, "it does not wait for the host's retries");
  }
});

Deno.test("runLocalUp: another serve that takes the datastore meanwhile is named, and the start undone", async () => {
  const beaten = new World().shared();
  beaten.startsAs = "backoff";
  beaten.otherServes = [null, { ...ANN, onThisComputer: true }];
  // one with an address is followed, so this start never ends by itself
  const following = new World().shared();
  following.startsAs = "starting";
  following.otherServes = [null, ANN];
  for (const world of [beaten, following]) {
    const error = await assertRejects(() => world.up(), Error, "ann@laptop-1");
    assertEquals(error.message.includes("serve.env"), false);
    assertEquals(world.changes.at(-1), "undo");
    assert(world.clock < 10_000);
  }
});

Deno.test("runLocalUp: its own serve's lease is not taken for another's while it starts", async () => {
  const world = new World().shared();
  world.startsAs = "starting";
  world.otherServes = [null, { ...ANN, onThisComputer: true }];
  await assertRejects(() => world.up(), Error, "was not ready after 120 s");
  assertEquals(world.changes.includes("undo"), false);
});

Deno.test("runLocalUp: a serve that fails again and again on a shared datastore is started afresh, as its hint says to", async () => {
  const world = new World().shared();
  await world.up();
  world.report("backoff", "AccessDenied");
  world.changes = [];
  assertEquals((await world.up()).kind, "up");
  const retried = ["renew", "mark", "suspend", "resume"];
  assertEquals(world.changes, retried);

  world.report("backoff", "AccessDenied");
  world.startsAs = "backoff";
  world.changes = [];
  const error = await assertRejects(() => world.up(), Error, "serve.env");
  assertEquals(world.changes, [...retried, "undo"]);
  assertEquals(error.message.includes("Nothing was changed"), false);
});

Deno.test("runLocalUp: starts a retrying serve only once it has stopped, and never leaves it suspended", async () => {
  const world = new World().shared();
  await world.up();
  world.report("backoff", "AccessDenied");
  world.changes = [];
  world.stopsAfter = 3;
  assertEquals((await world.up()).kind, "up");
  assertEquals(world.changes, ["renew", "mark", "suspend", "resume"]);

  world.report("backoff", "AccessDenied");
  world.changes = [];
  world.stopsAfter = Infinity;
  await assertRejects(() => world.up(), Error, "still finishing its work");
  assertEquals(world.changes.slice(2), ["suspend", "resume before it stopped"]);
  assertEquals(world.status?.wanted, "active");
});

Deno.test("runLocalUp: a retrying serve that gets ready meanwhile is not stopped", async () => {
  const world = new World().shared();
  await world.up();
  world.report("backoff", "AccessDenied");
  world.changes = [];
  const deps = world.deps();
  const events = await Array.fromAsync(runLocalUp({
    ...deps,
    renewSignIn: (address, username) => {
      world.report("ready");
      return deps.renewSignIn(address, username);
    },
  }));
  assertEquals(events.at(-1)?.kind, "up");
  assertEquals(world.changes, ["renew", "mark"]);
});

Deno.test("runLocalUp: a serve that waits for another one keeps its place", async () => {
  const world = new World().shared();
  await world.up();
  world.otherServes = [ANN];
  for (const state of ["backoff", "failed"] as const) {
    world.report(state, "busy");
    world.changes = [];
    const error = await assertRejects(
      () => world.up(),
      Error,
      "ann@laptop-1, pid 4121",
    );
    assertEquals(world.changes, []);
    assertEquals(
      error.message.includes("goes on once that one has stopped"),
      state === "backoff",
    );
    assertEquals(
      error.message.includes("has stopped, run swamp serve local up again"),
      state === "failed",
    );
  }
});

Deno.test("runLocalUp: a serve that ran before this up and fails while up waits is left to its host", async () => {
  const world = new World().shared();
  await world.up();
  world.report("starting");
  world.changes = [];
  const deps = world.deps();
  const error = await assertRejects(
    async () => {
      const events = runLocalUp({
        ...deps,
        sleep: (ms) => {
          world.report("backoff", "AccessDenied");
          return deps.sleep(ms);
        },
      });
      for await (const _ of events);
    },
    Error,
    "the serve host keeps trying",
  );
  assertStringIncludes(error.message, "AccessDenied");
  assertEquals(world.changes, ["renew", "mark"]);
});

Deno.test("runLocalUp: a serve the host gave up on is not left retrying when its new start fails", async () => {
  const world = new World().shared();
  await world.up();
  world.changes = [];
  world.report("failed", "crashed");
  world.startsAs = "backoff";
  await assertRejects(() => world.up(), Error, "The repo is not served.");
  assertEquals(world.changes, ["renew", "mark", "resume", "undo"]);
});

Deno.test("runLocalUp: an undo finds this repo's claim on the login service, from this up or an earlier one", async () => {
  for (
    const [earlier, installs, undo] of [
      [false, false, "undo"],
      [false, true, "undo with the service"],
      // no later up claims a service that is there already
      [true, false, "undo with the service"],
    ] as const
  ) {
    const world = new World().shared();
    world.startsAs = "backoff";
    world.serviceManager = installs;
    if (earlier) {
      world.mark = { name: "shop", folder: REPO, installedService: true };
    }
    await assertRejects(() => world.up(), Error, "AccessDenied");
    assertEquals(world.changes.at(-1), undo);
  }
});

Deno.test("runLocalUp: a serve that its host brought up before the resume is ready", async () => {
  const world = new World();
  await world.up();
  // the host was killed, and its files still say ready
  world.hostRuns = false;
  world.rootSlowFor = 2;
  world.onHostStart = () => world.report("ready");
  const deps = world.deps();
  const events = await Array.fromAsync(
    // a serve that runs is not started again, and no status is written
    runLocalUp({ ...deps, resume: () => Promise.resolve() }),
  );
  assertEquals(events.at(-1)?.kind, "up");
  assertEquals(world.clock < 10_000, true);
});

Deno.test("runLocalUp: starts a serve again that the host gave up on", async () => {
  const world = new World();
  await world.up();
  world.changes = [];
  world.report("failed", "crashed");
  assertEquals((await world.up()).kind, "up");
  assertEquals(world.changes, ["renew", "mark", "resume"]);
});

Deno.test("runLocalUp: an undo that fails is told, and the cause still comes first", async () => {
  const world = new World().shared();
  world.startsAs = "backoff";
  const error = await assertRejects(
    async () => {
      const events = runLocalUp({
        ...world.deps(),
        undo: () => Promise.reject(new Error("host gone")),
      });
      for await (const _ of events);
    },
    Error,
    "AccessDenied",
  );
  assertStringIncludes(error.message, "host gone");
  assertStringIncludes(error.message, "Run swamp serve local down.");
});

Deno.test("runLocalUp: a ready status left by a dead host is not believed", async () => {
  const world = new World();
  const deps = world.deps();
  await assertRejects(
    async () => {
      const events = runLocalUp({
        ...deps,
        resume: async (address, name) => {
          await deps.resume(address, name);
          world.hostRuns = false;
        },
      });
      for await (const _ of events);
    },
    Error,
    "was not ready after 120 s",
  );
});

Deno.test("runLocalUp: a root that never answers is named, not asked", async () => {
  const world = new World();
  world.rootSlowFor = Infinity;
  await assertRejects(() => world.up(), Error, "did not answer after 120 s");
});

Deno.test("runLocalUp: a crash while the login service is installed still leaves it claimed", async () => {
  const world = new World();
  world.serviceManager = true;
  world.crashAt = 5;
  await assertRejects(() => world.up(), Error, "crash");
  assertEquals(world.mark?.installedService, true);
  world.crashAt = 0;
  world.serviceManager = false;
  assertEquals(await world.up(), {
    ...UP,
    alreadyRunning: false,
    installedService: true,
    hostLasts: null,
  });
});
