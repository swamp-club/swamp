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
import { waitFor } from "@swamp-club/swamp-testing";
import {
  ROOT_SERVE,
  workspaceServe,
} from "../../domain/serve/managed_serve.ts";
import {
  type HostedWorkspaceFacts,
  type HostedWorkspaceStatus,
  readHostedWorkspaceApproval,
  readHostedWorkspaceFacts,
  readHostedWorkspaceRepo,
  readHostedWorkspaceRetryAt,
  readHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import { createStatusWriter } from "./status_writer.ts";
import type { ServeRepoReport, ServeStatus } from "./supervisor.ts";
import { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";

const NOW = new Date("2026-11-17T10:00:00.000Z");

function status(extra: Partial<ServeStatus> = {}): ServeStatus {
  return {
    id: workspaceServe("edge-dns"),
    wanted: "running",
    observed: "starting",
    port: null,
    authMode: null,
    repo: null,
    refusal: null,
    crashCount: 0,
    restarts: 0,
    lastExit: null,
    lastExitAt: null,
    readyAt: null,
    retryAt: null,
    grant: null,
    ...extra,
  };
}

/** a write that waits until the test lets it finish */
class GatedWrites {
  readonly written: { name: string; status: HostedWorkspaceStatus }[] = [];
  readonly #gates: (() => void)[] = [];
  failNext = false;

  write = (name: string, status: HostedWorkspaceStatus): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#gates.push(() => {
      if (this.failNext) {
        this.failNext = false;
        resolve(Promise.reject(new Error("disk full")));
        return;
      }
      this.written.push({ name, status });
      resolve();
    });
    return promise;
  };

  get waiting(): number {
    return this.#gates.length;
  }

  release(): void {
    this.#gates.shift()?.();
  }
}

Deno.test("createStatusWriter: writes the state, the wanted word of the file and restarts", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    now: () => NOW,
    write: writes.write,
  });
  writer.report(status({ observed: "ready", restarts: 2 }));
  writes.release();
  await writer.drain();
  assertEquals(writes.written, [{
    name: "edge-dns",
    status: {
      state: "ready",
      wanted: "active",
      restarts: 2,
      reason: null,
      updatedAt: NOW.toISOString(),
    },
  }]);
});

Deno.test("createStatusWriter: the root has no status file", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
  });
  writer.report(status({ id: ROOT_SERVE }));
  await writer.drain();
  assertEquals(writes.waiting, 0);
});

Deno.test("createStatusWriter: a burst during a write coalesces into the last status", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
  });
  writer.report(status({ observed: "starting" }));
  writer.report(status({ observed: "ready" }));
  writer.report(status({ observed: "backoff" }));
  assertEquals(writes.waiting, 1, "one write in flight");
  writes.release();
  await waitFor(() => writes.waiting === 1, "the second write");
  writes.release();
  await writer.drain();
  assertEquals(writes.written.map((w) => w.status.state), [
    "starting",
    "backoff",
  ]);
});

Deno.test("createStatusWriter: the reason is the wanted file problem, then the refusal, then the exit", async () => {
  const written: HostedWorkspaceStatus[] = [];
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: (_name, status) => {
      written.push(status);
      return Promise.resolve();
    },
  });
  const reasons: (string | null)[] = [];
  const settle = async () => {
    await writer.drain();
    reasons.push(written.at(-1)!.reason);
  };
  writer.report(status({
    observed: "failed",
    lastExit: { code: 1, stderrTail: ["boom", "bang"] },
  }));
  await settle();
  writer.report(status({
    observed: "failed",
    lastExit: { code: 1, stderrTail: [] },
    refusal: { cause: "auth_none", reason: "auth mode none off loopback" },
  }));
  await settle();
  writer.setProblem("edge-dns", {
    cause: null,
    reason: "The wanted file cannot be read",
  });
  await settle();
  writer.setProblem("edge-dns", null);
  writer.report(status({
    observed: "backoff",
    lastExit: { code: 3, stderrTail: [] },
  }));
  await settle();
  writer.report(status({ observed: "stopped", wanted: "suspended" }));
  await settle();
  assertEquals(reasons, [
    "boom\nbang",
    "auth mode none off loopback",
    "The wanted file cannot be read",
    "The serve exited with code 3.",
    null,
  ]);
});

