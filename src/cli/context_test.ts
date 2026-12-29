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
import { isAbsolute, resolve, SEPARATOR } from "@std/path";
import { join } from "@std/path";
import {
  applyColorPolicy,
  createContext,
  fallbackHidesStartupWarnings,
  findAncestorRepoDir,
  getClubApiKeyFileFromArgs,
  getExtensionsDirFromArgs,
  getOutputModeFromArgs,
  getRepoDirFromArgs,
  type GlobalOptions,
  hasExplicitRepoDir,
  invokedCommandOf,
  isQuietFromArgs,
  logicalCwdFrom,
  noticeOutputMode,
  postCommandNoticesAllowed,
  rebaseOntoRepoDir,
  repoDirAsGivenFrom,
  resolveColorEnabled,
  resolveExtensionsDir,
  resolveRepoDir,
  resolveSearchOutputMode,
  resolveTraceparent,
  resolveTracestate,
  withStdinJsonFallback,
} from "./context.ts";
import { Command } from "@cliffy/command";
import { extractCommandInfo } from "./telemetry_integration.ts";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../infrastructure/persistence/path_test_helpers.ts";
import { SWAMP_MARKER_FILE } from "../infrastructure/persistence/paths.ts";

await initializeLogging({});

/**
 * the suite may run from a subdirectory or linked worktree, so a cwd-derived
 * repo dir is the cwd or an ancestor holding the .swamp.yaml marker, never
 * exactly cwd
 */
function assertCwdDerivedRepoDir(result: string): void {
  assertEquals(isAbsolute(result), true);
  const cwd = Deno.cwd();
  assertEquals(
    result === cwd || cwd.startsWith(result + SEPARATOR),
    true,
    `${result} is neither the cwd (${cwd}) nor an ancestor of it`,
  );
}

// readers are functions, not values, so unset is expressible: an explicit
// undefined passed to a value default falls through to the process environment
const unset = () => undefined;
const envSet = (value: string) => () => value;

Deno.test("createContext returns log mode by default", () => {
  const options: GlobalOptions = {};
  const context = createContext(options, ["cli"], unset);
  assertEquals(context.outputMode, "log");
});

Deno.test("createContext returns json mode when json option is true", () => {
  const options: GlobalOptions = { json: true };
  const context = createContext(options);
  assertEquals(context.outputMode, "json");
});

Deno.test("createContext returns normal verbosity by default", () => {
  const options: GlobalOptions = {};
  const context = createContext(options);
  assertEquals(context.verbosity, "normal");
});

Deno.test("createContext returns quiet verbosity when quiet option is true", () => {
  const options: GlobalOptions = { quiet: true };
  const context = createContext(options);
  assertEquals(context.verbosity, "quiet");
});

Deno.test("createContext returns verbose verbosity when verbose option is true", () => {
  const options: GlobalOptions = { verbose: true };
  const context = createContext(options);
  assertEquals(context.verbosity, "verbose");
});

Deno.test("createContext prefers quiet over verbose when both are true", () => {
  const options: GlobalOptions = { quiet: true, verbose: true };
  const context = createContext(options);
  assertEquals(context.verbosity, "quiet");
});

Deno.test("createContext returns a logger object", () => {
  const options: GlobalOptions = {};
  const context = createContext(options);
  assertEquals(typeof context.logger, "object");
  assertEquals(typeof context.logger.info, "function");
});

Deno.test("createContext uses custom logger name when provided", () => {
  const options: GlobalOptions = {};
  const context = createContext(options, ["custom", "logger"]);
  assertEquals(typeof context.logger.debug, "function");
  assertEquals(typeof context.logger.error, "function");
});

Deno.test("getOutputModeFromArgs returns log by default", () => {
  assertEquals(getOutputModeFromArgs([], unset), "log");
  assertEquals(getOutputModeFromArgs(["model", "create"], unset), "log");
});

Deno.test("getOutputModeFromArgs returns json when --json is present", () => {
  assertEquals(getOutputModeFromArgs(["--json"]), "json");
  assertEquals(getOutputModeFromArgs(["model", "create", "--json"]), "json");
  assertEquals(getOutputModeFromArgs(["--json", "model", "create"]), "json");
});

Deno.test("getOutputModeFromArgs enables JSON for a truthy output environment", () => {
  assertEquals(getOutputModeFromArgs(["model", "list"], envSet("1")), "json");
  assertEquals(
    getOutputModeFromArgs(["model", "list"], envSet("true")),
    "json",
  );
  assertEquals(getOutputModeFromArgs(["model", "list"], envSet("yes")), "json");
});

Deno.test("getOutputModeFromArgs preserves log output for false output environment values", () => {
  assertEquals(getOutputModeFromArgs(["model", "list"], unset), "log");
  assertEquals(getOutputModeFromArgs(["model", "list"], envSet("")), "log");
  assertEquals(getOutputModeFromArgs(["model", "list"], envSet("0")), "log");
  assertEquals(
    getOutputModeFromArgs(["model", "list"], envSet("false")),
    "log",
  );
});

Deno.test("createContext enables JSON for a truthy output environment", () => {
  assertEquals(createContext({}, ["test"], envSet("1")).outputMode, "json");
});

Deno.test("createContext lets --json override a false output environment", () => {
  assertEquals(
    createContext({ json: true }, ["test"], envSet("false")).outputMode,
    "json",
  );
});

