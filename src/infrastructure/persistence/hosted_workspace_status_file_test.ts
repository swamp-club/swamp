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
import { parse as parseYaml } from "@std/yaml";
import { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";
import {
  type HostedWorkspaceFacts,
  type HostedWorkspaceStatus,
  MAX_APPROVAL_FILE_BYTES,
  MAX_FACTS_FILE_BYTES,
  MAX_REPO_FILE_BYTES,
  MAX_RETRY_FILE_BYTES,
  MAX_STATUS_FILE_BYTES,
  readHostedWorkspaceApproval,
  readHostedWorkspaceFacts,
  readHostedWorkspaceRepo,
  readHostedWorkspaceRetryAt,
  readHostedWorkspaceStatus,
  removeHostedWorkspaceApproval,
  removeHostedWorkspaceStatus,
  writeHostedWorkspaceApproval,
  writeHostedWorkspaceFacts,
  writeHostedWorkspaceRepo,
  writeHostedWorkspaceRetry,
  writeHostedWorkspaceStatus,
} from "./hosted_workspace_status_file.ts";

const REPO_DIR = "/repos/edge-dns";
const REPO_FACTS = HostedRepoFacts.parse({
  deploymentMode: "durable (limited)",
  datastoreKind: "@swamp/s3-datastore",
  datastoreFormat: "v3",
  vaultKinds: ["local_encryption"],
  // each would read back as another type if it were written unquoted
  extensions: ["2026-10-23", "1.0", "null", "0x1f", "~", "yes", "#1"].map(
    (version, i) => ({ name: `@acme/e${i}`, version }),
  ),
  extensionsTotal: 9,
})!;
const REPO = { facts: REPO_FACTS, reportedAt: "2026-11-17T10:00:00.000Z" };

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

Deno.test("writeHostedWorkspaceStatus: writes the state, restarts and reason beside the folder", async () => {
  await withTempDir(async (dir) => {
    const status = {
      state: "failed",
      wanted: "active",
      restarts: 3,
      reason: "line one\nline two",
      updatedAt: "2026-11-17T10:00:00.000Z",
    } as const;
    await writeHostedWorkspaceStatus(dir, "edge-dns", status);
    assertEquals(
      parseYaml(await Deno.readTextFile(join(dir, "edge-dns.status.yaml"))),
      status,
    );
    await removeHostedWorkspaceStatus(dir, "edge-dns");
    await removeHostedWorkspaceStatus(dir, "edge-dns");
    assertEquals([...Deno.readDirSync(dir)], []);
  });
});

Deno.test("readHostedWorkspaceStatus: reads back what the host wrote", async () => {
  await withTempDir(async (dir) => {
    const status = {
      state: "backoff",
      wanted: "active",
      restarts: 2,
      reason: "exited with code 1",
      updatedAt: "2026-11-17T10:00:00.000Z",
    } as const;
    await writeHostedWorkspaceStatus(dir, "edge-dns", status);
    assertEquals(await readHostedWorkspaceStatus(dir, "edge-dns"), {
      kind: "found",
      status,
    });
  });
});

Deno.test("readHostedWorkspaceStatus: a workspace with no status file is absent", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await readHostedWorkspaceStatus(dir, "edge-dns"), {
      kind: "absent",
    });
  });
});

Deno.test("readHostedWorkspaceStatus: reports a file it cannot read instead of throwing", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.status.yaml");
    const cases: [string, string][] = [
      ["state: [unclosed", "not valid YAML"],
      [
        "state: asleep\nwanted: active\nrestarts: 0\nreason: null\nupdatedAt: x",
        "state",
      ],
      [
        "state: ready\nwanted: active\nrestarts: 0\nreason: null\nupdatedAt: x\nextra: 1",
        "extra",
      ],
      ["x".repeat(MAX_STATUS_FILE_BYTES + 1), "larger than"],
    ];
    for (const [text, expected] of cases) {
      await Deno.writeTextFile(path, text);
      const read = await readHostedWorkspaceStatus(dir, "edge-dns");
      assert(read.kind === "unreadable", text.slice(0, 40));
      assertStringIncludes(read.reason, expected);
    }
    await Deno.remove(path);
    await Deno.mkdir(path);
    const read = await readHostedWorkspaceStatus(dir, "edge-dns");
    assert(read.kind === "unreadable");
    assertStringIncludes(read.reason, "not a regular file");
  });
});

