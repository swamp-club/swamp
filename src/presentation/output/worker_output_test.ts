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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import type {
  WorkerListData,
  WorkerTokenListData,
} from "../../libswamp/worker/list.ts";
import type { WorkerQueueListData } from "../../libswamp/worker/queue_list.ts";
import type { WorkerTokenCreateData } from "../../libswamp/worker/token_create.ts";
import type { WorkerTokenRevokeData } from "../../libswamp/worker/token_revoke.ts";
import type { WorkerTokenRotateData } from "../../libswamp/worker/token_rotate.ts";
import type { WorkerTokenRevealData } from "../../libswamp/worker/token_reveal.ts";
import {
  renderWorkerList,
  renderWorkerQueue,
  renderWorkerStatus,
  renderWorkerTokenCreate,
  renderWorkerTokenList,
  renderWorkerTokenReveal,
  renderWorkerTokenRevoke,
  renderWorkerTokenRotate,
  renderWorkerVerify,
} from "./worker_output.ts";
import type { WorkerVerifyData } from "../../serve/protocol.ts";

function captureLogs(run: () => void): string {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    run();
  } finally {
    console.log = originalLog;
  }
  return logs.join("\n");
}

const createData: WorkerTokenCreateData = {
  name: "ci-runner-3",
  token: "swamp-token-plaintext",
  expiresAt: "2026-06-10T00:00:00.000Z",
  maxEnrollments: 1,
  labels: {},
  vaultRef: { vaultName: "main-vault", secretKey: "worker-token-ci-runner-3" },
};

Deno.test("renderWorkerTokenCreate: log mode shows the token once with warning", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenCreate(createData, "log")),
  );
  assertStringIncludes(output, "Token: ci-runner-3");
  assertStringIncludes(output, "Expires: 2026-06-10T00:00:00.000Z");
  assertStringIncludes(output, "main-vault");
  assertStringIncludes(output, "worker-token-ci-runner-3");
  assertStringIncludes(output, "swamp-token-plaintext");
  assertStringIncludes(output, "shown once");
});

Deno.test("renderWorkerTokenCreate: log mode lists bound labels only when the token has them", () => {
  const plain = stripAnsiCode(
    captureLogs(() => renderWorkerTokenCreate(createData, "log")),
  );
  assertEquals(plain.includes("Labels:"), false);
  const bound = stripAnsiCode(
    captureLogs(() =>
      renderWorkerTokenCreate(
        { ...createData, labels: { fleet: "k3s-prod", region: "eu" } },
        "log",
      )
    ),
  );
  assertStringIncludes(bound, "Labels: fleet=k3s-prod,region=eu");
});

Deno.test("renderWorkerTokenCreate and renderWorkerTokenList: an older serve's data without labels still renders", () => {
  const { labels: _created, ...olderCreate } = createData;
  const created = stripAnsiCode(
    captureLogs(() =>
      renderWorkerTokenCreate(
        olderCreate as unknown as WorkerTokenCreateData,
        "log",
      )
    ),
  );
  assertStringIncludes(created, "swamp-token-plaintext");
  const olderList = {
    ...tokenListData,
    tokens: tokenListData.tokens.map(({ labels: _listed, ...token }) => token),
  } as unknown as WorkerTokenListData;
  const listed = stripAnsiCode(
    captureLogs(() => renderWorkerTokenList(olderList, "log")),
  );
  assertStringIncludes(listed, "ci-runner-3");
});

Deno.test("renderWorkerTokenCreate: json mode emits the structured record", () => {
  const output = captureLogs(() => renderWorkerTokenCreate(createData, "json"));
  const parsed = JSON.parse(output) as WorkerTokenCreateData;
  assertEquals(parsed.name, "ci-runner-3");
  assertEquals(parsed.token, "swamp-token-plaintext");
  assertEquals(parsed.expiresAt, "2026-06-10T00:00:00.000Z");
  assertEquals(parsed.vaultRef, {
    vaultName: "main-vault",
    secretKey: "worker-token-ci-runner-3",
  });
});