Deno.test("resolveSearchOutputMode: a terminal on stdin and stdout opens the picker", () => {
  assertEquals(resolveSearchOutputMode("log", true, true), {
    mode: "log",
    picker: true,
  });
});

Deno.test("resolveSearchOutputMode: piped or redirected stdout prints a plain list from a terminal", () => {
  assertEquals(resolveSearchOutputMode("log", true, false), {
    mode: "log",
    picker: false,
  });
});

Deno.test("resolveSearchOutputMode: without a terminal on stdin the output is JSON, whatever stdout is", () => {
  for (const stdoutIsTty of [true, false]) {
    assertEquals(resolveSearchOutputMode("log", false, stdoutIsTty), {
      mode: "json",
      picker: false,
    });
  }
});

Deno.test("resolveSearchOutputMode: JSON mode never opens the picker", () => {
  for (const stdinIsTty of [true, false]) {
    for (const stdoutIsTty of [true, false]) {
      assertEquals(resolveSearchOutputMode("json", stdinIsTty, stdoutIsTty), {
        mode: "json",
        picker: false,
      });
    }
  }
});

Deno.test("getRepoDirFromArgs returns cwd when no --repo-dir flag", () => {
  withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
    assertCwdDerivedRepoDir(getRepoDirFromArgs([]));
    assertCwdDerivedRepoDir(getRepoDirFromArgs(["model", "create"]));
  });
});

Deno.test("getRepoDirFromArgs parses --repo-dir with space separator", () => {
  const result = getRepoDirFromArgs([
    "model",
    "run",
    "--repo-dir",
    "/tmp/my-repo",
  ]);
  // getRepoDirFromArgs calls resolve() — on Windows, /tmp/my-repo becomes
  // C:\tmp\my-repo, so the expected value must also go through resolve().
  assertPathEquals(result, resolve("/tmp/my-repo"));
});

Deno.test("getRepoDirFromArgs parses --repo-dir with equals separator", () => {
  const result = getRepoDirFromArgs([
    "model",
    "run",
    "--repo-dir=/tmp/my-repo",
  ]);
  assertPathEquals(result, resolve("/tmp/my-repo"));
});

Deno.test("getRepoDirFromArgs resolves relative paths to absolute", () => {
  const result = getRepoDirFromArgs(["--repo-dir", "./relative/path"]);
  assertEquals(isAbsolute(result), true);
  assertEquals(result.replaceAll("\\", "/").endsWith("relative/path"), true);
});

Deno.test("getRepoDirFromArgs returns cwd when --repo-dir is last arg with no value", () => {
  withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
    assertCwdDerivedRepoDir(getRepoDirFromArgs(["model", "run", "--repo-dir"]));
  });
});

Deno.test("getRepoDirFromArgs finds flag among other args", () => {
  const result = getRepoDirFromArgs([
    "model",
    "method",
    "run",
    "--json",
    "--repo-dir",
    "/tmp/my-repo",
    "my-model",
    "my-method",
  ]);
  assertPathEquals(result, resolve("/tmp/my-repo"));
});

Deno.test("getRepoDirFromArgs uses SWAMP_REPO_DIR when flag absent", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "/tmp/env-repo" }, () => {
    assertPathEquals(getRepoDirFromArgs([]), resolve("/tmp/env-repo"));
    assertPathEquals(
      getRepoDirFromArgs(["model", "create"]),
      resolve("/tmp/env-repo"),
    );
  });
});

Deno.test("getRepoDirFromArgs prefers --repo-dir flag over SWAMP_REPO_DIR", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "/tmp/env-repo" }, () => {
    const result = getRepoDirFromArgs(["--repo-dir", "/tmp/flag-repo"]);
    assertPathEquals(result, resolve("/tmp/flag-repo"));
  });
});

Deno.test("getRepoDirFromArgs ignores empty SWAMP_REPO_DIR and falls back to cwd", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "" }, () => {
    assertCwdDerivedRepoDir(getRepoDirFromArgs([]));
  });
});

Deno.test("getRepoDirFromArgs resolves SWAMP_REPO_DIR to absolute path", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "./relative/env/path" }, () => {
    const result = getRepoDirFromArgs([]);
    assertEquals(isAbsolute(result), true);
    assertEquals(
      result.replaceAll("\\", "/").endsWith("relative/env/path"),
      true,
    );
  });
});

Deno.test("resolveRepoDir returns cli value when provided", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "/tmp/env-repo" }, () => {
    assertPathEquals(
      resolveRepoDir("/tmp/flag-repo"),
      resolve("/tmp/flag-repo"),
    );
    assertPathEquals(resolveRepoDir("."), resolve("."));
  });
});

Deno.test("resolveRepoDir returns SWAMP_REPO_DIR when cli value undefined", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "/tmp/env-repo" }, () => {
    assertPathEquals(resolveRepoDir(undefined), resolve("/tmp/env-repo"));
  });
});

Deno.test("resolveRepoDir returns absolute cwd when neither cli value nor env var set", () => {
  withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
    assertCwdDerivedRepoDir(resolveRepoDir(undefined));
  });
});

Deno.test("resolveRepoDir treats empty SWAMP_REPO_DIR as unset", () => {
  withMockedEnv({ SWAMP_REPO_DIR: "" }, () => {
    assertCwdDerivedRepoDir(resolveRepoDir(undefined));
  });
});

/**
 * node:sqlite refuses a database path through a symlink, so every explicit repo
 * dir must come back as the real directory
 */
