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
import {
  attachedEnvFile,
  attachedEnvFileOf,
  type AttachedEnvRead,
  MAX_ATTACHED_ENV_BYTES,
  readAttachedEnvFile,
} from "./attached_env_file.ts";
import { hostedWorkspaceFileOf } from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";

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

const PRIVATE = {
  checkPrivate: () => Promise.resolve({ ok: true } as const),
  os: "linux",
} as const;

const noSymlinks = Deno.build.os === "windows";

async function writeAttached(stateDir: string, text: string): Promise<string> {
  const path = attachedEnvFile(stateDir, "edge-dns");
  await Deno.writeTextFile(path, text);
  return path;
}

function refusal(read: AttachedEnvRead): string {
  if (read.kind !== "refused") {
    throw new Error(`expected a refusal, got ${read.kind}`);
  }
  return read.reason;
}

Deno.test("readAttachedEnvFile: no file is none", async () => {
  await withTempDir(async (stateDir) => {
    assertEquals(await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE), {
      kind: "none",
    });
  });
});

Deno.test("readAttachedEnvFile: reads every variable of a private file, host-controlled names included", async () => {
  await withTempDir(async (stateDir) => {
    await writeAttached(
      stateDir,
      '{"PATH":"/usr/bin","AWS_PROFILE":"ops","SWAMP_HOME":"/elsewhere","SWAMP_DATASTORE":"s3:other","__proto__":"kept"}',
    );
    const read = await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE);
    assert(read.kind === "found");
    assertEquals(
      Object.entries(read.env),
      [
        ["PATH", "/usr/bin"],
        ["AWS_PROFILE", "ops"],
        ["SWAMP_HOME", "/elsewhere"],
        ["SWAMP_DATASTORE", "s3:other"],
        ["__proto__", "kept"],
      ],
    );
  });
});

Deno.test("readAttachedEnvFile: refuses what is not a JSON object of strings, naming at most the variable", async () => {
  await withTempDir(async (stateDir) => {
    const cases: [string, string][] = [
      ["TOKEN=secret", "not valid JSON"],
      ['["secret"]', "not a JSON object"],
      ["null", "not a JSON object"],
      ['{"TOKEN": 42}', "TOKEN is not a string"],
      ['{"A=B": "secret"}', "variable name"],
      ['{"": "secret"}', "variable name"],
      ['{"TOKEN": "sec\\u0000ret"}', "TOKEN holds a NUL"],
    ];
    for (const [text, expected] of cases) {
      await writeAttached(stateDir, text);
      const reason = refusal(
        await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE),
      );
      assertStringIncludes(reason, expected);
      assertEquals(reason.includes("secret"), false, reason);
    }
  });
});

Deno.test("readAttachedEnvFile: refuses a file others can read, naming the fix", async () => {
  await withTempDir(async (stateDir) => {
    const path = await writeAttached(stateDir, '{"TOKEN":"secret"}');
    const read = await readAttachedEnvFile(stateDir, "edge-dns", {
      os: "linux",
      checkPrivate: (p) =>
        Promise.resolve({
          ok: false,
          reason: `'${p}' has insecure permissions (0o644). ` +
            `Run 'chmod 600 ${p}' to fix.`,
        }),
    });
    assertEquals(read, {
      kind: "refused",
      path,
      reason:
        "it has insecure permissions (0o644); let only its owner read it (chmod 600)",
    });
  });
});

Deno.test("readAttachedEnvFile: a file at the 256 KiB limit is read, one byte over is refused unread", async () => {
  await withTempDir(async (stateDir) => {
    const at = (bytes: number) =>
      JSON.stringify({ V: "x".repeat(bytes - '{"V":""}'.length) });
    await writeAttached(stateDir, at(MAX_ATTACHED_ENV_BYTES));
    const read = await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE);
    assert(read.kind === "found");
    await writeAttached(stateDir, at(MAX_ATTACHED_ENV_BYTES + 1));
    let checked = false;
    const over = await readAttachedEnvFile(stateDir, "edge-dns", {
      ...PRIVATE,
      checkPrivate: () => {
        checked = true;
        return Promise.resolve({ ok: true });
      },
    });
    assertStringIncludes(refusal(over), `${MAX_ATTACHED_ENV_BYTES} bytes`);
    assertEquals(checked, false);
  });
});

Deno.test({
  name: "readAttachedEnvFile: refuses a symbolic link in place of the file",
  ignore: noSymlinks,
  fn: async () => {
    await withTempDir(async (dir) => {
      const stateDir = join(dir, "host");
      await Deno.mkdir(stateDir);
      const elsewhere = join(dir, "elsewhere.json");
      await Deno.writeTextFile(elsewhere, '{"TOKEN":"secret"}');
      await Deno.symlink(elsewhere, attachedEnvFile(stateDir, "edge-dns"), {
        type: "file",
      });
      const reason = refusal(
        await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE),
      );
      assertStringIncludes(reason, "symbolic link");
      assertEquals(reason.includes("secret"), false);
    });
  },
});

Deno.test({
  name: "readAttachedEnvFile: refuses a directory where the file should be",
  fn: async () => {
    await withTempDir(async (stateDir) => {
      await Deno.mkdir(attachedEnvFile(stateDir, "edge-dns"));
      assertStringIncludes(
        refusal(await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE)),
        "not a regular file",
      );
    });
  },
});

Deno.test("attachedEnvFileOf: names the workspace of an environment file and nothing else", () => {
  assertEquals(attachedEnvFileOf("edge-dns.env.json"), "edge-dns");
  assertEquals(attachedEnvFileOf("edge-dns.wanted.yaml"), null);
  assertEquals(attachedEnvFileOf("../x.env.json"), null);
  assertEquals(attachedEnvFileOf(".env.json"), null);
  assertEquals(hostedWorkspaceFileOf("edge-dns.env.json"), null);
});