const tokenListData: WorkerTokenListData = {
  tokens: [
    {
      name: "ci-runner-3",
      state: "enrolled",
      effectiveState: "enrolled",
      createdAt: "2026-06-09T00:00:00.000Z",
      expiresAt: "2026-06-10T00:00:00.000Z",
      maxEnrollments: 1,
      labels: { fleet: "k3s-prod" },
      bindingCount: 1,
      bindings: [{
        machineId: "machine-42",
        enrolledAt: "2026-06-09T01:00:00.000Z",
      }],
      vaultName: "main-vault",
      secretKey: "worker-token-ci-runner-3",
    },
    {
      name: "stale",
      state: "unused",
      effectiveState: "expired",
      createdAt: "2026-06-01T00:00:00.000Z",
      expiresAt: "2026-06-02T00:00:00.000Z",
      maxEnrollments: 1,
      labels: {},
      bindingCount: 0,
      bindings: [],
      vaultName: "main-vault",
      secretKey: "worker-token-stale",
    },
  ],
  count: 2,
};

Deno.test("renderWorkerTokenList: log mode renders the table with display state", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenList(tokenListData, "log")),
  );
  assertStringIncludes(output, "NAME");
  assertStringIncludes(output, "STATE");
  assertStringIncludes(output, "EXPIRES");
  assertStringIncludes(output, "ENROLLMENTS");
  assertStringIncludes(output, "ci-runner-3");
  assertStringIncludes(output, "enrolled");
  assertStringIncludes(output, "machine-42");
  assertStringIncludes(output, "expired");
});

Deno.test("renderWorkerTokenList: log mode shows each token's bound labels, or a dash", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenList(tokenListData, "log")),
  );
  assertStringIncludes(output, "LABELS");
  const lines = output.split("\n");
  const bound = lines.find((line) => line.startsWith("ci-runner-3"));
  const unbound = lines.find((line) => line.startsWith("stale"));
  assertEquals(bound?.trimEnd().endsWith("fleet=k3s-prod"), true);
  assertEquals(unbound?.trimEnd().endsWith("-"), true);
});

Deno.test("renderWorkerTokenList: log mode shows empty-state hint", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenList({ tokens: [], count: 0 }, "log")),
  );
  assertStringIncludes(output, "No enrollment tokens found.");
  assertStringIncludes(output, "swamp worker token create");
});

Deno.test("renderWorkerTokenList: json mode emits the array of records", () => {
  const output = captureLogs(() =>
    renderWorkerTokenList(tokenListData, "json")
  );
  const parsed = JSON.parse(output) as WorkerTokenListData["tokens"];
  assertEquals(parsed.length, 2);
  assertEquals(parsed[0].name, "ci-runner-3");
  assertEquals(parsed[1].effectiveState, "expired");
  assertEquals(parsed[1].state, "unused");
  assertEquals(parsed[0].labels, { fleet: "k3s-prod" });
  assertEquals(parsed[1].labels, {});
});

Deno.test("renderWorkerTokenRevoke: log mode confirms revocation", () => {
  const data: WorkerTokenRevokeData = {
    name: "ci-runner-3",
    state: "revoked",
    revokedAt: "2026-06-09T12:00:00.000Z",
    alreadyRevoked: false,
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRevoke(data, "log")),
  );
  assertStringIncludes(output, "Token ci-runner-3 revoked.");
  assertStringIncludes(output, "Revoked at: 2026-06-09T12:00:00.000Z");
});

Deno.test("renderWorkerTokenRevoke: log mode reports already-revoked", () => {
  const data: WorkerTokenRevokeData = {
    name: "old",
    state: "revoked",
    alreadyRevoked: true,
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRevoke(data, "log")),
  );
  assertStringIncludes(output, "already revoked");
});