async function withSymlinkedRepoDir(
  fn: (paths: { dir: string; link: string; real: string }) => void,
): Promise<void> {
  await withTempDir(async (dir) => {
    const real = join(dir, "real");
    await Deno.mkdir(real);
    const link = join(dir, "link");
    await Deno.symlink(real, link, { type: "dir" });
    fn({ dir, link, real: Deno.realPathSync(real) });
  });
}

Deno.test({
  name: "getRepoDirFromArgs: a --repo-dir through a symlink is resolved",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ link, real }) => {
      withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
        assertPathEquals(getRepoDirFromArgs(["--repo-dir", link]), real);
        assertPathEquals(getRepoDirFromArgs([`--repo-dir=${link}`]), real);
      });
    }),
});

Deno.test({
  name: "getRepoDirFromArgs: a SWAMP_REPO_DIR through a symlink is resolved",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ link, real }) => {
      withMockedEnv({ SWAMP_REPO_DIR: link }, () => {
        assertPathEquals(getRepoDirFromArgs([]), real);
      });
    }),
});

Deno.test({
  name:
    "resolveRepoDir: a --repo-dir or SWAMP_REPO_DIR through a symlink is resolved",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ link, real }) => {
      withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
        assertPathEquals(resolveRepoDir(link), real);
      });
      withMockedEnv({ SWAMP_REPO_DIR: link }, () => {
        assertPathEquals(resolveRepoDir(undefined), real);
      });
    }),
});

Deno.test({
  name:
    "rebaseOntoRepoDir: a path under a symlink to the repo is spelled under the resolved repo dir",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ link, real }) => {
      const repoDir = resolveRepoDir(link);
      assertPathEquals(rebaseOntoRepoDir(link, repoDir), real);
      assertPathEquals(
        rebaseOntoRepoDir(join(link, "extensions", "models"), repoDir),
        join(real, "extensions", "models"),
      );
    }),
});

Deno.test({
  name: "rebaseOntoRepoDir: a symlink below the repo dir stays unresolved",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ dir, link, real }) => {
      const outside = join(dir, "shared-ext");
      Deno.mkdirSync(outside);
      Deno.symlinkSync(outside, join(real, "ext-link"), { type: "dir" });
      const repoDir = resolveRepoDir(link);
      assertPathEquals(
        rebaseOntoRepoDir(join(link, "ext-link"), repoDir),
        join(real, "ext-link"),
      );
      assertPathEquals(
        rebaseOntoRepoDir(join(real, "ext-link"), repoDir),
        join(real, "ext-link"),
      );
      Deno.symlinkSync(real, join(real, "loop"), { type: "dir" });
      assertPathEquals(
        rebaseOntoRepoDir(join(link, "loop", "extensions"), repoDir),
        join(real, "loop", "extensions"),
      );
    }),
});

Deno.test({
  name: "rebaseOntoRepoDir: a path outside the repo is kept as given",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ dir, link }) => {
      const outside = join(dir, "elsewhere", "ext");
      assertPathEquals(
        rebaseOntoRepoDir(outside, resolveRepoDir(link)),
        outside,
      );
    }),
});

Deno.test({
  name: "resolveRepoDir: a repo dir that does not exist yet is made absolute",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ link }) => {
      const missing = join(link, "new-repo");
      withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
        assertPathEquals(resolveRepoDir(missing), resolve(missing));
        assertPathEquals(
          getRepoDirFromArgs(["--repo-dir", missing]),
          resolve(missing),
        );
      });
    }),
});

Deno.test({
  name:
    "repoDirAsGivenFrom: a resolved --repo-dir keeps the symlinked spelling",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withSymlinkedRepoDir(({ dir, link }) => {
      withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
        assertPathEquals(
          repoDirAsGivenFrom({
            cliValue: link,
            envValue: undefined,
            cwd: dir,
            repoDir: resolveRepoDir(link),
            realPath: (path) => Deno.realPathSync(path),
          }),
          link,
        );
      });
    }),
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-context-" });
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

Deno.test("findAncestorRepoDir: returns dir when marker exists at startDir", async () => {
  await withTempDir(async (dir) => {
    const realDir = Deno.realPathSync(dir);
    await Deno.writeTextFile(join(dir, SWAMP_MARKER_FILE), "swampVersion: 1");
    const result = findAncestorRepoDir(dir);
    assertPathEquals(result!, realDir);
  });
});

Deno.test("findAncestorRepoDir: finds marker in parent directory", async () => {
  await withTempDir(async (dir) => {
    const realDir = Deno.realPathSync(dir);
    await Deno.writeTextFile(join(dir, SWAMP_MARKER_FILE), "swampVersion: 1");
    const subdir = join(dir, "models");
    await Deno.mkdir(subdir);
    const result = findAncestorRepoDir(subdir);
    assertPathEquals(result!, realDir);
  });
});

Deno.test("findAncestorRepoDir: finds marker in grandparent directory", async () => {
  await withTempDir(async (dir) => {
    const realDir = Deno.realPathSync(dir);
    await Deno.writeTextFile(join(dir, SWAMP_MARKER_FILE), "swampVersion: 1");
    const nested = join(dir, "models", "my-type");
    await Deno.mkdir(nested, { recursive: true });
    const result = findAncestorRepoDir(nested);
    assertPathEquals(result!, realDir);
  });
});

Deno.test("findAncestorRepoDir: returns null when no marker in any ancestor", async () => {
  await withTempDir(async (dir) => {
    const subdir = join(dir, "some", "path");
    await Deno.mkdir(subdir, { recursive: true });
    const result = findAncestorRepoDir(subdir);
    assertEquals(result, null);
  });
});