Deno.test("createStatusWriter: a failed write is tried again with no new status, so a failed serve is not left reading ready", async () => {
  let failures = 2;
  const written: string[] = [];
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    retryMs: 1,
    write: (_name, s) => {
      if (failures-- > 0) return Promise.reject(new Error("disk full"));
      written.push(s.state);
      return Promise.resolve();
    },
  });
  writer.report(status({ observed: "failed" }));
  await writer.drain();
  assertEquals(written, ["failed"]);
});

Deno.test("createStatusWriter: forget ends a retry wait at once", async () => {
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    retryMs: 3_600_000,
    write: () => Promise.reject(new Error("disk full")),
  });
  writer.report(status({ observed: "ready" }));
  await Promise.resolve();
  await writer.forget("edge-dns");
  await writer.drain();
});

Deno.test("createStatusWriter: after markShutDown a failed write is not tried again, so shutdown ends", async () => {
  let attempts = 0;
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    retryMs: 3_600_000,
    write: () => {
      attempts++;
      return Promise.reject(new Error("disk full"));
    },
  });
  writer.report(status({ observed: "ready" }));
  await Promise.resolve();
  writer.markShutDown();
  await writer.drain();
  assertEquals(attempts, 2, "the first try, then one stopped status");
});

Deno.test("createStatusWriter: forget waits for the write in flight and drops every later status until track", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
  });
  writer.report(status({ observed: "ready" }));
  writer.report(status({ observed: "stopped", wanted: "deleted" }));
  let forgotten = false;
  const forgetting = writer.forget("edge-dns").then(() => forgotten = true);
  await Promise.resolve();
  assertEquals(forgotten, false, "the write in flight has not landed");
  writes.release();
  await forgetting;
  writer.report(status({ observed: "stopped", wanted: "deleted" }));
  writer.setProblem("edge-dns", { cause: null, reason: "unreadable" });
  await writer.drain();
  assertEquals(writes.waiting, 0, "nothing is written after forget");
  assertEquals(writes.written.map((w) => w.status.state), ["ready"]);

  writer.track("edge-dns");
  writer.report(status({ observed: "starting" }));
  writes.release();
  await writer.drain();
  assertEquals(writes.written.at(-1)?.status.state, "starting");
});

Deno.test("createStatusWriter: markShutDown rewrites every file as stopped, a failed serve included", async () => {
  const written: { name: string; status: HostedWorkspaceStatus }[] = [];
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: (name, status) => {
      written.push({ name, status });
      return Promise.resolve();
    },
  });
  writer.report(status({ observed: "ready", restarts: 1 }));
  writer.report(status({
    id: workspaceServe("broken"),
    observed: "failed",
    lastExit: { code: 1, stderrTail: ["boom"] },
  }));
  writer.report(status({ id: workspaceServe("gone"), observed: "stopped" }));
  await writer.drain();
  await writer.forget("gone");
  written.length = 0;

  writer.markShutDown();
  writer.report(status({
    observed: "backoff",
    restarts: 1,
    lastExit: { code: 0, stderrTail: [] },
  }));
  await writer.drain();
  const last = new Map(written.map((w) => [w.name, w.status]));
  assertEquals([...last.keys()].sort(), ["broken", "edge-dns"]);
  assertEquals(last.get("edge-dns")?.state, "stopped");
  assertEquals(last.get("edge-dns")?.reason, null);
  assertEquals(last.get("edge-dns")?.restarts, 1);
  assertEquals(last.get("broken")?.state, "stopped");
});

Deno.test("createStatusWriter: a status reported at any moment around the end of a write is written", async () => {
  for (let delay = 0; delay < 12; delay++) {
    const written: string[] = [];
    const writer = createStatusWriter({
      workspacesDir: "/unused",
      write: (_name, s) => {
        written.push(s.state);
        return Promise.resolve();
      },
    });
    writer.report(status({ observed: "backoff" }));
    for (let tick = 0; tick < delay; tick++) await Promise.resolve();
    writer.report(status({ observed: "failed" }));
    await writer.drain();
    assertEquals(
      written.at(-1),
      "failed",
      `reported after ${delay} microtasks`,
    );
  }
});

Deno.test("createStatusWriter: forget during a write that then fails does not wait out a retry", async () => {
  const { promise: failing, reject } = Promise.withResolvers<void>();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    retryMs: 3_600_000,
    write: () => failing,
  });
  writer.report(status({ observed: "ready" }));
  const forgetting = writer.forget("edge-dns");
  reject(new Error("disk full"));
  await forgetting;
  await writer.drain();
});

