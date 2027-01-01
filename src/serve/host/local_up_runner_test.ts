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
import type { HostRecordView } from "../../domain/serve/attached_start.ts";
import { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import type {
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
  servedElsewhere = false;
  serviceManager = false;
  lingering: boolean | null = null;
  healthy = true;
  /** how many looks a started host's root is still not answering */
  rootSlowFor = 2;
  clock = 0;
  changes: string[] = [];
  /** the change with this number, from 1, never happens */
  crashAt = 0;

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
      updatedAt: "",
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
      servedElsewhere: () => Promise.resolve(this.servedElsewhere),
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
        this.#change("resume");
        this.workspace = HostedWorkspace.active(name).withFolder(REPO);
        this.report("ready");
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
        datastore: { type: "@swamp/s3-datastore", path: null, shared: true },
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
    ["Another swamp serve", (w) => {
      w.servedElsewhere = true;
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
