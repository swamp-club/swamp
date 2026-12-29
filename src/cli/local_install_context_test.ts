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
import { getLogger } from "@logtape/logtape";
import { buildLocalInstallContext } from "./local_install_context.ts";
import { LockfileRepository } from "../infrastructure/persistence/lockfile_repository.ts";

async function build(
  pinnedEntry: Parameters<typeof buildLocalInstallContext>[0]["pinnedEntry"],
) {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_local_ctx_" });
  try {
    return {
      repoDir,
      ...buildLocalInstallContext({
        name: "@acme/a",
        repoDir,
        pinnedEntry,
        teamInstalled: ["@acme/a", "@acme/dep"],
        lockfileRepository: await LockfileRepository.create(
          join(repoDir, "upstream_extensions.json"),
        ),
        force: true,
        getExtension: () => Promise.resolve(null),
        downloadArchive: () => Promise.resolve(new Uint8Array()),
        getChecksum: () => Promise.resolve(null),
        logger: getLogger(["test"]),
        installPolicy: null,
      }),
    };
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("buildLocalInstallContext: installs at the entry's pin, leaving team-recorded dependencies alone", async () => {
  const { repoDir, ref, ctx } = await build({
    version: "2026.01.01.1",
    pulledAt: "x",
    files: [".claude/skills/a/SKILL.md"],
    checksum: "sha256:abc",
    channel: "beta",
  });
  assertEquals(ref, { name: "@acme/a", version: "2026.01.01.1" });
  assertEquals([...ctx.alreadyPulled], ["@acme/dep"]);
  assertEquals(ctx.force, true);
  assertEquals(ctx.expectedChecksum, "sha256:abc");
  assertEquals(ctx.channel, "beta");
  assertEquals(ctx.skillsDirs, [join(repoDir, ".claude/skills")]);
  assertEquals(ctx.dependencySkillsDirs, [
    join(repoDir, ".swamp", "pulled-extensions", "skills"),
  ]);
});

Deno.test("buildLocalInstallContext: with no recorded skill dirs, skills go to the pulled skills dir", async () => {
  const { repoDir, ref, ctx } = await build(null);
  assertEquals(ref.version, null);
  assertEquals(ctx.skillsDirs, [
    join(repoDir, ".swamp", "pulled-extensions", "skills"),
  ]);
});