Deno.test("findAncestorRepoDir: stops at git root and does not traverse above it", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, SWAMP_MARKER_FILE), "swampVersion: 1");

    const gitRepo = join(dir, "git-project");
    await Deno.mkdir(gitRepo);
    const gitInit = new Deno.Command("git", {
      args: ["init"],
      cwd: gitRepo,
      stdout: "null",
      stderr: "null",
    });
    const result = await gitInit.output();
    if (!result.success) {
      return;
    }

    const subdir = join(gitRepo, "src");
    await Deno.mkdir(subdir);

    const found = findAncestorRepoDir(subdir);
    assertEquals(found, null);
  });
});

Deno.test("findAncestorRepoDir: finds marker inside git root", async () => {
  await withTempDir(async (dir) => {
    const realDir = Deno.realPathSync(dir);
    const gitInit = new Deno.Command("git", {
      args: ["init"],
      cwd: dir,
      stdout: "null",
      stderr: "null",
    });
    const result = await gitInit.output();
    if (!result.success) {
      return;
    }

    await Deno.writeTextFile(join(dir, SWAMP_MARKER_FILE), "swampVersion: 1");
    const subdir = join(dir, "models", "my-type");
    await Deno.mkdir(subdir, { recursive: true });

    const found = findAncestorRepoDir(subdir);
    assertPathEquals(found!, realDir);
  });
});

async function git(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    const result = await new Deno.Command("git", {
      args,
      cwd,
      stdout: "null",
      stderr: "null",
    }).output();
    return result.success;
  } catch {
    return false;
  }
}

Deno.test("findAncestorRepoDir: finds marker in the main working tree from a linked worktree", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await Deno.mkdir(main);
    if (!await git(main, "init")) return;
    await git(main, "config", "user.email", "test@example.com");
    await git(main, "config", "user.name", "Test");
    if (!await git(main, "commit", "--allow-empty", "-m", "init")) return;
    await Deno.writeTextFile(join(main, SWAMP_MARKER_FILE), "swampVersion: 1");

    const worktree = join(main, "worktrees", "feature");
    if (!await git(main, "worktree", "add", worktree, "-b", "feature")) return;
    const nested = join(worktree, "src", "cli");
    await Deno.mkdir(nested, { recursive: true });

    assertPathEquals(
      findAncestorRepoDir(nested)!,
      Deno.realPathSync(main),
    );
  });
});

Deno.test("findAncestorRepoDir: returns null from a linked worktree when the main working tree has no marker", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, SWAMP_MARKER_FILE), "swampVersion: 1");
    const main = join(dir, "main");
    await Deno.mkdir(main);
    if (!await git(main, "init")) return;
    await git(main, "config", "user.email", "test@example.com");
    await git(main, "config", "user.name", "Test");
    if (!await git(main, "commit", "--allow-empty", "-m", "init")) return;

    const worktree = join(main, "worktrees", "feature");
    if (!await git(main, "worktree", "add", worktree, "-b", "feature")) return;
    const nested = join(worktree, "src");
    await Deno.mkdir(nested, { recursive: true });

    assertEquals(findAncestorRepoDir(nested), null);
  });
});

const SERVE = { command: "serve" };

Deno.test("getClubApiKeyFileFromArgs: returns undefined when the flag is absent", () => {
  assertEquals(getClubApiKeyFileFromArgs([], SERVE), undefined);
  assertEquals(
    getClubApiKeyFileFromArgs(["serve", "--port", "9090"], SERVE),
    undefined,
  );
});

Deno.test("getClubApiKeyFileFromArgs: parses the flag with a space separator", () => {
  const result = getClubApiKeyFileFromArgs([
    "serve",
    "--auth-mode",
    "oauth",
    "--club-api-key-file",
    "/run/secrets/key",
  ], SERVE);
  assertPathEquals(result!, resolve("/run/secrets/key"));
});

Deno.test("getClubApiKeyFileFromArgs: parses the flag with an equals separator", () => {
  const result = getClubApiKeyFileFromArgs([
    "serve",
    "check-config",
    "--club-api-key-file=/run/secrets/key",
  ], { command: "serve", subcommand: "check-config" });
  assertPathEquals(result!, resolve("/run/secrets/key"));
});

Deno.test("getClubApiKeyFileFromArgs: resolves relative paths to absolute", () => {
  const result = getClubApiKeyFileFromArgs([
    "serve",
    "--club-api-key-file",
    "./key",
  ], SERVE);
  assertEquals(isAbsolute(result!), true);
  assertPathEquals(result!, resolve("./key"));
});

Deno.test("getClubApiKeyFileFromArgs: ignores the flag on commands other than serve", () => {
  // Only serve declares the flag; reading the file for any other command
  // would send its contents as a credential before Cliffy rejects it.
  assertEquals(
    getClubApiKeyFileFromArgs(
      ["issue", "search", "--club-api-key-file", "/home/u/.ssh/id_ed25519"],
      { command: "issue", subcommand: "search" },
    ),
    undefined,
  );
});

Deno.test("getClubApiKeyFileFromArgs: reads the flag for serve daemon enable", () => {
  const result = getClubApiKeyFileFromArgs(
    ["serve", "daemon", "enable", "--club-api-key-file", "/run/secrets/key"],
    { command: "serve", subcommand: "daemon" },
  );
  assertPathEquals(result!, resolve("/run/secrets/key"));
});

