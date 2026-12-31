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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { ProfileFileRepository } from "./profile_file_repository.ts";

async function withDir(
  body: (dir: string, repository: ProfileFileRepository) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await body(dir, new ProfileFileRepository(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const PROD = "wss://prod.example:9090";

Deno.test("ProfileFileRepository: a missing file holds no profiles and is not created by reading", async () => {
  await withDir(async (dir, repository) => {
    assertEquals(await repository.list(), []);
    assertEquals(await repository.find("prod"), undefined);
    assertEquals([...Deno.readDirSync(dir)], []);
  });
});

Deno.test("ProfileFileRepository: update creates, merges and removes settings", async () => {
  await withDir(async (_dir, repository) => {
    await repository.update("prod", { server: PROD, caCert: "~/ca.pem" });
    await repository.update("prod", { telemetry: "disabled", caCert: null });
    const profile = await repository.find("prod");
    assertEquals(profile?.settings, { server: PROD, telemetry: "disabled" });
  });
});

Deno.test("ProfileFileRepository: update keeps comments and every other profile", async () => {
  await withDir(async (_dir, repository) => {
    await Deno.writeTextFile(
      repository.path,
      `# my servers
profiles:
  # ask Sam before using this
  prod:
    server: ${PROD} # behind the tunnel
    newerSetting: keep
  staging:
    server: wss://staging.example:9090
`,
    );
    await repository.update("staging", { logLevel: "debug" });
    await repository.update("prod", { timeoutMs: 5000 });
    const text = await Deno.readTextFile(repository.path);
    for (
      const kept of [
        "# my servers",
        "# ask Sam before using this",
        "# behind the tunnel",
        "newerSetting: keep",
        "logLevel: debug",
        "timeoutMs: 5000",
      ]
    ) assertStringIncludes(text, kept);
  });
});

Deno.test("ProfileFileRepository: a refused update writes nothing", async () => {
  await withDir(async (_dir, repository) => {
    await repository.update("prod", { server: PROD });
    const before = await Deno.readTextFile(repository.path);
    await assertRejects(
      () => repository.update("prod", { server: "ftp://x" }),
      UserError,
    );
    assertEquals(await Deno.readTextFile(repository.path), before);
  });
});

Deno.test("ProfileFileRepository: one invalid profile does not hide the others", async () => {
  await withDir(async (_dir, repository) => {
    await Deno.writeTextFile(
      repository.path,
      `profiles:\n  bad:\n    telemetry: "off"\n  good:\n    server: ${PROD}\n`,
    );
    const entries = await repository.list();
    assertEquals(entries.map(({ kind }) => kind), ["invalid", "valid"]);
    assertEquals((await repository.find("good"))?.settings.server, PROD);
    await assertRejects(() => repository.find("bad"), UserError, "telemetry");
  });
});

Deno.test("ProfileFileRepository: a malformed file is refused by name", async () => {
  await withDir(async (_dir, repository) => {
    for (const text of ["- a\n", "profiles: [a]\n", "profiles: {a: \n"]) {
      await Deno.writeTextFile(repository.path, text);
      await assertRejects(() => repository.list(), UserError, "profiles.yaml");
    }
  });
});

Deno.test("ProfileFileRepository: names from Object.prototype are not profiles", async () => {
  await withDir(async (_dir, repository) => {
    await repository.update("prod", { server: PROD });
    assertEquals(await repository.find("constructor"), undefined);
    assertEquals(await repository.remove("toString"), false);
  });
});

Deno.test("ProfileFileRepository: updates at once all land", async () => {
  await withDir(async (dir) => {
    const names = Array.from({ length: 8 }, (_, i) => `p${i}`);
    await Promise.all(
      names.map((name) =>
        new ProfileFileRepository(dir).update(name, { server: PROD })
      ),
    );
    assertEquals((await new ProfileFileRepository(dir).names()).sort(), names);
  });
});

Deno.test({
  name: "ProfileFileRepository: the file is readable by its owner alone",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withDir(async (dir, repository) => {
      await repository.update("prod", { server: PROD });
      const mode = (await Deno.stat(join(dir, "profiles.yaml"))).mode ?? 0;
      assertEquals(mode & 0o777, 0o600);
    });
  },
});

Deno.test("ProfileFileRepository: a file of comments alone keeps them", async () => {
  await withDir(async (_dir, repository) => {
    await Deno.writeTextFile(repository.path, "# ask Sam first\n");
    await repository.update("prod", { server: PROD });
    assertStringIncludes(
      await Deno.readTextFile(repository.path),
      "# ask Sam first",
    );
    assertEquals((await repository.find("prod"))?.settings.server, PROD);
  });
});

const STAGING = "wss://staging.example:9090";

Deno.test("ProfileFileRepository: what update returns is what a later read finds, however the profile is written", async () => {
  const forms = {
    alias: `  staging: &base\n    server: ${STAGING}\n  prod: *base\n`,
    merge:
      `  staging: &base\n    server: ${STAGING}\n    caCert: c\n  prod:\n    <<: *base\n`,
    anchored:
      `  prod: &own\n    server: ${STAGING}\n    caCert: c\n  staging: *own\n`,
    empty: `  prod:\n  staging:\n    server: ${STAGING}\n`,
  };
  const edits = [
    { description: "live" },
    { server: PROD },
    { caCert: null, description: "x" },
    { server: null, telemetry: "disabled" as const },
  ];
  for (const [form, text] of Object.entries(forms)) {
    for (const edit of edits) {
      await withDir(async (_dir, repository) => {
        await Deno.writeTextFile(repository.path, `profiles:\n${text}`);
        const before = (await repository.find("prod"))?.settings;
        const returned = await repository.update("prod", edit);
        const label = JSON.stringify({ form, edit });
        const expected = Object.fromEntries(
          Object.entries({ ...before, ...edit })
            .filter(([, value]) => value !== null),
        );
        assertEquals(returned.settings, expected, label);
        assertEquals(
          (await repository.find("prod"))?.settings,
          expected,
          label,
        );
      });
    }
  }
});

Deno.test("ProfileFileRepository: a merge key gives a profile the other's settings", async () => {
  await withDir(async (_dir, repository) => {
    await Deno.writeTextFile(
      repository.path,
      `profiles:\n  base: &b\n    server: ${PROD}\n    timeoutMs: 5\n  p:\n    <<: *b\n    timeoutMs: 9\n`,
    );
    const profile = await repository.find("p");
    assertEquals(profile?.settings, { server: PROD, timeoutMs: 9 });
    assertEquals(profile?.unknownKeys, []);
  });
});

Deno.test("ProfileFileRepository: removing a profile another reuses is refused and writes nothing", async () => {
  await withDir(async (_dir, repository) => {
    await Deno.writeTextFile(
      repository.path,
      `profiles:\n  base: &b\n    server: ${PROD}\n  p: *b\n`,
    );
    const before = await Deno.readTextFile(repository.path);
    await assertRejects(() => repository.remove("base"), UserError, "reuses");
    assertEquals(await Deno.readTextFile(repository.path), before);
    assertEquals(await repository.remove("p"), true);
  });
});

Deno.test("ProfileFileRepository: a profile that is no block of settings is refused, not replaced", async () => {
  await withDir(async (_dir, repository) => {
    for (const value of ["[a, b]", "text"]) {
      const text = `profiles:\n  prod: ${value}\n`;
      await Deno.writeTextFile(repository.path, text);
      await assertRejects(
        () => repository.update("prod", { server: PROD }),
        UserError,
      );
      assertEquals(await Deno.readTextFile(repository.path), text);
    }
  });
});