function named(name: string, extra: Partial<ServeStatus> = {}): ServeStatus {
  return status({ id: workspaceServe(name), ...extra });
}

Deno.test("createStatusWriter: no more writes than maxConcurrentWrites are in flight, and every workspace is written", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
    maxConcurrentWrites: 3,
  });
  const names = Array.from({ length: 10 }, (_, i) => `ws${i}`);
  for (const name of names) writer.report(named(name, { observed: "stopped" }));
  assertEquals(writes.waiting, 3);
  let peak = writes.waiting;
  while (writes.written.length < names.length) {
    writes.release();
    await waitFor(
      () =>
        writes.written.length === names.length ||
        writes.waiting === Math.min(3, names.length - writes.written.length),
      "the next queued write",
    );
    peak = Math.max(peak, writes.waiting);
  }
  await writer.drain();
  assertEquals(peak, 3);
  assertEquals(writes.written.map((w) => w.name), names);
});

Deno.test("createStatusWriter: statuses reported while queued coalesce into one write of the last", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
    maxConcurrentWrites: 1,
  });
  writer.report(named("first"));
  writer.report(named("queued", { observed: "starting" }));
  writer.report(named("queued", { observed: "ready" }));
  writes.release();
  await waitFor(() => writes.waiting === 1, "the queued write");
  writes.release();
  await writer.drain();
  assertEquals(
    writes.written.map((w) => [w.name, w.status.state]),
    [["first", "starting"], ["queued", "ready"]],
  );
});

Deno.test("createStatusWriter: forget takes a queued workspace out at once, and track writes it again", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
    maxConcurrentWrites: 1,
  });
  writer.report(named("holding"));
  writer.report(named("queued"));
  // returns while the only permit is still held, so it never waited behind the queue
  await writer.forget("queued");
  assertEquals(writes.waiting, 1);
  writes.release();
  await writer.drain();
  assertEquals(writes.written.map((w) => w.name), ["holding"]);

  writer.track("queued");
  writer.report(named("queued", { observed: "ready" }));
  writes.release();
  await writer.drain();
  assertEquals(
    writes.written.map((w) => [w.name, w.status.state]),
    [["holding", "starting"], ["queued", "ready"]],
  );
});

Deno.test("createStatusWriter: a failed write waiting to retry holds no permit", async () => {
  const writes = new GatedWrites();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: writes.write,
    maxConcurrentWrites: 1,
    retryMs: 60_000,
  });
  writer.report(named("failing"));
  writer.report(named("next"));
  writes.failNext = true;
  writes.release();
  await waitFor(() => writes.waiting === 1, "the next workspace's write");
  writes.release();
  await waitFor(() => writes.written.length === 1, "the next write lands");
  assertEquals(writes.written.map((w) => w.name), ["next"]);
  // ends the retry wait so the test leaves no timer
  await writer.forget("failing");
  await writer.drain();
});

Deno.test("createStatusWriter: markShutDown rewrites every file as stopped with more workspaces than the cap", async () => {
  const written = new Map<string, string>();
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: (name, status) => {
      written.set(name, status.state);
      return Promise.resolve();
    },
    maxConcurrentWrites: 2,
  });
  const names = Array.from({ length: 7 }, (_, i) => `ws${i}`);
  for (const name of names) writer.report(named(name, { observed: "ready" }));
  await writer.drain();
  writer.markShutDown();
  await writer.drain();
  assertEquals([...written.keys()], names);
  assertEquals(new Set(written.values()), new Set(["stopped"]));
});

const RETRY_AT_MS = NOW.getTime() + 8_000;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

async function retryAtRead(dir: string): Promise<string | null> {
  const read = await readHostedWorkspaceStatus(dir, "edge-dns");
  assert(read.kind === "found");
  return await readHostedWorkspaceRetryAt(dir, "edge-dns", read.status);
}

Deno.test("createStatusWriter: hands the write a retry time only in backoff and never after shutdown", async () => {
  const retries: (string | null)[] = [];
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: (_name, _status, retryAt) => {
      retries.push(retryAt);
      return Promise.resolve();
    },
  });
  const settle = async (next: ServeStatus) => {
    writer.report(next);
    await writer.drain();
  };
  await settle(status({ observed: "backoff", retryAt: RETRY_AT_MS }));
  await settle(status({ observed: "starting", restarts: 1 }));
  await settle(status({
    observed: "backoff",
    restarts: 1,
    retryAt: RETRY_AT_MS,
  }));
  writer.markShutDown();
  await writer.drain();
  assertEquals(retries, [
    new Date(RETRY_AT_MS).toISOString(),
    null,
    new Date(RETRY_AT_MS).toISOString(),
    null,
  ]);
});

