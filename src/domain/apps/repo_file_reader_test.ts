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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  FILE_LIST_MAX_ENTRIES,
  FILE_READ_MAX_BYTES,
} from "@swamp-club/app-sdk/repo_files";
import {
  listRepoFiles,
  readRepoFile,
  RepoFileError,
} from "./repo_file_reader.ts";

async function withRepo(
  fn: (repo: string, outside: string) => Promise<void>,
): Promise<void> {
  const base = await Deno.makeTempDir({ prefix: "swamp-repo-files-" });
  const repo = join(base, "repo");
  const outside = join(base, "outside");
  await Deno.mkdir(join(repo, "theme"), { recursive: true });
  await Deno.mkdir(join(repo, ".git"), { recursive: true });
  await Deno.mkdir(outside, { recursive: true });
  await Deno.writeTextFile(join(repo, "theme", "a.css"), "body{}");
  await Deno.writeTextFile(join(repo, ".git", "config"), "[core]");
  await Deno.writeTextFile(join(outside, "secret.txt"), "outside");
  try {
    await fn(repo, outside);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(base, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(base, { recursive: true });
    }
  }
}

async function refusal(
  promise: () => Promise<unknown>,
): Promise<{ code: string; message: string }> {
  const error = await assertRejects(promise, RepoFileError);
  return { code: error.code, message: error.message };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("readRepoFile: reads text with its size and sha-256 digest", async () => {
  await withRepo(async (repo) => {
    const data = await readRepoFile(repo, { path: "theme/a.css" });
    assertEquals(data.content, "body{}");
    assertEquals(data.encoding, "text");
    assertEquals(data.size, 6);
    assertEquals(data.unchanged, false);
    assertEquals(data.digest, await sha256("body{}"));
  });
});

Deno.test("readRepoFile: reads bytes as base64", async () => {
  await withRepo(async (repo) => {
    await Deno.writeFile(
      join(repo, "theme", "f.woff2"),
      new Uint8Array([0, 255, 1, 128]),
    );
    const data = await readRepoFile(repo, {
      path: "theme/f.woff2",
      encoding: "bytes",
    });
    assertEquals(data.content, "AP8BgA==");
    assertEquals(data.encoding, "bytes");
  });
});

Deno.test("readRepoFile: a matching ifDigest answers unchanged with no content", async () => {
  await withRepo(async (repo) => {
    const first = await readRepoFile(repo, { path: "theme/a.css" });
    const again = await readRepoFile(repo, {
      path: "theme/a.css",
      ifDigest: first.digest,
    });
    assertEquals(again.unchanged, true);
    assertEquals(again.content, undefined);
    await Deno.writeTextFile(join(repo, "theme", "a.css"), "p{}");
    const changed = await readRepoFile(repo, {
      path: "theme/a.css",
      ifDigest: first.digest,
    });
    assertEquals(changed.unchanged, false);
    assertEquals(changed.content, "p{}");
  });
});

Deno.test("readRepoFile: refuses escapes and excluded paths before touching the disk", async () => {
  await withRepo(async (repo) => {
    for (
      const path of [
        "../outside/secret.txt",
        "/etc/passwd",
        ".git/config",
        ".GIT/config",
        ".env",
        "vaults/a.yaml",
        "theme/../.git/config",
      ]
    ) {
      assertEquals(
        (await refusal(() => readRepoFile(repo, { path }))).code,
        "file_refused",
        path,
      );
    }
  });
});

Deno.test("readRepoFile: a symlink out of the repo or into .git is refused; one inside is followed", async () => {
  await withRepo(async (repo, outside) => {
    await Deno.symlink(
      join(outside, "secret.txt"),
      join(repo, "theme", "out.txt"),
      { type: "file" },
    );
    await Deno.symlink(
      join(repo, ".git", "config"),
      join(repo, "theme", "git.txt"),
      { type: "file" },
    );
    await Deno.symlink(outside, join(repo, "theme", "outdir"), {
      type: "dir",
    });
    await Deno.symlink(
      join(repo, "theme", "a.css"),
      join(repo, "theme", "alias.css"),
      { type: "file" },
    );
    const out = await refusal(() =>
      readRepoFile(repo, { path: "theme/out.txt" })
    );
    assertEquals(out, {
      code: "file_refused",
      message: "theme/out.txt resolves outside the repository.",
    });
    assertEquals(
      (await refusal(() => readRepoFile(repo, { path: "theme/git.txt" })))
        .code,
      "file_refused",
    );
    assertEquals(
      (await refusal(() =>
        readRepoFile(repo, { path: "theme/outdir/secret.txt" })
      )).code,
      "file_refused",
    );
    const alias = await readRepoFile(repo, { path: "theme/alias.css" });
    assertEquals(alias.content, "body{}");
    assertEquals(alias.path, "theme/alias.css");
  });
});

Deno.test("readRepoFile: a refusal never shows a host path", async () => {
  await withRepo(async (repo, outside) => {
    await Deno.symlink(
      join(outside, "secret.txt"),
      join(repo, "theme", "out.txt"),
      { type: "file" },
    );
    const { message } = await refusal(() =>
      readRepoFile(repo, { path: "theme/out.txt" })
    );
    assertEquals(message.includes(outside), false);
    assertEquals(message.includes(repo), false);
  });
});

Deno.test("readRepoFile: missing, dangling, folder, oversized and non-UTF-8 files are refused with their own codes", async () => {
  await withRepo(async (repo) => {
    await Deno.symlink(
      join(repo, "theme", "gone.css"),
      join(repo, "theme", "dangling.css"),
      { type: "file" },
    );
    await Deno.writeFile(
      join(repo, "theme", "big.bin"),
      new Uint8Array(FILE_READ_MAX_BYTES + 1),
    );
    await Deno.writeFile(
      join(repo, "theme", "latin1.txt"),
      new Uint8Array([0xff, 0xfe, 0x41]),
    );
    const code = async (path: string, encoding?: "bytes") =>
      (await refusal(() => readRepoFile(repo, { path, encoding }))).code;
    assertEquals(await code("theme/none.css"), "file_not_found");
    assertEquals(await code("theme/dangling.css"), "file_not_found");
    assertEquals(await code("theme"), "file_refused");
    assertEquals(await code("theme/big.bin", "bytes"), "file_too_large");
    assertEquals(await code("theme/latin1.txt"), "file_not_text");
    const bytes = await readRepoFile(repo, {
      path: "theme/latin1.txt",
      encoding: "bytes",
    });
    assertEquals(bytes.content, "//5B");
  });
});

Deno.test("listRepoFiles: lists matches sorted, never walking .git or a symlinked folder", async () => {
  await withRepo(async (repo, outside) => {
    await Deno.mkdir(join(repo, "theme", "fonts"), { recursive: true });
    await Deno.writeTextFile(join(repo, "theme", "fonts", "b.woff2"), "x");
    await Deno.writeTextFile(join(repo, "theme", ".env"), "SECRET=1");
    await Deno.writeTextFile(join(repo, "README.md"), "# hi");
    await Deno.symlink(outside, join(repo, "theme", "outdir"), {
      type: "dir",
    });
    await Deno.symlink(
      join(outside, "secret.txt"),
      join(repo, "theme", "out.txt"),
      { type: "file" },
    );
    await Deno.symlink(
      join(repo, "theme", "a.css"),
      join(repo, "theme", "alias.css"),
      { type: "file" },
    );
    const listed = await listRepoFiles(repo, { patterns: ["theme/**"] });
    assertEquals(listed.truncated, false);
    assertEquals(listed.files.map((f) => f.path), [
      "theme/a.css",
      "theme/alias.css",
      "theme/fonts/b.woff2",
    ]);
    const all = await listRepoFiles(repo, { patterns: ["**"] });
    assertEquals(all.files.some((f) => f.path.startsWith(".git")), false);
    assertEquals(all.files.some((f) => f.path.includes("secret")), false);
  });
});

Deno.test("listRepoFiles: refuses patterns the descriptor would refuse", async () => {
  await withRepo(async (repo) => {
    for (const patterns of [[], [".git/**"], ["../**"], undefined]) {
      assertEquals(
        (await refusal(() => listRepoFiles(repo, { patterns }))).code,
        "invalid_request",
        String(patterns),
      );
    }
  });
});

Deno.test("listRepoFiles: stops at the entry cap and says so", async () => {
  await withRepo(async (repo) => {
    const dir = join(repo, "many");
    await Deno.mkdir(dir);
    for (let i = 0; i <= FILE_LIST_MAX_ENTRIES; i++) {
      await Deno.writeTextFile(join(dir, `f${String(i).padStart(5, "0")}`), "");
    }
    const listed = await listRepoFiles(repo, { patterns: ["many/*"] });
    assertEquals(listed.truncated, true);
    assertEquals(listed.files.length, FILE_LIST_MAX_ENTRIES);
    assertEquals(listed.files[0].path, "many/f00000");
  });
});

Deno.test("readRepoFile: a root file whose name starts with .. is inside the repo", async () => {
  await withRepo(async (repo) => {
    await Deno.writeTextFile(join(repo, "..notes.md"), "notes");
    const data = await readRepoFile(repo, { path: "..notes.md" });
    assertEquals(data.content, "notes");
  });
});