const BACKOFF: HostedWorkspaceStatus = {
  state: "backoff",
  wanted: "active",
  restarts: 1,
  reason: "exited with code 1",
  updatedAt: "2026-11-17T10:00:00.000Z",
};
const RETRY_AT = "2026-11-17T10:00:08.000Z";
const FACTS: HostedWorkspaceFacts = {
  authMode: "token",
  upSince: null,
  lastExit: { code: 1, at: "2026-11-17T09:59:59.000Z" },
  refusal: null,
};

Deno.test("readHostedWorkspaceRetryAt: reads the time written with the same updatedAt as the status", async () => {
  await withTempDir(async (dir) => {
    await writeHostedWorkspaceRetry(dir, "edge-dns", {
      retryAt: RETRY_AT,
      updatedAt: BACKOFF.updatedAt,
    });
    await writeHostedWorkspaceStatus(dir, "edge-dns", BACKOFF);
    const read = await readHostedWorkspaceStatus(dir, "edge-dns");
    assert(read.kind === "found");
    assertEquals(
      await readHostedWorkspaceRetryAt(dir, "edge-dns", read.status),
      RETRY_AT,
    );
  });
});

Deno.test("readHostedWorkspaceRetryAt: null outside backoff, without a file, or for an earlier write", async () => {
  await withTempDir(async (dir) => {
    assertEquals(
      await readHostedWorkspaceRetryAt(dir, "edge-dns", BACKOFF),
      null,
    );
    await writeHostedWorkspaceRetry(dir, "edge-dns", {
      retryAt: RETRY_AT,
      updatedAt: BACKOFF.updatedAt,
    });
    assertEquals(
      await readHostedWorkspaceRetryAt(dir, "edge-dns", {
        ...BACKOFF,
        state: "starting",
      }),
      null,
    );
    assertEquals(
      await readHostedWorkspaceRetryAt(dir, "edge-dns", {
        ...BACKOFF,
        updatedAt: "2026-11-17T10:00:09.000Z",
      }),
      null,
    );
  });
});

Deno.test("readHostedWorkspaceRetryAt: a file it cannot use reads as null, never an error", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.retry.yaml");
    const cases = [
      "retryAt: [unclosed",
      `retryAt: not-a-time\nupdatedAt: ${BACKOFF.updatedAt}`,
      `retryAt: ${RETRY_AT}\nupdatedAt: ${BACKOFF.updatedAt}\nextra: 1`,
      `updatedAt: ${BACKOFF.updatedAt}`,
      "x".repeat(MAX_RETRY_FILE_BYTES + 1),
    ];
    for (const text of cases) {
      await Deno.writeTextFile(path, text);
      assertEquals(
        await readHostedWorkspaceRetryAt(dir, "edge-dns", BACKOFF),
        null,
        text.slice(0, 40),
      );
    }
    await Deno.remove(path);
    await Deno.mkdir(path);
    assertEquals(
      await readHostedWorkspaceRetryAt(dir, "edge-dns", BACKOFF),
      null,
    );
    await Deno.remove(path);
    const target = join(dir, "elsewhere.yaml");
    await Deno.writeTextFile(
      target,
      `retryAt: ${RETRY_AT}\nupdatedAt: ${BACKOFF.updatedAt}`,
    );
    await Deno.symlink(target, path, { type: "file" });
    assertEquals(
      await readHostedWorkspaceRetryAt(dir, "edge-dns", BACKOFF),
      null,
      "a link",
    );
  });
});

Deno.test("removeHostedWorkspaceStatus: removes the files beside the status file with it", async () => {
  await withTempDir(async (dir) => {
    await writeHostedWorkspaceRetry(dir, "edge-dns", {
      retryAt: RETRY_AT,
      updatedAt: BACKOFF.updatedAt,
    });
    await writeHostedWorkspaceFacts(
      dir,
      "edge-dns",
      BACKOFF.updatedAt,
      FACTS,
    );
    await writeHostedWorkspaceRepo(dir, "edge-dns", REPO_DIR, REPO);
    await writeHostedWorkspaceApproval(
      dir,
      "edge-dns",
      BACKOFF.updatedAt,
      GRANT,
    );
    await writeHostedWorkspaceStatus(dir, "edge-dns", BACKOFF);
    await removeHostedWorkspaceStatus(dir, "edge-dns");
    assertEquals([...Deno.readDirSync(dir)], []);
  });
});

