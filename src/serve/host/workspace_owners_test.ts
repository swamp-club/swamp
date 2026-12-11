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
import { HostedWorkspace } from "../../domain/serve/hosted_workspace.ts";
import { tryWorkspaceOwnerLock } from "../../infrastructure/persistence/workspace_owner_lock.ts";
import { attachedEnvFile } from "./attached_env_file.ts";
import { checkOwners, namesNeedingOwner } from "./workspace_owners.ts";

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

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

const record = (wanted: "active" | "suspended", start: "attached" | null) =>
  HostedWorkspace.fromRecord({
    name: "edge-dns",
    creator: null,
    wanted,
    changedAt: null,
    start,
  });

Deno.test("namesNeedingOwner: a found active attached record, or one kept across an unreadable read", () => {
  const reads = new Map([
    ["attached", {
      kind: "found" as const,
      workspace: record("active", "attached"),
    }],
    ["suspended", {
      kind: "found" as const,
      workspace: record("suspended", "attached"),
    }],
    ["plain", { kind: "found" as const, workspace: record("active", null) }],
    ["unreadable", { kind: "unreadable" as const, reason: "bad" }],
    ["vanished", { kind: "vanished" as const }],
  ]);
  assertEquals(namesNeedingOwner(reads), ["attached"]);
  assertEquals(
    namesNeedingOwner(
      reads,
      (name) => name === "unreadable" ? record("active", "attached") : null,
    ),
    ["attached", "unreadable"],
  );
});

Deno.test("checkOwners: a lock another handle holds is owned and its environment file is kept", async () => {
  await withTempDir(async (dir) => {
    const owner = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(owner !== null);
    try {
      await Deno.writeTextFile(attachedEnvFile(dir, "edge-dns"), "{}");
      const check = await checkOwners(dir, ["edge-dns"]);
      assertEquals([...check.owners], [["edge-dns", "owned"]]);
      await check.finish();
      assert(await exists(attachedEnvFile(dir, "edge-dns")));
    } finally {
      owner.release();
    }
  });
});

Deno.test("checkOwners: a free lock is ownerless, held until finish removes the environment file and releases it", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(attachedEnvFile(dir, "edge-dns"), "{}");
    const check = await checkOwners(dir, ["edge-dns"]);
    assertEquals([...check.owners], [["edge-dns", "ownerless"]]);
    assertEquals(await tryWorkspaceOwnerLock(dir, "edge-dns"), null);
    assert(await exists(attachedEnvFile(dir, "edge-dns")));
    await check.finish();
    assertEquals(await exists(attachedEnvFile(dir, "edge-dns")), false);
    const after = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(after !== null, "released");
    after.release();
  });
});

Deno.test("checkOwners: an environment file with no workspace needing an owner is checked too, and removed only when its lock is free", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(attachedEnvFile(dir, "gone"), "{}");
    await Deno.writeTextFile(attachedEnvFile(dir, "writing"), "{}");
    await Deno.writeTextFile(join(dir, "other.json"), "{}");
    const owner = await tryWorkspaceOwnerLock(dir, "writing");
    assert(owner !== null);
    try {
      const check = await checkOwners(dir, []);
      assertEquals([...check.owners], [
        ["gone", "ownerless"],
        ["writing", "owned"],
      ]);
      await check.finish();
      assertEquals(await exists(attachedEnvFile(dir, "gone")), false);
      assert(await exists(attachedEnvFile(dir, "writing")));
      assert(await exists(join(dir, "other.json")));
    } finally {
      owner.release();
    }
  });
});

Deno.test("checkOwners: release lets every lock go without removing anything", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(attachedEnvFile(dir, "edge-dns"), "{}");
    const check = await checkOwners(dir, ["edge-dns"]);
    check.release();
    assert(await exists(attachedEnvFile(dir, "edge-dns")));
    const after = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(after !== null);
    after.release();
  });
});