Deno.test("createStatusWriter: with consoleFiles, a backoff's time reads back until a later status replaces it", async () => {
  await withTempDir(async (dir) => {
    let tick = 0;
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => new Date(NOW.getTime() + tick++),
    });
    writer.report(status({ observed: "backoff", retryAt: RETRY_AT_MS }));
    await writer.drain();
    assertEquals(await retryAtRead(dir), new Date(RETRY_AT_MS).toISOString());

    writer.report(status({ observed: "starting", restarts: 1 }));
    await writer.drain();
    assertEquals(await retryAtRead(dir), null);
    assert(
      (await Deno.lstat(join(dir, "edge-dns.retry.yaml"))).isFile,
      "the earlier retry file is left, and reads as null",
    );
  });
});

Deno.test("createStatusWriter: a status write that fails after its retry file is written pairs again on the next try", async () => {
  await withTempDir(async (dir) => {
    let tick = 0;
    const statusPath = join(dir, "edge-dns.status.yaml");
    // a folder in its place makes the status file's rename fail
    await Deno.mkdir(statusPath);
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      retryMs: 1,
      now: () => new Date(NOW.getTime() + tick++),
    });
    writer.report(status({ observed: "backoff", retryAt: RETRY_AT_MS }));
    await waitFor(() => tick >= 2, "a write to fail and be tried again");
    await Deno.remove(statusPath);
    await writer.drain();
    assertEquals(await retryAtRead(dir), new Date(RETRY_AT_MS).toISOString());
  });
});

Deno.test("createStatusWriter: without consoleFiles neither a retry, a facts nor a repo file is written", async () => {
  await withTempDir(async (dir) => {
    const writer = createStatusWriter({ workspacesDir: dir, now: () => NOW });
    writer.report(status({
      observed: "backoff",
      retryAt: RETRY_AT_MS,
      authMode: "token",
      repo: repoReport("1", NOW.getTime()),
    }));
    await writer.drain();
    assertEquals(
      [...Deno.readDirSync(dir)].map((entry) => entry.name),
      ["edge-dns.status.yaml"],
    );
    assertEquals(await retryAtRead(dir), null);
  });
});

Deno.test("createStatusWriter: a retry file that cannot be written still lets the status through", async () => {
  await withTempDir(async (dir) => {
    // a folder in its place makes the retry file's rename fail
    await Deno.mkdir(join(dir, "edge-dns.retry.yaml"));
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => NOW,
    });
    writer.report(status({ observed: "backoff", retryAt: RETRY_AT_MS }));
    await writer.drain();
    const read = await readHostedWorkspaceStatus(dir, "edge-dns");
    assert(read.kind === "found");
    assertEquals(read.status.state, "backoff");
    assertEquals(await retryAtRead(dir), null);
  });
});

Deno.test("createStatusWriter: writes in the same millisecond carry strictly later times", async () => {
  const times: string[] = [];
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    now: () => NOW,
    write: (_name, status) => {
      times.push(status.updatedAt);
      return Promise.resolve();
    },
  });
  for (const observed of ["backoff", "starting", "backoff"] as const) {
    writer.report(status({ observed, retryAt: RETRY_AT_MS }));
    await writer.drain();
  }
  assertEquals(times, [
    NOW.toISOString(),
    new Date(NOW.getTime() + 1).toISOString(),
    new Date(NOW.getTime() + 2).toISOString(),
  ]);
});

async function factsRead(dir: string): Promise<HostedWorkspaceFacts | null> {
  const read = await readHostedWorkspaceStatus(dir, "edge-dns");
  assert(read.kind === "found");
  return await readHostedWorkspaceFacts(dir, "edge-dns", read.status);
}