Deno.test("renderWorkerTokenRevoke: log mode lists workers the server disconnected", () => {
  const data: WorkerTokenRevokeData = {
    name: "ci-runner-3",
    state: "revoked",
    revokedAt: "2026-06-09T12:00:00.000Z",
    alreadyRevoked: false,
    disconnectedWorkers: ["ci-runner-3-aa11bb22", "ci-runner-3-cc33dd44"],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRevoke(data, "log")),
  );
  assertStringIncludes(
    output,
    "Disconnected workers: ci-runner-3-aa11bb22, ci-runner-3-cc33dd44",
  );
});

Deno.test("renderWorkerTokenRevoke: log mode says when no worker was connected", () => {
  const data: WorkerTokenRevokeData = {
    name: "ci-runner-3",
    state: "revoked",
    alreadyRevoked: false,
    disconnectedWorkers: [],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRevoke(data, "log")),
  );
  assertStringIncludes(output, "No connected workers were enrolled");
});

Deno.test("renderWorkerTokenRevoke: log mode reports workers cut off by a repeat revoke", () => {
  const data: WorkerTokenRevokeData = {
    name: "old",
    state: "revoked",
    alreadyRevoked: true,
    disconnectedWorkers: ["old"],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRevoke(data, "log")),
  );
  assertStringIncludes(output, "already revoked");
  assertStringIncludes(output, "Disconnected workers: old");
});

Deno.test("renderWorkerTokenRevoke: log mode notes the orchestrator catches a local revoke", () => {
  const data: WorkerTokenRevokeData = {
    name: "ci-runner-3",
    state: "revoked",
    alreadyRevoked: false,
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRevoke(data, "log")),
  );
  assertStringIncludes(output, "at its next token check");
});

Deno.test("renderWorkerTokenRevoke: json mode carries disconnectedWorkers when present", () => {
  const data: WorkerTokenRevokeData = {
    name: "ci-runner-3",
    state: "revoked",
    alreadyRevoked: false,
    disconnectedWorkers: ["ci-runner-3"],
  };
  const parsed = JSON.parse(
    captureLogs(() => renderWorkerTokenRevoke(data, "json")),
  );
  assertEquals(parsed.disconnectedWorkers, ["ci-runner-3"]);
});

Deno.test("renderWorkerTokenRevoke: json mode emits the structured record", () => {
  const data: WorkerTokenRevokeData = {
    name: "ci-runner-3",
    state: "revoked",
    alreadyRevoked: false,
  };
  const output = captureLogs(() => renderWorkerTokenRevoke(data, "json"));
  const parsed = JSON.parse(output) as WorkerTokenRevokeData;
  assertEquals(parsed.name, "ci-runner-3");
  assertEquals(parsed.alreadyRevoked, false);
});

const workerListData: WorkerListData = {
  workers: [
    {
      name: "ci-runner-3",
      tokenName: "ci-runner-3",
      status: "busy",
      labels: { os: "linux", gpu: "none" },
      platform: "linux",
      arch: "x86_64",
      instanceUuid: "uuid-42",
      enrolledAt: "2026-06-09T00:00:00.000Z",
      lastSeenAt: "2026-06-09T12:00:00.000Z",
      capacity: 1,
      activeDispatchIds: ["dispatch-7"],
    },
    {
      name: "mac-builder",
      tokenName: "mac-builder",
      status: "idle",
      labels: {},
      platform: "darwin",
      arch: "aarch64",
      instanceUuid: "uuid-43",
      enrolledAt: "2026-06-09T00:00:00.000Z",
      lastSeenAt: "2026-06-09T11:00:00.000Z",
      capacity: 1,
      activeDispatchIds: [],
    },
  ],
  count: 2,
};

Deno.test("renderWorkerList: log mode renders the table", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerList(workerListData, "log")),
  );
  assertStringIncludes(output, "NAME");
  assertStringIncludes(output, "STATUS");
  assertStringIncludes(output, "LABELS");
  assertStringIncludes(output, "PLATFORM/ARCH");
  assertStringIncludes(output, "LAST SEEN");
  assertStringIncludes(output, "ci-runner-3");
  assertStringIncludes(output, "busy");
  assertStringIncludes(output, "os=linux,gpu=none");
  assertStringIncludes(output, "linux/x86_64");
  assertStringIncludes(output, "darwin/aarch64");
  assertStringIncludes(output, "2026-06-09T12:00:00.000Z");
});