Deno.test("getClubApiKeyFileFromArgs: ignores the flag on serve subcommands that do not declare it", () => {
  assertEquals(
    getClubApiKeyFileFromArgs(
      ["serve", "daemon", "status", "--club-api-key-file", "/home/u/.ssh/id"],
      { command: "serve", subcommand: "daemon" },
    ),
    undefined,
  );
  assertEquals(
    getClubApiKeyFileFromArgs(
      ["serve", "reload", "--club-api-key-file", "/home/u/.ssh/id"],
      { command: "serve", subcommand: "reload" },
    ),
    undefined,
  );
});

Deno.test("getClubApiKeyFileFromArgs: gates on the command path extractCommandInfo finds", () => {
  const key = "/run/secrets/key";
  const read = (args: string[]) =>
    getClubApiKeyFileFromArgs(args, extractCommandInfo(args));
  for (
    const args of [
      ["serve", "--auth-mode", "oauth", "--club-api-key-file", key],
      ["--json", "serve", "--club-api-key-file", key],
      ["serve", "check-config", "--admins", "a", "--club-api-key-file", key],
      [
        "serve",
        "daemon",
        "enable",
        "--port",
        "9090",
        "--club-api-key-file",
        key,
      ],
      ["serve", "host", "daemon", "enable", "--club-api-key-file", key],
      [
        "serve",
        "host",
        "--json",
        "daemon",
        "enable",
        `--club-api-key-file=${key}`,
      ],
      [
        "serve",
        "host",
        "daemon",
        "--log-level",
        "debug",
        "enable",
        "--club-api-key-file",
        key,
      ],
      ["serve", "daemon", "--json", "enable", "--club-api-key-file", key],
      [
        "auth",
        "oauth-client",
        "--json",
        "register",
        "--club-api-key-file",
        key,
      ],
      [
        "--json",
        "serve",
        "host",
        "daemon",
        "enable",
        "--user",
        `--club-api-key-file=${key}`,
      ],
      [
        "auth",
        "oauth-client",
        "register",
        "--name",
        "x",
        "--club-api-key-file",
        key,
      ],
    ]
  ) {
    assertPathEquals(read(args)!, resolve(key));
  }
  for (
    const args of [
      ["serve", "daemon", "status", "--club-api-key-file", key],
      ["serve", "daemon", "disable", "--club-api-key-file", key],
      ["serve", "host", "--club-api-key-file", key],
      ["serve", "host", "daemon", "status", "--club-api-key-file", key],
      [
        "serve",
        "host",
        "daemon",
        "--json",
        "status",
        "--club-api-key-file",
        key,
      ],
      [
        "serve",
        "host",
        "daemon",
        "--log-level",
        "enable",
        "--club-api-key-file",
        key,
      ],
      ["serve", "host", "daemon", "disable", "--club-api-key-file", key],
      ["issue", "search", "x", "--club-api-key-file", key],
      ["auth", "whoami", "--club-api-key-file", key],
      ["auth", "oauth-client", "--club-api-key-file", key],
      ["auth", "token", "create", "--club-api-key-file", key],
    ]
  ) {
    assertEquals(read(args), undefined, args.join(" "));
  }
});

Deno.test("getClubApiKeyFileFromArgs: stops scanning at the -- terminator", () => {
  assertEquals(
    getClubApiKeyFileFromArgs(
      ["serve", "--", "--club-api-key-file", "/run/secrets/key"],
      SERVE,
    ),
    undefined,
  );
});

Deno.test("getClubApiKeyFileFromArgs: ignores a trailing flag with no value", () => {
  assertEquals(
    getClubApiKeyFileFromArgs(["serve", "--club-api-key-file"], SERVE),
    undefined,
  );
});

Deno.test("getExtensionsDirFromArgs: returns undefined when no flag or env var", () => {
  withMockedEnv({ SWAMP_EXTENSIONS_DIR: undefined }, () => {
    assertEquals(getExtensionsDirFromArgs([]), undefined);
    assertEquals(getExtensionsDirFromArgs(["model", "create"]), undefined);
  });
});

Deno.test("getExtensionsDirFromArgs: parses --extensions-dir with space separator", () => {
  const result = getExtensionsDirFromArgs([
    "--extensions-dir",
    "/tmp/my-extensions",
  ]);
  assertPathEquals(result!, resolve("/tmp/my-extensions"));
});

Deno.test("getExtensionsDirFromArgs: parses --extensions-dir with equals separator", () => {
  const result = getExtensionsDirFromArgs([
    "--extensions-dir=/tmp/my-extensions",
  ]);
  assertPathEquals(result!, resolve("/tmp/my-extensions"));
});

Deno.test("getExtensionsDirFromArgs: resolves relative paths to absolute", () => {
  const result = getExtensionsDirFromArgs(["--extensions-dir", "./relative"]);
  assertEquals(isAbsolute(result!), true);
  assertPathEquals(result!, resolve("./relative"));
});

Deno.test("getExtensionsDirFromArgs: uses SWAMP_EXTENSIONS_DIR when flag absent", () => {
  withMockedEnv({ SWAMP_EXTENSIONS_DIR: "/tmp/env-ext" }, () => {
    assertPathEquals(getExtensionsDirFromArgs([])!, resolve("/tmp/env-ext"));
  });
});

