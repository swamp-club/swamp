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
import { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import {
  hostedWorkspaceFileOf,
  HostedWorkspaceFileRepository,
  MAX_WANTED_FILE_BYTES,
  statusFileName,
  wantedFileName,
} from "./hosted_workspace_file_repository.ts";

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

async function unreadableReason(
  repo: HostedWorkspaceFileRepository,
  name: string,
): Promise<string> {
  const read = await repo.findByName(name);
  assert(read.kind === "unreadable", `expected unreadable, got ${read.kind}`);
  return read.reason;
}

Deno.test("HostedWorkspaceFileRepository: a saved workspace reads back the same", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    const workspace = HostedWorkspace.create(
      "edge-dns",
      "alice",
      new Date("2026-11-17T10:00:00.000Z"),
    ).suspend(new Date("2026-11-17T11:00:00.000Z"));
    await repo.save(workspace);
    const read = await repo.findByName("edge-dns");
    assert(read.kind === "found");
    assert(read.workspace.equals(workspace));
    assertEquals(
      parseYaml(await Deno.readTextFile(join(dir, "edge-dns.wanted.yaml"))),
      {
        wanted: "suspended",
        creator: "alice",
        changedAt: "2026-11-17T11:00:00.000Z",
      },
    );
    const leftovers = [...Deno.readDirSync(dir)].map((e) => e.name);
    assertEquals(leftovers, ["edge-dns.wanted.yaml"], "no temp file is left");
  });
});

Deno.test("HostedWorkspaceFileRepository: a file an operator wrote with only the wanted line is read", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "edge-dns.wanted.yaml"),
      "wanted: suspended\n",
    );
    const read = await new HostedWorkspaceFileRepository(dir).findByName(
      "edge-dns",
    );
    assert(read.kind === "found");
    assertEquals(read.workspace.toRecord(), {
      name: "edge-dns",
      creator: null,
      wanted: "suspended",
      changedAt: null,
    });
  });
});

Deno.test("HostedWorkspaceFileRepository: an unquoted time an operator typed is read as the same time", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, "edge-dns.wanted.yaml"),
      "wanted: active\nchangedAt: 2026-11-17T12:00:00Z\n",
    );
    const read = await new HostedWorkspaceFileRepository(dir).findByName(
      "edge-dns",
    );
    assert(read.kind === "found");
    assertEquals(read.workspace.changedAt, "2026-11-17T12:00:00.000Z");
  });
});

Deno.test("HostedWorkspaceFileRepository: a suspend and a resume of a workspace in workspaces/ write the bytes an older host wrote", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    const path = join(dir, "edge-dns.wanted.yaml");
    const created = HostedWorkspace.create(
      "edge-dns",
      "alice",
      new Date("2026-11-17T10:00:00.000Z"),
    );
    await repo.save(created.suspend(new Date("2026-11-17T11:00:00.000Z")));
    assertEquals(
      await Deno.readTextFile(path),
      "wanted: suspended\ncreator: alice\nchangedAt: '2026-11-17T11:00:00.000Z'\n",
    );
    await repo.save(created.resume(new Date("2026-11-17T12:00:00.000Z")));
    assertEquals(
      await Deno.readTextFile(path),
      "wanted: active\ncreator: alice\nchangedAt: '2026-11-17T12:00:00.000Z'\n",
    );
  });
});

Deno.test("HostedWorkspaceFileRepository: a folder is written and read back, and one that is not absolute is unreadable", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    const folder = join(dir, "elsewhere", "edge-dns");
    const workspace = HostedWorkspace.active("edge-dns").withFolder(folder);
    await repo.save(workspace);
    const read = await repo.findByName("edge-dns");
    assert(read.kind === "found");
    assert(read.workspace.equals(workspace));
    assertEquals(read.workspace.folder, folder);

    await Deno.writeTextFile(
      join(dir, "edge-dns.wanted.yaml"),
      "wanted: active\nfolder: repos/edge-dns\n",
    );
    assertStringIncludes(
      await unreadableReason(repo, "edge-dns"),
      "folder: must be an absolute path",
    );
  });
});

Deno.test("HostedWorkspaceFileRepository: a repoId is written and read back, a workspace without one writes no key, and an empty one is unreadable", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    const folder = join(dir, "elsewhere", "edge-dns");
    const made = HostedWorkspace.create("edge-dns", "alice", new Date())
      .withFolder(folder).withRepoId("repo-1");
    await repo.save(made);
    const read = await repo.findByName("edge-dns");
    assert(read.kind === "found");
    assert(read.workspace.equals(made));
    assertEquals(read.workspace.repoId, "repo-1");

    await repo.save(made.withRepoId(null));
    const written = parseYaml(
      await Deno.readTextFile(join(dir, "edge-dns.wanted.yaml")),
    ) as Record<string, unknown>;
    assert(!("repoId" in written));

    await Deno.writeTextFile(
      join(dir, "edge-dns.wanted.yaml"),
      `wanted: active\nfolder: ${folder}\nrepoId: ""\n`,
    );
    assertStringIncludes(await unreadableReason(repo, "edge-dns"), "repoId");
  });
});