Deno.test("renderWorkerList: log mode has an event source column only when a listed worker runs one", () => {
  const table = (sources: (string[] | undefined)[]) =>
    stripAnsiCode(captureLogs(() =>
      renderWorkerList({
        ...workerListData,
        workers: workerListData.workers.map((worker, i) => ({
          ...worker,
          eventSources: sources[i],
        })),
      }, "log")
    )).split("\n").map((line) => line.split(/ {2,}/));
  const [header, runs, runsNone] = table([["alerts", "orders"], []]);
  const column = header.indexOf("EVENT SOURCES");
  assertEquals([runs[column], runsNone[column]], ["alerts,orders", "-"]);
  for (const none of [[[], []], [undefined, undefined]]) {
    assertEquals(table(none)[0].includes("EVENT SOURCES"), false);
  }
});

Deno.test("renderWorkerList: log mode shows dash for empty labels", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerList(workerListData, "log")),
  );
  const macLine = output
    .split("\n")
    .find((line) => line.includes("mac-builder"));
  assertEquals(macLine !== undefined, true);
  assertStringIncludes(macLine!, "-");
});

Deno.test("renderWorkerList: log mode shows empty-state hint", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerList({ workers: [], count: 0 }, "log")),
  );
  assertStringIncludes(output, "No workers found.");
});

Deno.test("renderWorkerList: log mode shows disconnected hint when all filtered", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderWorkerList(
        { workers: [], count: 0, filteredDisconnectedCount: 3 },
        "log",
      )
    ),
  );
  assertStringIncludes(output, "No connected workers found.");
  assertStringIncludes(output, "3 disconnected workers hidden");
  assertStringIncludes(output, "swamp worker list --all");
});

Deno.test("renderWorkerList: log mode shows disconnected hint after table", () => {
  const data: WorkerListData = {
    workers: [
      {
        name: "live-worker",
        tokenName: "live-worker",
        status: "idle",
        labels: {},
        platform: "linux",
        arch: "x86_64",
        instanceUuid: "uuid-1",
        enrolledAt: "2026-06-09T00:00:00.000Z",
        lastSeenAt: "2026-06-09T12:00:00.000Z",
        capacity: 1,
        activeDispatchIds: [],
      },
    ],
    count: 1,
    filteredDisconnectedCount: 2,
  };
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerList(data, "log")),
  );
  assertStringIncludes(output, "live-worker");
  assertStringIncludes(output, "2 disconnected workers hidden");
  assertStringIncludes(output, "swamp worker list --all");
});

Deno.test("renderWorkerList: json mode emits the full data envelope", () => {
  const output = captureLogs(() => renderWorkerList(workerListData, "json"));
  const parsed = JSON.parse(output) as WorkerListData;
  assertEquals(parsed.workers.length, 2);
  assertEquals(parsed.count, 2);
  assertEquals(parsed.workers[0].status, "busy");
  assertEquals(parsed.workers[0].labels, { os: "linux", gpu: "none" });
  assertEquals(parsed.workers[1].activeDispatchIds, []);
});

Deno.test("renderWorkerList: json mode includes filteredDisconnectedCount when present", () => {
  const data: WorkerListData = {
    workers: [
      {
        name: "live-worker",
        tokenName: "live-worker",
        status: "idle",
        labels: {},
        platform: "linux",
        arch: "x86_64",
        instanceUuid: "uuid-1",
        enrolledAt: "2026-06-09T00:00:00.000Z",
        lastSeenAt: "2026-06-09T12:00:00.000Z",
        capacity: 1,
        activeDispatchIds: [],
      },
    ],
    count: 1,
    filteredDisconnectedCount: 2,
  };
  const output = captureLogs(() => renderWorkerList(data, "json"));
  const parsed = JSON.parse(output) as WorkerListData;
  assertEquals(parsed.count, 1);
  assertEquals(parsed.filteredDisconnectedCount, 2);
});