Deno.test("getExtensionsDirFromArgs: prefers flag over env var", () => {
  withMockedEnv({ SWAMP_EXTENSIONS_DIR: "/tmp/env-ext" }, () => {
    const result = getExtensionsDirFromArgs([
      "--extensions-dir",
      "/tmp/flag-ext",
    ]);
    assertPathEquals(result!, resolve("/tmp/flag-ext"));
  });
});

Deno.test("getExtensionsDirFromArgs: ignores empty env var", () => {
  withMockedEnv({ SWAMP_EXTENSIONS_DIR: "" }, () => {
    assertEquals(getExtensionsDirFromArgs([]), undefined);
  });
});

Deno.test("resolveExtensionsDir: returns resolved cli value when provided", () => {
  assertPathEquals(
    resolveExtensionsDir("/tmp/flag-ext")!,
    resolve("/tmp/flag-ext"),
  );
});

Deno.test("resolveExtensionsDir: returns env var when cli value undefined", () => {
  withMockedEnv({ SWAMP_EXTENSIONS_DIR: "/tmp/env-ext" }, () => {
    assertPathEquals(resolveExtensionsDir(undefined)!, resolve("/tmp/env-ext"));
  });
});

Deno.test("resolveExtensionsDir: returns undefined when neither set", () => {
  withMockedEnv({ SWAMP_EXTENSIONS_DIR: undefined }, () => {
    assertEquals(resolveExtensionsDir(undefined), undefined);
  });
});

Deno.test("createContext: forceLog defaults to false", () => {
  const ctx = createContext({});
  assertEquals(ctx.forceLog, false);
});

Deno.test("createContext: log=true sets forceLog", () => {
  const ctx = createContext({ log: true }, ["cli"], unset);
  assertEquals(ctx.forceLog, true);
  assertEquals(ctx.outputMode, "log");
});

Deno.test("createContext: log and json can both be set", () => {
  const ctx = createContext({ json: true, log: true });
  assertEquals(ctx.outputMode, "json");
  assertEquals(ctx.forceLog, true);
});

function envOf(
  vars: Record<string, string>,
): (key: string) => string | undefined {
  return (key) => vars[key];
}

Deno.test("resolveTraceparent: returns cli value when provided", () => {
  assertEquals(
    resolveTraceparent(
      "00-cli-trace-id-cli-span-01",
      envOf({ TRACEPARENT: "00-env-trace-id-env-span-01" }),
    ),
    "00-cli-trace-id-cli-span-01",
  );
});

Deno.test("resolveTraceparent: returns TRACEPARENT env var when cli value undefined", () => {
  assertEquals(
    resolveTraceparent(
      undefined,
      envOf({ TRACEPARENT: "00-env-trace-id-env-span-01" }),
    ),
    "00-env-trace-id-env-span-01",
  );
});

Deno.test("resolveTraceparent: returns undefined when neither cli nor env set", () => {
  assertEquals(resolveTraceparent(undefined, envOf({})), undefined);
});

Deno.test("resolveTraceparent: returns undefined for empty TRACEPARENT env var", () => {
  assertEquals(
    resolveTraceparent(undefined, envOf({ TRACEPARENT: "" })),
    undefined,
  );
});

Deno.test("resolveTracestate: returns cli value when provided", () => {
  assertEquals(
    resolveTracestate(
      "vendor=cli-value",
      envOf({ TRACESTATE: "vendor=env-value" }),
    ),
    "vendor=cli-value",
  );
});

Deno.test("resolveTracestate: returns TRACESTATE env var when cli value undefined", () => {
  assertEquals(
    resolveTracestate(undefined, envOf({ TRACESTATE: "vendor=env-value" })),
    "vendor=env-value",
  );
});

Deno.test("resolveTracestate: returns undefined when neither cli nor env set", () => {
  assertEquals(resolveTracestate(undefined, envOf({})), undefined);
});

// applyColorPolicy takes its env read, terminal probe and effect as parameters,
// so tests assert which call was made without touching the process-global
// colour flag or NO_COLOR

function colourSpy(): { calls: boolean[]; setEnabled: (v: boolean) => void } {
  const calls: boolean[] = [];
  return { calls, setEnabled: (v: boolean) => calls.push(v) };
}

const onATerminal = () => true;
const piped = () => false;

Deno.test("resolveColorEnabled: colour stays on for a terminal with no flag or env", () => {
  assertEquals(resolveColorEnabled(false, undefined, onATerminal), true);
});

Deno.test("resolveColorEnabled: --no-color disables colour on a terminal", () => {
  assertEquals(resolveColorEnabled(true, undefined, onATerminal), false);
});

Deno.test("resolveColorEnabled: NO_COLOR disables colour on a terminal", () => {
  assertEquals(resolveColorEnabled(false, "1", onATerminal), false);
});

Deno.test("resolveColorEnabled: NO_COLOR counts as set when empty", () => {
  // presence, not truthiness, per the informal NO_COLOR standard
  assertEquals(resolveColorEnabled(false, "", onATerminal), false);
});

Deno.test("resolveColorEnabled: a non-terminal stdout disables colour on its own", () => {
  assertEquals(resolveColorEnabled(false, undefined, piped), false);
});

Deno.test("resolveColorEnabled: flag and env and pipe together still disable colour", () => {
  assertEquals(resolveColorEnabled(true, "1", piped), false);
});

Deno.test("resolveColorEnabled: skips the terminal probe once the answer is known", () => {
  let probed = 0;
  const probe = () => {
    probed++;
    return true;
  };
  resolveColorEnabled(true, undefined, probe);
  resolveColorEnabled(false, "1", probe);
  assertEquals(probed, 0);

  resolveColorEnabled(false, undefined, probe);
  assertEquals(probed, 1);
});

