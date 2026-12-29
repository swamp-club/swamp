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
import { join, resolve } from "@std/path";
import {
  attachedEnvFile,
  attachedEnvFileOf,
  attachedEnvOf,
  type AttachedEnvRead,
  MAX_ATTACHED_ENV_BYTES,
  readAttachedEnvFile,
  removeAttachedEnvFile,
  writeAttachedEnvFile,
} from "./attached_env_file.ts";
import { UserError } from "../../domain/errors.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import { SERVE_ENV_MAP } from "../serve_env_map.ts";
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

Deno.test("attachedEnvOf: an attach with --no-telemetry turns telemetry off for the workspace, and the shell's own opt-out is kept", () => {
  assertEquals(
    attachedEnvOf({}, "/repo", { telemetryOff: true }).SWAMP_NO_TELEMETRY,
    "1",
  );
  assertEquals(attachedEnvOf({}, "/repo").SWAMP_NO_TELEMETRY, undefined);
  assertEquals(attachedEnvOf({ DO_NOT_TRACK: "1" }, "/repo").DO_NOT_TRACK, "1");
});

Deno.test("attachedEnvOf: leaves out the gate, every serve setting but SWAMP_CA_CERT and the OAuth client secret, in any case", () => {
  const shell: Record<string, string> = {
    PATH: "/usr/bin",
    AWS_PROFILE: "ops",
    [SERVE_VIA_HOST_GATE_VARIABLE]: "1",
    swamp_oauth_client_secret: "s3cret",
    SWAMP_OAUTH_CLIENT_SECRET_FILE: "/run/secret",
    SWAMP_CA_CERT: "/etc/ca.pem",
  };
  for (const name of Object.values(SERVE_ENV_MAP)) shell[name] ??= "x";
  const env = attachedEnvOf(shell, "/repo");
  assertEquals(Object.keys(env).sort(), [
    "AWS_PROFILE",
    "PATH",
    "SWAMP_CA_CERT",
  ]);
});

Deno.test("attachedEnvOf: a relative SWAMP_CA_CERT or SWAMP_API_KEY_FILE is resolved against the foreground's folder, others are kept as they are", () => {
  const cwd = resolve("/repo");
  const env = attachedEnvOf({
    SWAMP_CA_CERT: "certs/ca.pem",
    SWAMP_API_KEY_FILE: "key",
    SWAMP_HOME: "relative-home",
    EMPTY: "",
    SWAMP_API_KEY: "",
  }, cwd);
  assertEquals(env.SWAMP_CA_CERT, join(cwd, "certs", "ca.pem"));
  assertEquals(env.SWAMP_API_KEY_FILE, join(cwd, "key"));
  assertEquals(env.SWAMP_HOME, "relative-home");
  assertEquals(env.EMPTY, "");
});

Deno.test("writeAttachedEnvFile: the host reads back what the owner wrote, a variable named __proto__ included, and removing it leaves none", async () => {
  await withTempDir(async (stateDir) => {
    const env = attachedEnvOf({ PATH: "/usr/bin", ["__proto__"]: "kept" }, "/");
    await writeAttachedEnvFile(stateDir, "edge-dns", env);
    const read = await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE);
    assert(read.kind === "found");
    assertEquals(Object.entries(read.env), [
      ["PATH", "/usr/bin"],
      ["__proto__", "kept"],
    ]);
    await removeAttachedEnvFile(stateDir, "edge-dns");
    await removeAttachedEnvFile(stateDir, "edge-dns");
    assertEquals(
      (await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE)).kind,
      "none",
    );
  });
});

Deno.test({
  name: "writeAttachedEnvFile: the file is readable by its user only",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (stateDir) => {
      await writeAttachedEnvFile(stateDir, "edge-dns", { PATH: "/usr/bin" });
      const info = await Deno.stat(attachedEnvFile(stateDir, "edge-dns"));
      assertEquals((info.mode ?? 0) & 0o077, 0);
    });
  },
});

Deno.test("writeAttachedEnvFile: an environment over the host's limit is refused and nothing is written", async () => {
  await withTempDir(async (stateDir) => {
    const error = await assertRejects(
      () =>
        writeAttachedEnvFile(stateDir, "edge-dns", {
          BIG: "x".repeat(MAX_ATTACHED_ENV_BYTES),
        }),
      UserError,
    );
    assertStringIncludes(error.message, `${MAX_ATTACHED_ENV_BYTES} bytes`);
    assertEquals(
      (await readAttachedEnvFile(stateDir, "edge-dns", PRIVATE)).kind,
      "none",
    );
  });
});