Deno.test("renderWorkerStatus: dispatch lifecycle renders start and finish", () => {
  const joined = stripAnsiCode(captureLogs(() => {
    renderWorkerStatus(
      {
        kind: "dispatch_started",
        dispatchId: "abcdef12-3456",
        modelType: "command/shell",
        methodName: "execute",
        workflowName: "deploy",
        stepName: "build",
      },
      "log",
    );
    renderWorkerStatus(
      {
        kind: "dispatch_finished",
        dispatchId: "abcdef12-3456",
        modelType: "command/shell",
        methodName: "execute",
        status: "success",
        durationMs: 123.4,
      },
      "log",
    );
    renderWorkerStatus(
      {
        kind: "dispatch_finished",
        dispatchId: "abcdef12-3456",
        modelType: "command/shell",
        methodName: "execute",
        status: "error",
        durationMs: 50,
        error: "boom",
      },
      "log",
    );
  }));
  assertStringIncludes(joined, "abcdef12");
  assertStringIncludes(joined, "command/shell.execute");
  assertStringIncludes(joined, "deploy › build");
  assertStringIncludes(joined, "succeeded in 123ms");
  assertStringIncludes(joined, "boom");
});

Deno.test("renderWorkerStatus: dispatch events serialize whole in json mode", () => {
  const output = captureLogs(() => {
    renderWorkerStatus(
      {
        kind: "dispatch_started",
        dispatchId: "d-1",
        modelType: "m",
        methodName: "run",
      },
      "json",
    );
  });
  const parsed = JSON.parse(output);
  assertEquals(parsed.kind, "dispatch_started");
  assertEquals(parsed.dispatchId, "d-1");
});

const queueData: WorkerQueueListData = {
  items: [
    {
      queueId: "q-1",
      requirement: "tier=smoke, platform=linux",
      workflowName: "deploy",
      jobName: "main",
      stepName: "build",
      modelType: "@acme/widget",
      methodName: "create",
      queuedAt: "2026-07-04T00:00:00.000Z",
      ageMs: 65_000,
    },
    {
      queueId: "q-2",
      requirement: "any worker",
      workflowName: undefined,
      jobName: undefined,
      stepName: undefined,
      modelType: "command/shell",
      methodName: "execute",
      queuedAt: "2026-07-04T00:01:00.000Z",
      ageMs: 5_000,
    },
  ],
  count: 2,
};

Deno.test("renderWorkerQueue: log mode renders the table with columns", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerQueue(queueData, "log")),
  );
  assertStringIncludes(output, "REQUIREMENT");
  assertStringIncludes(output, "STEP");
  assertStringIncludes(output, "BEHAVIOR");
  assertStringIncludes(output, "QUEUED AT");
  assertStringIncludes(output, "AGE");
  assertStringIncludes(output, "tier=smoke, platform=linux");
  assertStringIncludes(output, "build");
  assertStringIncludes(output, "@acme/widget");
  assertStringIncludes(output, "any worker");
  assertStringIncludes(output, "command/shell.execute");
});

Deno.test("renderWorkerQueue: log mode shows empty-state message", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerQueue({ items: [], count: 0 }, "log")),
  );
  assertStringIncludes(output, "No steps are currently queued.");
});

Deno.test("renderWorkerQueue: json mode emits the array of items", () => {
  const output = captureLogs(() => renderWorkerQueue(queueData, "json"));
  const parsed = JSON.parse(output) as WorkerQueueListData["items"];
  assertEquals(parsed.length, 2);
  assertEquals(parsed[0].queueId, "q-1");
  assertEquals(parsed[0].requirement, "tier=smoke, platform=linux");
  assertEquals(parsed[1].stepName, undefined);
  assertEquals(parsed[1].modelType, "command/shell");
});

Deno.test("renderWorkerQueue: json mode emits empty array for no items", () => {
  const output = captureLogs(() =>
    renderWorkerQueue({ items: [], count: 0 }, "json")
  );
  const parsed = JSON.parse(output);
  assertEquals(parsed, []);
});