Deno.test("applyColorPolicy: disables colour when stdout is not a terminal", () => {
  const spy = colourSpy();
  assertEquals(
    applyColorPolicy(false, unset, piped, spy.setEnabled),
    false,
  );
  assertEquals(spy.calls, [false]);
});

Deno.test("applyColorPolicy: disables colour for --no-color on a terminal", () => {
  const spy = colourSpy();
  assertEquals(
    applyColorPolicy(true, unset, onATerminal, spy.setEnabled),
    false,
  );
  assertEquals(spy.calls, [false]);
});

Deno.test("applyColorPolicy: disables colour for NO_COLOR on a terminal", () => {
  const spy = colourSpy();
  assertEquals(
    applyColorPolicy(false, envSet("1"), onATerminal, spy.setEnabled),
    false,
  );
  assertEquals(spy.calls, [false]);
});

Deno.test("applyColorPolicy: never enables colour, it only ever disables", () => {
  // @std/fmt has already applied NO_COLOR by the time swamp runs, so calling
  // the effect with `true` would override a disable swamp did not make.
  const spy = colourSpy();
  assertEquals(
    applyColorPolicy(false, unset, onATerminal, spy.setEnabled),
    true,
  );
  assertEquals(spy.calls, []);
});

Deno.test("applyColorPolicy: reads --no-color from the same parse runCli uses", () => {
  // runCli passes commandInfo.globalOptions, so the flag is honoured wherever
  // it appears — before the command, after it, and after a subcommand.
  for (
    const args of [
      ["--no-color", "--version"],
      ["model", "--no-color", "list"],
      ["model", "list", "--no-color"],
    ]
  ) {
    const spy = colourSpy();
    const requested = extractCommandInfo(args).globalOptions.includes(
      "--no-color",
    );
    assertEquals(
      applyColorPolicy(requested, unset, onATerminal, spy.setEnabled),
      false,
      `--no-color not honoured in ${args.join(" ")}`,
    );
    assertEquals(spy.calls, [false]);
  }
});

Deno.test("applyColorPolicy: an option value written with = is not the flag", () => {
  // --predicate=--no-color carries its value in one token, so the parse sees no
  // global option; the space-separated form is rejected by Cliffy upstream, so
  // it is not defended here
  const spy = colourSpy();
  const args = ["data", "query", "--predicate=--no-color"];
  const requested = extractCommandInfo(args).globalOptions.includes(
    "--no-color",
  );
  assertEquals(requested, false);
  assertEquals(
    applyColorPolicy(requested, unset, onATerminal, spy.setEnabled),
    true,
  );
  assertEquals(spy.calls, []);
});

Deno.test("hasExplicitRepoDir: true for --repo-dir in either form or SWAMP_REPO_DIR", () => {
  withMockedEnv({ SWAMP_REPO_DIR: undefined }, () => {
    assertEquals(hasExplicitRepoDir(["model", "run"]), false);
    assertEquals(hasExplicitRepoDir(["model", "--repo-dir", "/tmp/r"]), true);
    assertEquals(hasExplicitRepoDir(["model", "--repo-dir=/tmp/r"]), true);
    assertEquals(hasExplicitRepoDir(["model", "--repo-dir"]), false);
  });
  withMockedEnv({ SWAMP_REPO_DIR: "/tmp/r" }, () => {
    assertEquals(hasExplicitRepoDir(["model", "run"]), true);
  });
  withMockedEnv({ SWAMP_REPO_DIR: "" }, () => {
    assertEquals(hasExplicitRepoDir(["model", "run"]), false);
  });
});

Deno.test("isQuietFromArgs: reads -q the way Cliffy parses it", () => {
  const cases: Array<[string[], boolean]> = [
    [["version"], false],
    [["version", "-q"], true],
    [["version", "--quiet"], true],
    [["-q", "model", "run"], true],
    [["version", "-v"], false],
    // Short clusters: Cliffy parses -qv and -vq as both flags.
    [["version", "-qv"], true],
    [["version", "-vq"], true],
    [["issue", "bug", "-qt", "x"], true],
    // -t takes a value, so Cliffy reads the q in -tq as that value.
    [["issue", "bug", "-tq"], false],
    [["run", "--", "-q"], false],
    [["run", "--", "--quiet"], false],
    // Cliffy rejects a value on --quiet, so this form never runs a command.
    [["--quiet=true"], false],
  ];
  for (const [args, expected] of cases) {
    assertEquals(isQuietFromArgs(args), expected, args.join(" "));
  }
});

Deno.test("postCommandNoticesAllowed: only log mode without -q shows notices", () => {
  assertEquals(postCommandNoticesAllowed("log", false), true);
  assertEquals(postCommandNoticesAllowed("log", true), false);
  assertEquals(postCommandNoticesAllowed("json", false), false);
  assertEquals(postCommandNoticesAllowed("json", true), false);
});

function linkedLayout(): {
  real: string;
  link: string;
  realPath: (path: string) => string;
} {
  const real = resolve("/data/real");
  const link = resolve("/home/me/link");
  const known = new Set([
    resolve("/data"),
    real,
    join(real, "repo"),
    join(real, "repo", "extensions"),
    join(real, "other"),
  ]);
  const realPath = (raw: string): string => {
    const path = resolve(raw);
    const spelled = path === link || path.startsWith(link + SEPARATOR)
      ? real + path.slice(link.length)
      : path;
    if (!known.has(spelled)) throw new Deno.errors.NotFound(path);
    return spelled;
  };
  return { real, link, realPath };
}