Deno.test("removeHostedWorkspaceStatus: a retry, facts or repo file it cannot remove does not stop the removal", async () => {
  await withTempDir(async (dir) => {
    for (
      const file of [
        "edge-dns.retry.yaml",
        "edge-dns.facts.yaml",
        "edge-dns.repo.yaml",
      ]
    ) {
      await Deno.mkdir(join(dir, file));
      await Deno.writeTextFile(join(dir, file, "inside"), "x");
    }
    await writeHostedWorkspaceStatus(dir, "edge-dns", BACKOFF);
    await removeHostedWorkspaceStatus(dir, "edge-dns");
    assertEquals(await readHostedWorkspaceStatus(dir, "edge-dns"), {
      kind: "absent",
    });
  });
});

Deno.test("readHostedWorkspaceFacts: null without a file or for another status write, and up since only while ready", async () => {
  await withTempDir(async (dir) => {
    const ready = { ...BACKOFF, state: "ready", reason: null } as const;
    const upSince = "2026-11-17T09:00:00.000Z";
    assertEquals(await readHostedWorkspaceFacts(dir, "edge-dns", ready), null);
    const facts = { ...FACTS, upSince };
    await writeHostedWorkspaceFacts(dir, "edge-dns", ready.updatedAt, facts);
    assertEquals(await readHostedWorkspaceFacts(dir, "edge-dns", ready), facts);
    assertEquals(
      await readHostedWorkspaceFacts(dir, "edge-dns", BACKOFF),
      FACTS,
    );
    assertEquals(
      await readHostedWorkspaceFacts(dir, "edge-dns", {
        ...ready,
        updatedAt: "2026-11-17T10:00:00.001Z",
      }),
      null,
    );
  });
});

Deno.test("readHostedWorkspaceFacts: a key it does not know is passed over, and any other bad file reads as null", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.facts.yaml");
    const file = (extra: Record<string, unknown>) =>
      JSON.stringify({ updatedAt: BACKOFF.updatedAt, ...FACTS, ...extra });
    const read = async (text: string) => {
      await Deno.writeTextFile(path, text);
      return await readHostedWorkspaceFacts(dir, "edge-dns", BACKOFF);
    };
    assertEquals(await read(file({ later: { fact: 1 } })), FACTS);
    for (
      const text of [
        "authMode: [unclosed",
        file({ authMode: "password" }),
        file({ refusal: "/etc/swamp/host.yaml" }),
        file({ lastExit: { code: "1", at: BACKOFF.updatedAt } }),
        file({ lastExit: { code: 1, at: "not a time" } }),
        file({ upSince: undefined }),
        file({ later: "x".repeat(MAX_FACTS_FILE_BYTES) }),
      ]
    ) assertEquals(await read(text), null, text.slice(0, 60));

    const target = join(dir, "elsewhere.yaml");
    await Deno.writeTextFile(target, file({}));
    await Deno.remove(path);
    await Deno.symlink(target, path, { type: "file" });
    assertEquals(
      await readHostedWorkspaceFacts(dir, "edge-dns", BACKOFF),
      null,
      "a link",
    );
  });
});

Deno.test("readHostedWorkspaceFacts: a time is sent as a time, without other text the file put in it", async () => {
  await withTempDir(async (dir) => {
    const at = "Tue, 17 Nov 2026 09:59:59 GMT (/srv/secret)";
    assert(!Number.isNaN(Date.parse(at)), "Date.parse accepts the comment");
    await writeHostedWorkspaceFacts(dir, "edge-dns", BACKOFF.updatedAt, {
      ...FACTS,
      lastExit: { code: 1, at },
    });
    assertEquals(
      await readHostedWorkspaceFacts(dir, "edge-dns", BACKOFF),
      FACTS,
    );
  });
});