Deno.test("HostedWorkspaceFileRepository: start attached is written and read back, a workspace without one writes no key, and any other start is unreadable", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    const folder = join(dir, "elsewhere", "edge-dns");
    const attached = HostedWorkspace.fromRecord({
      name: "edge-dns",
      creator: null,
      wanted: "active",
      changedAt: new Date().toISOString(),
      folder,
      start: "attached",
    });
    await repo.save(attached);
    const read = await repo.findByName("edge-dns");
    assert(read.kind === "found");
    assert(read.workspace.equals(attached));
    assertEquals(read.workspace.start, "attached");

    await repo.save(attached.resume(new Date()));
    const written = parseYaml(
      await Deno.readTextFile(join(dir, "edge-dns.wanted.yaml")),
    ) as Record<string, unknown>;
    assert(!("start" in written));

    for (const start of ["detached", "1", '""']) {
      await Deno.writeTextFile(
        join(dir, "edge-dns.wanted.yaml"),
        `wanted: active\nfolder: ${folder}\nstart: ${start}\n`,
      );
      assertStringIncludes(await unreadableReason(repo, "edge-dns"), "start");
    }
  });
});

Deno.test("HostedWorkspaceFileRepository: a missing file is absent and removing it again is fine", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    assertEquals(await repo.findByName("edge-dns"), { kind: "absent" });
    await repo.save(HostedWorkspace.active("edge-dns"));
    await repo.remove("edge-dns");
    await repo.remove("edge-dns");
    assertEquals(await repo.findByName("edge-dns"), { kind: "absent" });
  });
});

Deno.test("HostedWorkspaceFileRepository: a file that cannot be used is unreadable with the reason, never a default", async () => {
  await withTempDir(async (dir) => {
    const repo = new HostedWorkspaceFileRepository(dir);
    const path = join(dir, "edge-dns.wanted.yaml");

    await Deno.writeTextFile(path, "wanted: [active\n");
    assertStringIncludes(
      await unreadableReason(repo, "edge-dns"),
      "not valid YAML",
    );

    await Deno.writeTextFile(path, "wanted: paused\n");
    const reason = await unreadableReason(repo, "edge-dns");
    assertStringIncludes(reason, path);
    assertStringIncludes(reason, "wanted:");

    await Deno.writeTextFile(path, "wanted: active\nwnated: suspended\n");
    await unreadableReason(repo, "edge-dns");

    await Deno.writeTextFile(path, "");
    await unreadableReason(repo, "edge-dns");

    await Deno.writeFile(path, new Uint8Array([0xff, 0xfe, 0x00]));
    await unreadableReason(repo, "edge-dns");

    await Deno.writeTextFile(
      path,
      `wanted: active\ncreator: ${"a".repeat(MAX_WANTED_FILE_BYTES)}\n`,
    );
    assertStringIncludes(
      await unreadableReason(repo, "edge-dns"),
      `larger than ${MAX_WANTED_FILE_BYTES} bytes`,
    );

    await Deno.remove(path);
    await Deno.mkdir(path);
    assertStringIncludes(
      await unreadableReason(repo, "edge-dns"),
      "not a regular file",
    );
  });
});

Deno.test("hostedWorkspaceFileOf: names the workspace of a wanted or status file and nothing else", () => {
  assertEquals(hostedWorkspaceFileOf(wantedFileName("edge-dns")), {
    name: "edge-dns",
    kind: "wanted",
  });
  assertEquals(hostedWorkspaceFileOf(statusFileName("edge-dns")), {
    name: "edge-dns",
    kind: "status",
  });
  assertEquals(hostedWorkspaceFileOf("edge-dns"), null);
  assertEquals(hostedWorkspaceFileOf("Edge.wanted.yaml"), null);
  assertEquals(hostedWorkspaceFileOf(".wanted.yaml"), null);
  assertEquals(hostedWorkspaceFileOf("edge-dns.wanted.yml"), null);
  assertEquals(hostedWorkspaceFileOf("edge-dns.retry.yaml"), null);
});

Deno.test("HostedWorkspaceFileRepository: an owner's attach and detach read back as records it still holds", async () => {
  await withTempDir(async (dir) => {
    const repository = new HostedWorkspaceFileRepository(dir);
    const folder = join(dir, "edge-dns");
    const attached = HostedWorkspace.active("edge-dns").attach(
      folder,
      new Date("2026-12-01T10:00:00.000Z"),
    );
    await repository.save(attached);
    const read = await repository.findByName("edge-dns");
    assert(read.kind === "found");
    assert(read.workspace.equals(attached));
    assert(read.workspace.heldBy(attached.changedAt!));
    const detached = read.workspace.detach(
      new Date("2026-12-01T11:00:00.000Z"),
    );
    await repository.save(detached);
    const after = await repository.findByName("edge-dns");
    assert(after.kind === "found");
    assertEquals(after.workspace.wanted, "suspended");
    assert(after.workspace.heldBy(detached.changedAt!));
  });
});