Deno.test("createStatusWriter: with consoleFiles, the facts read back with the status they were written for", async () => {
  await withTempDir(async (dir) => {
    let tick = 0;
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => new Date(NOW.getTime() + tick++),
    });
    const readyAt = NOW.getTime() - 60_000;
    const exited = {
      lastExit: { code: 1, stderrTail: ["cannot open /srv/secret"] },
      lastExitAt: NOW.getTime() - 90_000,
    };
    const lastExit = { code: 1, at: new Date(exited.lastExitAt).toISOString() };
    writer.report(status({
      observed: "ready",
      authMode: "token",
      readyAt,
      ...exited,
    }));
    await writer.drain();
    assertEquals(await factsRead(dir), {
      authMode: "token",
      upSince: new Date(readyAt).toISOString(),
      lastExit,
      refusal: null,
    });
    const text = await Deno.readTextFile(join(dir, "edge-dns.facts.yaml"));
    assert(!text.includes("secret"), "stderr stays out of it");

    writer.report(status({
      observed: "stopped",
      authMode: "none",
      refusal: { cause: "auth_none", reason: "host.yaml is at /etc/swamp" },
      ...exited,
    }));
    await writer.drain();
    const refused = { authMode: "none", upSince: null, lastExit } as const;
    assertEquals(await factsRead(dir), { ...refused, refusal: "auth_none" });

    writer.setProblem("edge-dns", { cause: "not_a_repo", reason: "gone" });
    await writer.drain();
    assertEquals(await factsRead(dir), { ...refused, refusal: "not_a_repo" });

    writer.setProblem("edge-dns", { cause: null, reason: "unreadable" });
    await writer.drain();
    assertEquals(
      await factsRead(dir),
      { ...refused, refusal: null },
      "the reason shown is the problem's, so the refusal's cause is not",
    );
  });
});

Deno.test("createStatusWriter: with nothing to say no facts file is written, and one left from before does not speak for a later status", async () => {
  await withTempDir(async (dir) => {
    let tick = 0;
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => new Date(NOW.getTime() + tick++),
    });
    writer.report(status());
    await writer.drain();
    assertEquals(
      [...Deno.readDirSync(dir)].map((entry) => entry.name),
      ["edge-dns.status.yaml"],
    );
    writer.report(status({ observed: "ready", authMode: "oauth" }));
    await writer.drain();
    assertEquals((await factsRead(dir))?.authMode, "oauth");
    writer.report(status());
    await writer.drain();
    assertEquals(await factsRead(dir), null);
  });
});

Deno.test("createStatusWriter: a facts file that cannot be written still lets the status through", async () => {
  await withTempDir(async (dir) => {
    // a folder in its place makes the facts file's rename fail
    await Deno.mkdir(join(dir, "edge-dns.facts.yaml"));
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => NOW,
    });
    writer.report(status({ observed: "ready", authMode: "token" }));
    await writer.drain();
    const read = await readHostedWorkspaceStatus(dir, "edge-dns");
    assert(read.kind === "found");
    assertEquals(read.status.state, "ready");
    assertEquals(await factsRead(dir), null);
  });
});

Deno.test("createStatusWriter: a host that shut down says no serve is up, and keeps the last mode and exit", async () => {
  const written: (HostedWorkspaceFacts | null)[] = [];
  const writer = createStatusWriter({
    workspacesDir: "/unused",
    write: (_name, _status, _retryAt, facts) => {
      written.push(facts);
      return Promise.resolve();
    },
  });
  writer.report(status({
    observed: "ready",
    authMode: "token",
    readyAt: NOW.getTime(),
    lastExit: { code: 0, stderrTail: [] },
    lastExitAt: NOW.getTime(),
  }));
  await writer.drain();
  writer.markShutDown();
  await writer.drain();
  assertEquals(written.at(-1), {
    authMode: "token",
    upSince: null,
    lastExit: { code: 0, at: NOW.toISOString() },
    refusal: null,
  });
});

const REPO_DIR = "/repos/edge-dns";
const REPO_FILE = "edge-dns.repo.yaml";

function repoReport(version: string, at: number): ServeRepoReport {
  const facts = HostedRepoFacts.parse({
    deploymentMode: "local",
    datastoreKind: "filesystem",
    datastoreFormat: "v2",
    vaultKinds: [],
    extensions: [{ name: "@swamp/git", version }],
    extensionsTotal: 1,
  });
  assert(facts !== null);
  return { facts, repoDir: REPO_DIR, at };
}