Deno.test("readHostedWorkspaceRepo: reads back what was written for the folder, and null for another folder or no file", async () => {
  await withTempDir(async (dir) => {
    const read = (folder: string) =>
      readHostedWorkspaceRepo(dir, "edge-dns", folder);
    assertEquals(await read(REPO_DIR), null);
    await writeHostedWorkspaceRepo(dir, "edge-dns", REPO_DIR, REPO);
    const found = await read(REPO_DIR);
    assertEquals(found?.reportedAt, REPO.reportedAt);
    assertEquals(found?.facts.toJSON(), REPO_FACTS.toJSON());
    assertEquals(await read("/repos/other"), null);
  });
});

Deno.test("readHostedWorkspaceRepo: null for a link and for a file over its limit", async () => {
  await withTempDir(async (dir) => {
    await writeHostedWorkspaceRepo(dir, "real", REPO_DIR, REPO);
    const real = join(dir, "real.repo.yaml");
    await Deno.symlink(real, join(dir, "edge-dns.repo.yaml"), { type: "file" });
    assertEquals(
      await readHostedWorkspaceRepo(dir, "edge-dns", REPO_DIR),
      null,
    );
    await Deno.writeTextFile(real, `#${"x".repeat(MAX_REPO_FILE_BYTES)}`, {
      append: true,
    });
    assertEquals(await readHostedWorkspaceRepo(dir, "real", REPO_DIR), null);
  });
});

const GRANT = {
  url: "https://club.example/device?user_code=ABCD",
  userCode: "ABCD",
  expiresAt: "2026-11-17T10:15:00.000Z",
};
const WAITING = {
  state: "starting",
  updatedAt: "2026-11-17T10:00:00.000Z",
} as const;
const BEFORE = new Date("2026-11-17T10:14:59.999Z");

Deno.test("readHostedWorkspaceApproval: reads the grant written with the status while it is starting and the code lives", async () => {
  await withTempDir(async (dir) => {
    const read = (
      status: Pick<HostedWorkspaceStatus, "state" | "updatedAt"> = WAITING,
      now = BEFORE,
    ) => readHostedWorkspaceApproval(dir, "edge-dns", status, now);
    assertEquals(await read(), null, "no file");
    await writeHostedWorkspaceApproval(
      dir,
      "edge-dns",
      WAITING.updatedAt,
      GRANT,
    );
    assertEquals(await read(), GRANT);
    assertEquals(await read(WAITING, new Date(GRANT.expiresAt)), null);
    for (const state of ["ready", "backoff", "stopped", "failed"] as const) {
      assertEquals(await read({ ...WAITING, state }), null, state);
    }
    assertEquals(
      await read({ ...WAITING, updatedAt: "2026-11-17T10:00:01.000Z" }),
      null,
      "another write",
    );
    await removeHostedWorkspaceApproval(dir, "edge-dns");
    await removeHostedWorkspaceApproval(dir, "edge-dns");
    assertEquals([...Deno.readDirSync(dir)], []);
  });
});

Deno.test({
  name:
    "writeHostedWorkspaceApproval: only the user the host runs as can read the code",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withTempDir(async (dir) => {
      await writeHostedWorkspaceApproval(
        dir,
        "edge-dns",
        WAITING.updatedAt,
        GRANT,
      );
      const { mode } = await Deno.stat(join(dir, "edge-dns.approval.yaml"));
      assertEquals((mode ?? 0) & 0o777, 0o600);
    }),
});

Deno.test("readHostedWorkspaceApproval: a file it cannot use reads as null, never an error", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "edge-dns.approval.yaml");
    const file = (fields: Record<string, string>) =>
      Object.entries({ updatedAt: WAITING.updatedAt, ...GRANT, ...fields })
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
    const read = () =>
      readHostedWorkspaceApproval(dir, "edge-dns", WAITING, BEFORE);
    await Deno.writeTextFile(path, file({}));
    assertEquals(await read(), GRANT);
    for (
      const text of [
        "url: [unclosed",
        file({ url: "javascript:alert(1)" }),
        file({ userCode: "A B" }),
        file({ expiresAt: "soon" }),
        "x".repeat(MAX_APPROVAL_FILE_BYTES + 1),
      ]
    ) {
      await Deno.writeTextFile(path, text);
      assertEquals(await read(), null, text.slice(0, 40));
    }
  });
});