Deno.test("logicalCwdFrom: a PWD naming the cwd through a symlink is the cwd as spelled", () => {
  const { real, link, realPath } = linkedLayout();
  assertEquals(
    logicalCwdFrom(join(real, "repo"), join(link, "repo"), realPath),
    join(link, "repo"),
  );
});

Deno.test("logicalCwdFrom: a missing, stale, relative or dot-segment PWD gives the cwd", () => {
  const { real, link, realPath } = linkedLayout();
  const cwd = join(real, "repo");
  assertEquals(logicalCwdFrom(cwd, undefined, realPath), cwd);
  assertEquals(logicalCwdFrom(cwd, join(link, "other"), realPath), cwd);
  assertEquals(logicalCwdFrom(cwd, "link/repo", realPath), cwd);
  // `pwd -L` never trusts a PWD with dot segments, even one naming the cwd.
  assertEquals(
    logicalCwdFrom(cwd, `${link}${SEPARATOR}repo${SEPARATOR}.`, realPath),
    cwd,
  );
  assertEquals(logicalCwdFrom(cwd, resolve("/gone/repo"), realPath), cwd);
});

Deno.test("repoDirAsGivenFrom: the repo found from a symlinked cwd keeps the cwd's spelling", () => {
  const { real, link, realPath } = linkedLayout();
  const repoDir = join(real, "repo");
  assertEquals(
    repoDirAsGivenFrom({
      cliValue: undefined,
      envValue: undefined,
      cwd: join(link, "repo", "extensions"),
      repoDir,
      realPath,
    }),
    join(link, "repo"),
  );
  assertEquals(
    repoDirAsGivenFrom({
      cliValue: undefined,
      envValue: undefined,
      cwd: join(real, "repo", "extensions"),
      repoDir,
      realPath,
    }),
    repoDir,
  );
});

Deno.test("repoDirAsGivenFrom: --repo-dir and SWAMP_REPO_DIR resolve against the cwd as spelled", () => {
  const { real, link, realPath } = linkedLayout();
  const repoDir = join(real, "repo");
  const cwd = join(link, "other");
  assertEquals(
    repoDirAsGivenFrom({
      cliValue: "../repo",
      envValue: undefined,
      cwd,
      repoDir,
      realPath,
    }),
    join(link, "repo"),
  );
  assertEquals(
    repoDirAsGivenFrom({
      cliValue: undefined,
      envValue: "../repo",
      cwd,
      repoDir,
      realPath,
    }),
    join(link, "repo"),
  );
});

Deno.test("repoDirAsGivenFrom: a spelling that is not the repo gives the repo dir back", () => {
  const { real, realPath } = linkedLayout();
  const repoDir = join(real, "repo");
  assertEquals(
    repoDirAsGivenFrom({
      cliValue: undefined,
      envValue: undefined,
      cwd: resolve("/elsewhere"),
      repoDir,
      realPath,
    }),
    repoDir,
  );
  assertEquals(
    repoDirAsGivenFrom({
      cliValue: "../nowhere",
      envValue: undefined,
      cwd: join(real, "other"),
      repoDir,
      realPath,
    }),
    repoDir,
  );
});

function fallbackTree() {
  const search = withStdinJsonFallback(new Command().alias("list"));
  const get = new Command();
  const history = new Command().command("search", search);
  const group = new Command()
    .command("history", history)
    .command("get", get);
  const root = new Command().command("workflow", group);
  return { root, search, get };
}

Deno.test("invokedCommandOf: walks canonical names to the leaf", () => {
  const { root, search, get } = fallbackTree();
  assertEquals(
    invokedCommandOf(root, ["workflow", "history", "search"]),
    search,
  );
  assertEquals(invokedCommandOf(root, ["workflow", "get"]), get);
});

Deno.test("invokedCommandOf: an empty, missing or unresolved path is undefined", () => {
  const { root } = fallbackTree();
  assertEquals(invokedCommandOf(root, []), undefined);
  assertEquals(invokedCommandOf(root, undefined), undefined);
  assertEquals(invokedCommandOf(root, ["workflow", "nope"]), undefined);
});

Deno.test("noticeOutputMode: a marked command off a terminal hides notices as --json does", () => {
  const { search } = fallbackTree();
  assertEquals(noticeOutputMode("log", search, () => false), "json");
  assertEquals(noticeOutputMode("log", search, () => true), "log");
});

Deno.test("noticeOutputMode: explicit json wins and unmarked commands never probe stdin", () => {
  const { search, get } = fallbackTree();
  let probes = 0;
  const probe = () => {
    probes++;
    return false;
  };
  assertEquals(noticeOutputMode("json", search, probe), "json");
  assertEquals(noticeOutputMode("json", get, probe), "json");
  assertEquals(noticeOutputMode("log", get, probe), "log");
  assertEquals(noticeOutputMode("log", undefined, probe), "log");
  assertEquals(probes, 0);
});

Deno.test("fallbackHidesStartupWarnings: only a fallback hides them; explicit json leaves them to the logger sinks", () => {
  assertEquals(fallbackHidesStartupWarnings("log", "json"), true);
  assertEquals(fallbackHidesStartupWarnings("json", "json"), false);
  assertEquals(fallbackHidesStartupWarnings("log", "log"), false);
});