Deno.test("createStatusWriter: with consoleFiles, a repo report is written once, read back for its folder, and written again after track", async () => {
  await withTempDir(async (dir) => {
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => NOW,
    });
    const versionRead = async () =>
      (await readHostedWorkspaceRepo(dir, "edge-dns", REPO_DIR))?.facts
        .toJSON().extensions[0].version ?? null;
    const repo = repoReport("1", NOW.getTime());
    writer.report(status({ observed: "ready", repo }));
    await writer.drain();
    assertEquals(
      (await readHostedWorkspaceRepo(dir, "edge-dns", REPO_DIR))?.reportedAt,
      NOW.toISOString(),
    );

    // a second write would bring the file back
    await Deno.remove(join(dir, REPO_FILE));
    writer.report(status({ observed: "stopped", repo }));
    await writer.drain();
    assertEquals(await versionRead(), null);

    writer.report(status({ repo: repoReport("2", NOW.getTime() + 1) }));
    await writer.drain();
    assertEquals(await versionRead(), "2");

    await writer.forget("edge-dns");
    await Deno.remove(join(dir, REPO_FILE));
    writer.track("edge-dns");
    writer.report(status({ repo }));
    await writer.drain();
    assertEquals(await versionRead(), "1");
  });
});

Deno.test("createStatusWriter: a repo file that cannot be written lets the status through and is tried with the next one", async () => {
  await withTempDir(async (dir) => {
    // a folder in its place makes the file's rename fail
    await Deno.mkdir(join(dir, REPO_FILE));
    const writer = createStatusWriter({
      workspacesDir: dir,
      consoleFiles: true,
      now: () => NOW,
    });
    const repo = repoReport("1", NOW.getTime());
    writer.report(status({ observed: "ready", repo }));
    await writer.drain();
    const read = await readHostedWorkspaceStatus(dir, "edge-dns");
    assert(read.kind === "found");
    assertEquals(read.status.state, "ready");
    await Deno.remove(join(dir, REPO_FILE));
    writer.report(status({ observed: "stopped", repo }));
    await writer.drain();
    assert(await readHostedWorkspaceRepo(dir, "edge-dns", REPO_DIR) !== null);
  });
});

const GRANT = {
  url: "https://club.example/device",
  userCode: "ABCD",
  expiresAt: "2026-11-17T10:15:00.000Z",
};

async function approvalDir(
  fn: (dir: string, files: () => string[]) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-approval-" });
  try {
    await fn(dir, () => [...Deno.readDirSync(dir)].map((e) => e.name).sort());
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("createStatusWriter: an approval pairs with the status written with it, and its file goes when the wait ends", async () => {
  await approvalDir(async (dir, files) => {
    const writer = createStatusWriter({
      workspacesDir: dir,
      now: () => NOW,
      consoleFiles: true,
    });
    writer.report(status({ grant: GRANT }));
    await writer.drain();
    const read = await readHostedWorkspaceStatus(dir, "edge-dns");
    assert(read.kind === "found");
    assertEquals(
      await readHostedWorkspaceApproval(dir, "edge-dns", read.status, NOW),
      GRANT,
    );
    assertEquals(
      (await Deno.readTextFile(join(dir, "edge-dns.status.yaml")))
        .includes(GRANT.userCode),
      false,
      "the status file has other readers",
    );
    writer.report(status({ observed: "ready" }));
    await writer.drain();
    assertEquals(files().includes("edge-dns.approval.yaml"), false);
  });
});

Deno.test("createStatusWriter: without the console's files no approval is written", async () => {
  await approvalDir(async (dir, files) => {
    const writer = createStatusWriter({ workspacesDir: dir, now: () => NOW });
    writer.report(status({ grant: GRANT }));
    await writer.drain();
    assertEquals(files(), ["edge-dns.status.yaml"]);
  });
});

Deno.test("createStatusWriter: an approval that cannot be written keeps the status and is tried again", async () => {
  await approvalDir(async (dir, files) => {
    const blocked = join(dir, "edge-dns.approval.yaml");
    await Deno.mkdir(blocked);
    await Deno.writeTextFile(join(blocked, "inside"), "x");
    const writer = createStatusWriter({
      workspacesDir: dir,
      now: () => NOW,
      consoleFiles: true,
      retryMs: 10,
    });
    writer.report(status({ grant: GRANT }));
    await waitFor(
      () => files().includes("edge-dns.status.yaml"),
      "the status to be written",
    );
    await Deno.remove(blocked, { recursive: true });
    await waitFor(async () => {
      const read = await readHostedWorkspaceStatus(dir, "edge-dns");
      return read.kind === "found" &&
        await readHostedWorkspaceApproval(dir, "edge-dns", read.status, NOW) !==
          null;
    }, "the approval to be written");
    await writer.drain();
  });
});
