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
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import {
  ProfileFileRepository,
  readsBackAs,
} from "./profile_file_repository.ts";

async function withDir(
  body: (dir: string, repository: ProfileFileRepository) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await body(dir, new ProfileFileRepository(dir));
  } finally {
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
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

Deno.test("ProfileFileRepository: a file whose profiles share settings is read and never edited", async () => {
  const forms = {
    alias: `  staging: &base\n    server: ${STAGING}\n  prod: *base\n`,
    aliased: `  prod: &own\n    server: ${STAGING}\n  staging: *own\n`,
    merge: `  staging: &base\n    server: ${STAGING}\n  prod:\n    <<: *base\n`,
    inline:
      `  staging:\n    server: ${STAGING}\n  prod:\n    <<: {server: ${STAGING}}\n`,
    value: `  staging:\n    server: &s ${STAGING}\n  prod:\n    server: *s\n`,
  };
  for (const [form, body] of Object.entries(forms)) {
    await withDir(async (_dir, repository) => {
      const text = `profiles:\n${body}`;
      await Deno.writeTextFile(repository.path, text);
      for (const name of ["prod", "staging"]) {
        const settings = (await repository.find(name))?.settings;
        assertEquals(settings, { server: STAGING }, form);
      }
      const edits = [
        () => repository.update("prod", { server: PROD }),
        () => repository.update("staging", { caCert: null }),
        () => repository.update("new", { server: PROD }),
        () => repository.remove("prod"),
        () => repository.remove("staging"),
      ];
      for (const edit of edits) {
        const error = await assertRejects(edit, UserError, "by hand", form);
        assertEquals(error.code, "profiles_shared", form);
      }
      assertEquals(await Deno.readTextFile(repository.path), text, form);
    });
  }
});

Deno.test("ProfileFileRepository: what update returns is what a later read finds, and no other profile changes", async () => {
  const edits = [
    { description: "live" },
    { server: PROD },
    { caCert: null, description: "x" },
    { server: null, telemetry: "disabled" as const },
  ];
  for (
    const body of [
      `    server: ${STAGING}\n    caCert: c\n`,
      "",
      "    # empty\n",
    ]
  ) {
    for (const edit of edits) {
      await withDir(async (_dir, repository) => {
        await Deno.writeTextFile(
          repository.path,
          `profiles:\n  prod:\n${body}  staging:\n    server: ${STAGING}\n`,
        );
        const before = (await repository.find("prod"))?.settings;
        const returned = await repository.update("prod", edit);
        const label = JSON.stringify({ body, edit });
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
        assertEquals(
          (await repository.find("staging"))?.settings,
          { server: STAGING },
          label,
        );
      });
    }
  }
});

Deno.test("ProfileFileRepository: update repairs a value typed wrong by hand", async () => {
  for (const fix of [{ timeoutMs: 5000 }, { timeoutMs: null }]) {
    await withDir(async (_dir, repository) => {
      await Deno.writeTextFile(
        repository.path,
        `profiles:\n  prod:\n    server: ${PROD}\n    timeoutMs: "5s"\n`,
      );
      await assertRejects(() => repository.find("prod"), UserError);
      await assertRejects(
        () => repository.update("prod", { description: "x" }),
        UserError,
        "timeoutMs",
      );
      await repository.update("prod", fix);
      assertEquals((await repository.find("prod"))?.settings, {
        server: PROD,
        ...(fix.timeoutMs === null ? {} : { timeoutMs: 5000 }),
      });
    });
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

Deno.test("ProfileFileRepository: a name typed without quotes is the entry an edit acts on", async () => {
  for (
    const [typed, name] of [["9", "9"], ["true", "true"], ["1.5", "1.5"], [
      "0x10",
      "16",
    ], ['"9"', "9"]]
  ) {
    await withDir(async (_dir, repository) => {
      const text =
        `profiles:\n  ${typed}:\n    server: ${PROD}\n  other:\n    server: ${STAGING}\n`;
      await Deno.writeTextFile(repository.path, text);
      await repository.update(name, { description: "x" });
      assertEquals((await repository.find(name))?.settings, {
        server: PROD,
        description: "x",
      }, typed);
      assertEquals((await repository.names()).length, 2, typed);
      assertEquals(await repository.remove(name), true, typed);
      assertEquals(await repository.names(), ["other"], typed);
      assertEquals(await repository.remove(name), false, typed);
    });
  }
});

Deno.test("ProfileFileRepository: a file already holding both spellings keeps the one a read answers from", async () => {
  await withDir(async (_dir, repository) => {
    const text =
      `profiles:\n  9:\n    server: ${STAGING}\n  "9":\n    server: ${PROD}\n`;
    await Deno.writeTextFile(repository.path, text);
    await repository.update("9", { description: "x" });
    const settings = { server: PROD, description: "x" };
    assertEquals((await repository.find("9"))?.settings, settings);
    // the hidden entry would answer again if the other were removed by hand
    const left = await Deno.readTextFile(repository.path);
    assertEquals(left.includes(STAGING), false);
    await Deno.writeTextFile(repository.path, text);
    await repository.remove("9");
    assertEquals(await repository.names(), []);
  });
});

Deno.test("readsBackAs: any lost, changed or added setting is a difference, and order is not", () => {
  const file = { a: { server: PROD, timeoutMs: 5 }, b: null };
  assert(readsBackAs({ b: null, a: { timeoutMs: 5, server: PROD } }, file));
  for (
    const read of [
      { a: { timeoutMs: 5 }, b: null },
      { a: { server: STAGING, timeoutMs: 5 }, b: null },
      { a: { server: PROD, timeoutMs: "5" }, b: null },
      { a: { server: PROD, timeoutMs: 5 } },
      { a: { server: PROD, timeoutMs: 5 }, b: {} },
      { ...file, c: {} },
    ]
  ) assertEquals(readsBackAs(read, file), false, JSON.stringify(read));
});