Deno.test("renderWorkerQueue: step column falls back to modelType.methodName when stepName is undefined", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerQueue(queueData, "log")),
  );
  assertStringIncludes(output, "command/shell.execute");
});

const verifyDataAllPass: WorkerVerifyData = {
  workers: [
    {
      name: "w1",
      status: "pass",
      platform: "linux",
      arch: "x86_64",
      probeMarkerOk: true,
      queryOk: true,
      dataPlaneOk: true,
      failures: [],
    },
  ],
  total: 1,
  passed: 1,
  failed: 0,
};

const verifyDataMixed: WorkerVerifyData = {
  workers: [
    {
      name: "w1",
      status: "pass",
      platform: "linux",
      arch: "x86_64",
      probeMarkerOk: true,
      queryOk: true,
      dataPlaneOk: true,
      failures: [],
    },
    {
      name: "w2",
      status: "fail",
      platform: "linux",
      arch: "aarch64",
      probeMarkerOk: true,
      queryOk: false,
      dataPlaneOk: false,
      failures: ["queryData: capability RPC channel failed"],
    },
  ],
  total: 2,
  passed: 1,
  failed: 1,
};

Deno.test("renderWorkerVerify: json mode emits structured data", () => {
  const output = captureLogs(() =>
    renderWorkerVerify(verifyDataAllPass, "json")
  );
  const parsed = JSON.parse(output);
  assertEquals(parsed.total, 1);
  assertEquals(parsed.passed, 1);
  assertEquals(parsed.workers[0].name, "w1");
  assertEquals(parsed.workers[0].status, "pass");
});

Deno.test("renderWorkerVerify: log mode shows worker names and status", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerVerify(verifyDataAllPass, "log")),
  );
  assertStringIncludes(output, "w1");
  assertStringIncludes(output, "pass");
  assertStringIncludes(output, "All 1 worker(s) passed");
});

Deno.test("renderWorkerVerify: log mode shows failure details", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerVerify(verifyDataMixed, "log")),
  );
  assertStringIncludes(output, "w2");
  assertStringIncludes(output, "fail");
  assertStringIncludes(output, "queryData: capability RPC channel failed");
  assertStringIncludes(output, "1 failed");
});

Deno.test("renderWorkerVerify: log mode handles empty workers", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderWorkerVerify(
        { workers: [], total: 0, passed: 0, failed: 0 },
        "log",
      )
    ),
  );
  assertStringIncludes(output, "No connected workers");
});

const rotateData: WorkerTokenRotateData = {
  name: "web-01",
  token: "web-01.successor-plaintext",
  expiresAt: "2026-07-01T00:00:00.000Z",
  predecessorExpiresAt: "2026-06-10T00:00:00.000Z",
  delivered: true,
  rotated: [
    { worker: "web-01-aa11bb22", persisted: true },
    { worker: "web-01-cc33dd44", persisted: false },
  ],
  notRotated: [{
    worker: "web-01-ee55ff66",
    reason: "protocol version 7 cannot rotate",
  }],
  unconnectedBindings: 2,
  retiredBindings: 0,
};

Deno.test("renderWorkerTokenRotate: log mode reports each worker and shows the token once", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRotate(rotateData, "log")),
  );
  assertStringIncludes(output, "Token web-01 rotated.");
  assertStringIncludes(output, "Expires: 2026-07-01T00:00:00.000Z");
  assertStringIncludes(
    output,
    "Old token valid until: 2026-06-10T00:00:00.000Z",
  );
  assertStringIncludes(output, "web-01-aa11bb22 rotated");
  assertStringIncludes(output, "web-01-cc33dd44 rotated in memory only");
  assertStringIncludes(
    output,
    "no token file was written; after a restart it does not have the new token",
  );
  assertEquals(output.includes("no --token-file"), false);
  assertStringIncludes(
    output,
    "web-01-ee55ff66 not rotated (protocol version 7 cannot rotate)",
  );
  assertStringIncludes(output, "2 enrolled machine(s) not connected");
  assertStringIncludes(output, "web-01.successor-plaintext");
  assertStringIncludes(output, "shown once");
});

