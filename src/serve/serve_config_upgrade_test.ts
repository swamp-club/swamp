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

import { assertEquals, assertThrows } from "@std/assert";
import { parse as parseYaml } from "@std/yaml";
import { join } from "@std/path";
import {
  addFederationMember,
  newFederationMemberFile,
  ServeConfigEditRefused,
  stampVersion2,
  writeServeConfig,
} from "./serve_config_upgrade.ts";

const COMMENTED = `# serve for the eu edge
port: 9090 # fixed by the load balancer

auth:
  mode: token   # keep in step with ops
  admins: ['alice', "bob"]
max-run-duration: "6h"
`;

Deno.test("stampVersion2: puts version: 2 first and keeps every other byte", () => {
  assertEquals(stampVersion2(COMMENTED), `version: 2\n${COMMENTED}`);
});

Deno.test("stampVersion2: an explicit version: 1 line becomes version: 2 in place", () => {
  const text = "port: 1\nversion: 1 # was default\nhost: 0.0.0.0\n";
  assertEquals(stampVersion2(text), "port: 1\nversion: 2\nhost: 0.0.0.0\n");
});

Deno.test("stampVersion2: goes after a document marker", () => {
  assertEquals(
    stampVersion2("---\nport: 1\n"),
    "---\nversion: 2\nport: 1\n",
  );
});

Deno.test("stampVersion2: a version 2 file is returned unchanged, so a second run changes nothing", () => {
  const once = stampVersion2(COMMENTED);
  assertEquals(stampVersion2(once), once);
});

Deno.test("stampVersion2: refuses another version, a non-mapping and an empty edit it cannot make cleanly", () => {
  assertThrows(() => stampVersion2("version: 3\n"), ServeConfigEditRefused);
  assertThrows(() => stampVersion2("- a\n- b\n"), ServeConfigEditRefused);
  assertThrows(() => stampVersion2("{port: 1}"), ServeConfigEditRefused);
});

Deno.test("addFederationMember: appends the block and keeps the rest", () => {
  const stamped = stampVersion2(COMMENTED);
  const text = addFederationMember(
    stamped,
    "https://hub.example",
    "join-token.txt",
  );
  assertEquals(
    text,
    `${stamped}federation:\n  hub: "https://hub.example"\n  join-token-file: "join-token.txt"\n`,
  );
  assertEquals(parseYaml(text), {
    ...(parseYaml(stamped) as Record<string, unknown>),
    federation: {
      hub: "https://hub.example",
      "join-token-file": "join-token.txt",
    },
  });
});

Deno.test("addFederationMember: adds the missing final newline first", () => {
  assertEquals(
    addFederationMember("version: 2\nport: 1", "https://h", "t"),
    'version: 2\nport: 1\nfederation:\n  hub: "https://h"\n  join-token-file: "t"\n',
  );
});

Deno.test("addFederationMember: refuses a version 1 file and an existing federation block", () => {
  assertThrows(
    () => addFederationMember("port: 1\n", "https://h", "t"),
    ServeConfigEditRefused,
  );
  assertThrows(
    () =>
      addFederationMember(
        "version: 2\nfederation:\n  role: hub\n",
        "https://h",
        "t",
      ),
    ServeConfigEditRefused,
  );
});

Deno.test("newFederationMemberFile: a minimal version 2 member file", () => {
  assertEquals(
    parseYaml(newFederationMemberFile("https://hub.example", "secrets/join")),
    {
      version: 2,
      federation: {
        hub: "https://hub.example",
        "join-token-file": "secrets/join",
      },
    },
  );
});

Deno.test("addFederationMember: a value YAML would misread is quoted", () => {
  const text = newFederationMemberFile("https://h", "a: b #c");
  assertEquals(
    (parseYaml(text) as { federation: Record<string, string> }).federation[
      "join-token-file"
    ],
    "a: b #c",
  );
});

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-yaml-write-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test({
  name:
    "writeServeConfig: a rewrite keeps the file's mode, so a serve.yaml holding secrets stays private",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withDir(async (dir) => {
      const path = join(dir, "serve.yaml");
      await Deno.writeTextFile(path, "port: 1\n");
      await Deno.chmod(path, 0o600);
      await writeServeConfig(path, "version: 2\nport: 1\n");
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
      assertEquals(await Deno.readTextFile(path), "version: 2\nport: 1\n");
    }),
});

Deno.test({
  name:
    "writeServeConfig: a symlinked serve.yaml is written through to its target and stays a link",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withDir(async (dir) => {
      const target = join(dir, "mounted.yaml");
      const link = join(dir, "serve.yaml");
      await Deno.writeTextFile(target, "port: 1\n");
      await Deno.chmod(target, 0o640);
      await Deno.symlink(target, link, { type: "file" });
      await writeServeConfig(link, "version: 2\nport: 1\n");
      assertEquals((await Deno.lstat(link)).isSymlink, true);
      assertEquals(await Deno.readTextFile(target), "version: 2\nport: 1\n");
      assertEquals((await Deno.stat(target)).mode! & 0o777, 0o640);
    }),
});

Deno.test("writeServeConfig: a new file gets its directory created", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "deploy", "serve.yaml");
    await writeServeConfig(path, "version: 2\n");
    assertEquals(await Deno.readTextFile(path), "version: 2\n");
  });
});
