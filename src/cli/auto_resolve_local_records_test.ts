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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { createLocalRecordPolicy } from "./auto_resolve_local_records.ts";

async function withSharedLockfile(
  entries: Record<string, unknown>,
  fn: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "upstream_extensions.json");
    await Deno.writeTextFile(path, JSON.stringify(entries));
    await fn(path);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

const pinned = {
  version: "2026.01.01.1",
  pulledAt: "2026-01-01T00:00:00.000Z",
  files: [],
};

Deno.test("createLocalRecordPolicy: classifies the target by repo trust and its dependencies apart", async () => {
  await withSharedLockfile({}, async (shared) => {
    const policy = createLocalRecordPolicy({
      sharedLockfilePath: () => shared,
      repoTrustedCollectives: () => ["swamp"],
    });
    assertEquals(
      await policy.classify([
        { name: "@swamp/aws", version: "1" },
        { name: "@acme/lib", version: "2" },
      ], "@swamp/aws"),
      [
        {
          name: "@swamp/aws",
          version: "1",
          reason: "repo_trusted",
          shareable: true,
        },
        {
          name: "@acme/lib",
          version: "2",
          reason: "dependency",
          shareable: true,
        },
      ],
    );
    assertEquals(policy.pullShares(), true);
  });
});

Deno.test("createLocalRecordPolicy: a collective trusted only through the login stays local", async () => {
  await withSharedLockfile({}, async (shared) => {
    const policy = createLocalRecordPolicy({
      sharedLockfilePath: () => shared,
      repoTrustedCollectives: () => ["swamp"],
    });
    const [record] = await policy.classify(
      [{ name: "@acme/tool", version: "3" }],
      "@acme/tool",
    );
    assertEquals(record.reason, "login_trusted");
  });
});

Deno.test("createLocalRecordPolicy: a name the team's lockfile pins is already pinned", async () => {
  await withSharedLockfile({ "@swamp/aws": pinned }, async (shared) => {
    const policy = createLocalRecordPolicy({
      sharedLockfilePath: () => shared,
      repoTrustedCollectives: () => ["swamp"],
    });
    const [record] = await policy.classify(
      [{ name: "@swamp/aws", version: "2026.01.01.1" }],
      "@swamp/aws",
    );
    assertEquals(record.reason, "already_pinned");
  });
});

Deno.test("createLocalRecordPolicy: with the base unresolved nothing is shareable", async () => {
  const policy = createLocalRecordPolicy({
    sharedLockfilePath: () => undefined,
    repoTrustedCollectives: () => ["swamp"],
  });
  const [record] = await policy.classify(
    [{ name: "@swamp/aws", version: "1" }],
    "@swamp/aws",
  );
  assertEquals(record, {
    name: "@swamp/aws",
    version: "1",
    reason: "repo_trusted",
    shareable: false,
  });
  assertEquals(policy.pullShares(), false);
});