const localRotateData: WorkerTokenRotateData = {
  ...rotateData,
  delivered: false,
  rotated: [],
  notRotated: [],
  unconnectedBindings: null,
  retiredBindings: null,
};

Deno.test("renderWorkerTokenRotate: a local rotation says a running orchestrator sends the token", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderWorkerTokenRotate(
        localRotateData,
        "log",
        Date.parse("2026-06-01T00:00:00.000Z"),
      )
    ),
  );
  assertStringIncludes(output, "No connected worker was sent the new token");
  assertStringIncludes(
    output,
    "A running orchestrator sends it to them at its next token check",
  );
  assertStringIncludes(
    output,
    "With no orchestrator running, workers keep the old token until 2026-06-10T00:00:00.000Z",
  );
  assertEquals(output.includes("run with --server"), false);
  assertEquals(output.includes("not connected"), false);
});

Deno.test("renderWorkerTokenRotate: a local rotation close to the old token's expiry warns that delivery may come too late", () => {
  const nowMs = Date.parse("2026-06-10T00:00:00.000Z") - 9_000;
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRotate(localRotateData, "log", nowMs)),
  );
  assertStringIncludes(
    output,
    "the old token expires at 2026-06-10T00:00:00.000Z, likely before a running orchestrator's next token check can deliver it",
  );
  assertStringIncludes(
    output,
    "Restart connected workers with the new token now",
  );
  assertStringIncludes(output, "Next time, rotate with --server");
  assertEquals(output.includes("about every 30 seconds"), false);
});

Deno.test("renderWorkerTokenRotate: a rotation through --server never warns about the old token's expiry", () => {
  const nowMs = Date.parse("2026-06-10T00:00:00.000Z") - 9_000;
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenRotate(rotateData, "log", nowMs)),
  );
  assertEquals(output.includes("next token check"), false);
});

Deno.test("renderWorkerTokenRotate: json mode emits the structured record", () => {
  const output = captureLogs(() => renderWorkerTokenRotate(rotateData, "json"));
  assertEquals(JSON.parse(output), rotateData);
});

Deno.test("renderWorkerTokenRotate: a clean rotation gives no hand-over hint", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderWorkerTokenRotate({
        ...rotateData,
        rotated: [{ worker: "web-01", persisted: true }],
        notRotated: [],
        unconnectedBindings: 0,
      }, "log")
    ),
  );
  assertStringIncludes(output, "Workers:");
  assertStringIncludes(output, "shown once");
  assertEquals(output.includes("Give it to hosts"), false);
});

Deno.test("renderWorkerTokenRotate: a delivered rotation with no connected worker says so", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderWorkerTokenRotate({
        ...rotateData,
        rotated: [],
        notRotated: [],
        unconnectedBindings: 1,
      }, "log")
    ),
  );
  assertStringIncludes(
    output,
    "No connected workers were enrolled on this token.",
  );
  assertStringIncludes(output, "Give it to hosts that were not rotated");
});

Deno.test("renderWorkerTokenRotate: machines whose token was retired are told they need the new one", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderWorkerTokenRotate({ ...rotateData, retiredBindings: 1 }, "log")
    ),
  );
  assertStringIncludes(
    output,
    "1 enrolled machine(s) not connected still hold a token an earlier rotation retired",
  );
});

const revealData: WorkerTokenRevealData = {
  name: "web-01",
  token: "web-01.curr3nt",
  expiresAt: "2026-07-01T00:00:00.000Z",
  expired: true,
};

Deno.test("renderWorkerTokenReveal: log mode shows the token and warns when it has expired", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderWorkerTokenReveal(revealData, "log")),
  );
  assertStringIncludes(output, "Token: web-01");
  assertStringIncludes(output, "web-01.curr3nt");
  assertStringIncludes(output, "this token has expired");
});

Deno.test("renderWorkerTokenReveal: json mode emits the structured record", () => {
  const output = captureLogs(() => renderWorkerTokenReveal(revealData, "json"));
  assertEquals(JSON.parse(output), revealData);
});
