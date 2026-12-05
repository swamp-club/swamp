#!/usr/bin/env -S deno run -A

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

import { parseArgs } from "@std/cli/parse-args";
import { exists, expandGlob } from "@std/fs";
import { parse as parseJsonc } from "@std/jsonc";
import {
  fromFileUrl,
  isGlob,
  join,
  relative,
  resolve,
  SEPARATOR,
} from "@std/path";
import { AUTHORING_ARCHIVE } from "../src/domain/apps/app_platform.ts";

interface CompileOptions {
  output: string;
  target?: string;
  version?: string;
  bundle: boolean;
  appPlatform: boolean;
}

// inside the repo so deno.json resolves the npm externals at the same root
export const BUNDLE_DIR = join("build", "bundle");

export const VERSION_FILE = "src/infrastructure/runtime/build_info.ts";

const VERSION_PATTERN = /export const VERSION = "[^"]+";/;
const GIT_SHA_PATTERN = /export const GIT_SHA = "[^"]*";/;

function replaceConstant(
  content: string,
  name: string,
  pattern: RegExp,
  value: string,
): string {
  if (!pattern.test(content)) {
    throw new Error(`${VERSION_FILE} has no ${name} constant to stamp`);
  }
  return content.replace(pattern, `export const ${name} = "${value}";`);
}

// pure so a failed match throws before anything is written
export function stampBuildInfo(
  content: string,
  stamp: { version?: string; sha?: string },
): string {
  let stamped = content;
  if (stamp.sha) {
    stamped = replaceConstant(stamped, "GIT_SHA", GIT_SHA_PATTERN, stamp.sha);
  }
  if (stamp.version) {
    stamped = replaceConstant(
      stamped,
      "VERSION",
      VERSION_PATTERN,
      stamp.version,
    );
  }
  return stamped;
}

async function getGitSha(root: string): Promise<string> {
  try {
    const cmd = new Deno.Command("git", {
      args: ["rev-parse", "--short", "HEAD"],
      cwd: root,
      stdout: "piped",
      stderr: "null",
    });
    const { success, stdout } = await cmd.output();
    if (!success) return "";
    return new TextDecoder().decode(stdout).trim();
  } catch {
    return "";
  }
}

async function downloadDeno(
  runner: BuildRunner,
  root: string,
  target?: string,
): Promise<boolean> {
  const downloadArgs = ["run", "-A", "scripts/download_deno.ts"];
  if (target) {
    downloadArgs.push("--target", target);
  }

  console.log(`Downloading embedded deno runtime...`);
  if (await runner.run(downloadArgs, root)) return true;
  if (runner.interrupted) return false;
  throw new Error("Failed to download deno binary for embedding");
}

export interface DenoConfig {
  imports?: Record<string, string>;
  scopes?: Record<string, Record<string, string>>;
  workspace?: string[];
}

export interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export type ImportSource = DenoConfig | PackageJson;

export function npmExternals(sources: readonly ImportSource[]): string[] {
  const names = new Set<string>();
  for (const source of sources) {
    const deno = source as DenoConfig;
    // a package.json "imports" field can hold condition objects
    const maps = [deno.imports, ...Object.values(deno.scopes ?? {})];
    for (const map of maps) {
      for (
        const [name, target] of Object.entries(
          (map ?? {}) as Record<string, unknown>,
        )
      ) {
        if (typeof target === "string" && target.startsWith("npm:")) {
          names.add(name);
        }
      }
    }
    const pkg = source as PackageJson;
    for (
      const deps of [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.optionalDependencies,
        pkg.peerDependencies,
      ]
    ) {
      for (const name of Object.keys(deps ?? {})) names.add(name);
    }
  }
  return [...names].sort();
}

// bundles cleanly and its folder dwarfs the code it runs; a transitive package is
// listed only once its code reaches the bundle, so new ones fail the check
export const INLINED_NPM_PACKAGES: readonly string[] = [
  "@modelcontextprotocol/server",
  "@modelcontextprotocol/core",
  "@opentelemetry/api",
  "@opentelemetry/api-logs",
  "@opentelemetry/context-async-hooks",
  "@opentelemetry/core",
  "@opentelemetry/otlp-transformer",
  "@opentelemetry/resources",
  "@opentelemetry/sdk-logs",
  "@opentelemetry/sdk-metrics",
  "@opentelemetry/sdk-trace-base",
  "@opentelemetry/semantic-conventions",
  "@babel/parser",
  "@vercel/beautiful-mermaid",
  "@dagrejs/dagre",
];

// a listed package's own source maps can place files under its scope's folder
export function isInlinedNpmPackage(name: string): boolean {
  return INLINED_NPM_PACKAGES.some((listed) =>
    name === listed ||
    (listed.startsWith("@") && name === `${listed.split("/")[0]}/node_modules`)
  );
}

// an empty list would inline every npm package into the bundle
export function requireNpmExternals(
  { configs, paths }: { configs: readonly ImportSource[]; paths: string[] },
): string[] {
  const externals = npmExternals(configs).filter((name) =>
    !isInlinedNpmPackage(name)
  );
  if (externals.length === 0) {
    throw new Error(
      `No npm imports found in ${paths.join(", ")}; refusing to bundle ` +
        "with every npm package inlined",
    );
  }
  return externals;
}

async function readOptional(path: string): Promise<string | undefined> {
  return await Deno.readTextFile(path).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  });
}

async function memberDirs(root: string, member: string): Promise<string[]> {
  if (!isGlob(member)) return [join(root, member)];
  const dirs: string[] = [];
  for await (const entry of expandGlob(member, { root, includeDirs: true })) {
    if (entry.isDirectory) dirs.push(entry.path);
  }
  return dirs.sort();
}

export async function readWorkspaceConfigs(
  root: string,
): Promise<{ configs: ImportSource[]; paths: string[] }> {
  const configs: ImportSource[] = [];
  const paths: string[] = [];
  const read = async (dir: string): Promise<DenoConfig | undefined> => {
    let denoConfig: DenoConfig | undefined;
    for (const name of ["deno.json", "deno.jsonc"]) {
      const text = await readOptional(join(dir, name));
      if (text === undefined) continue;
      denoConfig = parseJsonc(text) as DenoConfig;
      configs.push(denoConfig);
      paths.push(join(dir, name));
      break;
    }
    const pkg = await readOptional(join(dir, "package.json"));
    if (pkg !== undefined) {
      configs.push(JSON.parse(pkg) as PackageJson);
      paths.push(join(dir, "package.json"));
    }
    return denoConfig;
  };
  const rootConfig = await read(root);
  if (rootConfig === undefined) {
    throw new Error(`No deno.json or deno.jsonc in ${root}`);
  }
  for (const member of rootConfig.workspace ?? []) {
    for (const dir of await memberDirs(root, member)) await read(dir);
  }
  return { configs, paths };
}

// relative() yields an absolute path across Windows drives
function isOutside(rel: string, path: string): boolean {
  return rel === ".." || rel.startsWith(`..${SEPARATOR}`) || rel === path;
}

function packageAt(segments: readonly string[]): string | undefined {
  const [first, second] = segments;
  if (first === undefined || first.startsWith(".")) return undefined;
  if (!first.startsWith("@")) return first;
  return second === undefined ? undefined : `${first}/${second}`;
}

// a source under <npmCache>/<any registry host>/ or node_modules was inlined
export function inlinedNpmPackages(
  sources: readonly string[],
  { bundleDir, npmCache }: { bundleDir: string; npmCache: string },
): string[] {
  const names = new Set<string>();
  for (const source of sources) {
    // a source on another drive than the bundle is written as a file URL
    const path = source.startsWith("file:")
      ? fromFileUrl(source)
      : resolve(bundleDir, source);
    const inCache = relative(npmCache, path);
    const name = !isOutside(inCache, path)
      ? packageAt(inCache.split(SEPARATOR).slice(1))
      : nodeModulesPackage(path);
    if (name !== undefined) names.add(name);
  }
  return [...names].sort();
}

// sources that are not repo paths would make the inlined check pass blind
export function requireRepoSources(
  sources: readonly string[],
  { bundleDir, root }: { bundleDir: string; root: string },
): void {
  const within = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel !== "" && !isOutside(rel, path);
  };
  // a URL or specifier resolves to a junk path under the bundle dir itself
  const inRepo = sources.some((source) => {
    const path = resolve(bundleDir, source);
    return within(root, path) && !within(bundleDir, path);
  });
  if (!inRepo) {
    throw new Error(
      "No source-map source resolves inside the repo, so the check for " +
        "inlined npm packages cannot run",
    );
  }
}

export interface BundleChunk {
  name: string;
  text: string;
}

export interface CommonJsEntryChunk {
  chunk: string;
  /** The module's path as esbuild wrote it, relative to the bundling cwd. */
  source: string | undefined;
}

// esbuild gives a dynamically imported CommonJS module only a default export
export function commonJsEntryChunks(
  chunks: readonly BundleChunk[],
): CommonJsEntryChunk[] {
  const byName = new Map(chunks.map((chunk) => [chunk.name, chunk.text]));
  const found: CommonJsEntryChunk[] = [];
  for (const { name, text } of chunks) {
    const entry = /^export default (require_[\w$]+)\(\);$/m.exec(text);
    if (entry === null) continue;
    found.push({ chunk: name, source: commonJsSource(entry[1], text, byName) });
  }
  return found.sort((a, b) => a.chunk.localeCompare(b.chunk));
}

function escapeIdentifier(id: string): string {
  return id.replaceAll("$", "\\$");
}

// the require_ function is defined in the chunk or imported from a sibling
function commonJsSource(
  id: string,
  text: string,
  byName: ReadonlyMap<string, string>,
): string | undefined {
  const defined = (name: string, body: string) =>
    new RegExp(`var ${escapeIdentifier(name)} = __commonJS\\(\\{\\s*"([^"]+)"`)
      .exec(body)?.[1];
  const local = defined(id, text);
  if (local !== undefined) return local;
  for (const match of text.matchAll(/import \{([^}]*)\} from "\.\/([^"]+)"/g)) {
    for (const binding of match[1].split(",")) {
      const [original, alias] = binding.trim().split(/\s+as\s+/);
      if ((alias ?? original) !== id) continue;
      const sibling = byName.get(match[2]);
      return sibling === undefined ? undefined : defined(original, sibling);
    }
  }
  return undefined;
}

function nodeModulesPackage(path: string): string | undefined {
  const segments = path.split(SEPARATOR);
  const at = segments.lastIndexOf("node_modules");
  return at === -1 ? undefined : packageAt(segments.slice(at + 1));
}

async function npmCacheDir(root: string): Promise<string> {
  const { success, stdout } = await new Deno.Command("deno", {
    args: ["info", "--json"],
    cwd: root,
    stdout: "piped",
    stderr: "inherit",
  }).output();
  const npmCache = success
    ? (JSON.parse(new TextDecoder().decode(stdout)) as { npmCache?: unknown })
      .npmCache
    : undefined;
  if (typeof npmCache !== "string") {
    throw new Error("deno info --json did not report the npm cache directory");
  }
  return npmCache;
}

export function bundleArgs(
  outDir: string,
  externals: readonly string[],
): string[] {
  return [
    "bundle",
    "--platform",
    "deno",
    "--format",
    "esm",
    "--code-splitting",
    // telemetry and serve read error.constructor.name, which esbuild renames
    "--keep-names",
    "--sourcemap=linked",
    "--outdir",
    outDir,
    // the = form, since a bare --external would swallow the entry
    ...externals.map((name) => `--external=${name}`),
    "main.ts",
  ];
}

// Deno applies a linked map only when it is included; one flag per map
// outgrows Windows' 32767-character command line
export function sourceMapIncludes(
  outDir: string,
  fileNames: readonly string[],
): string[] {
  return fileNames.some((name) => name.endsWith(".map"))
    ? ["--include", outDir]
    : [];
}

export interface StampedBuildSteps {
  stamp: () => Promise<void>;
  build: () => Promise<boolean>;
  restore: () => Promise<void>;
}

export async function runStampedBuild(
  steps: StampedBuildSteps,
): Promise<boolean> {
  try {
    await steps.stamp();
    return await steps.build();
  } finally {
    await steps.restore();
  }
}

// never throws, so one failed removal cannot skip the next
async function removeBuildDir(dir: string, label: string): Promise<void> {
  try {
    await Deno.remove(dir, { recursive: true });
    console.log(`Cleaned up ${label}`);
  } catch {
    // Directory may not exist — that's fine
  }
}

// undefined content or bundleDir means there is nothing there to restore
export async function restoreBuildState(
  versionFile: string,
  originalContent: string | undefined,
  denoResourcesDir: string,
  bundleDir: string | undefined,
): Promise<void> {
  try {
    if (originalContent !== undefined) {
      await Deno.writeTextFile(versionFile, originalContent);
    }
  } finally {
    await removeBuildDir(denoResourcesDir, "resources/deno/");
    if (bundleDir !== undefined) {
      await removeBuildDir(bundleDir, "build/bundle/");
    }
  }
}

// a misspelled --no-bundle must fail the build, not ship the bundled one
export function parseCompileOptions(argv: readonly string[]): CompileOptions {
  const refused: string[] = [];
  const args = parseArgs([...argv], {
    string: ["output", "target", "version"],
    boolean: ["bundle", "app-platform"],
    negatable: ["bundle", "app-platform"],
    alias: {
      "o": "output",
      "t": "target",
      "v": "version",
    },
    default: {
      "output": "swamp",
      // rollback: set this to false to ship the unbundled build again
      "bundle": true,
      "app-platform": true,
    },
    unknown: (arg) => {
      refused.push(arg);
      return false;
    },
  });
  if (refused.length > 0) {
    throw new Error(
      `Unknown argument(s): ${refused.join(", ")}. compile.ts accepts ` +
        "--output (-o), --target (-t), --version (-v), --no-bundle and " +
        "--no-app-platform.",
    );
  }
  return {
    output: resolve(args.output || "swamp"),
    target: args.target,
    version: args.version,
    bundle: args.bundle,
    appPlatform: args["app-platform"],
  };
}

const APP_PLATFORM_DIR = join("packages", "app-platform");

async function readMinor(path: string): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(await Deno.readTextFile(path));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const minor = (parsed as { minor?: unknown }).minor;
    return typeof minor === "number" ? minor : undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** Undefined when every major under packages/app-platform has a build in dist at the source's minor. */
export async function appPlatformDistProblem(
  root: string,
): Promise<string | undefined> {
  const source = join(root, APP_PLATFORM_DIR);
  const majors: string[] = [];
  for await (const entry of Deno.readDir(source)) {
    if (entry.isDirectory && /^\d+$/.test(entry.name)) majors.push(entry.name);
  }
  if (majors.length === 0) {
    return `no app platform source found under ${APP_PLATFORM_DIR}`;
  }
  const rebuild = "Run `deno run build-app-platform` first, or pass " +
    "--no-app-platform to build a swamp that refuses every app.";
  for (const major of majors.sort()) {
    const want = await readMinor(join(source, major, "platform.json"));
    const built = await readMinor(join(source, "dist", major, "platform.json"));
    if (built === undefined) {
      return `app platform ${major} is not built ` +
        `(${join(APP_PLATFORM_DIR, "dist", major)} is missing). ${rebuild}`;
    }
    if (built !== want) {
      return `app platform ${major} in ${join(APP_PLATFORM_DIR, "dist")} is ` +
        `${major}.${built} but the source is ${major}.${want}. ${rebuild}`;
    }
    const builtDir = join(source, "dist", major);
    for (const raw of ["dev", "types"]) {
      if (await exists(join(builtDir, raw))) {
        return `app platform ${major} in ${join(APP_PLATFORM_DIR, "dist")} ` +
          `still holds ${raw}/, so it was built but not packed. ${rebuild}`;
      }
    }
    if (!(await exists(join(builtDir, AUTHORING_ARCHIVE)))) {
      return `app platform ${major} in ${join(APP_PLATFORM_DIR, "dist")} ` +
        `has no ${AUTHORING_ARCHIVE}. ${rebuild}`;
    }
  }
  return undefined;
}

async function main(): Promise<boolean> {
  const options = parseCompileOptions(Deno.args);

  // every path below is the repo root's, so the script runs from any directory
  const root = await Deno.realPath(join(import.meta.dirname ?? ".", ".."));
  const versionFile = join(root, VERSION_FILE);

  // stamp the version only when given (CI passes --version); dev builds keep
  // the source default, so the original is saved to restore after compile
  const originalContent = await Deno.readTextFile(versionFile);
  const sha = await getGitSha(root);
  const stamped = stampBuildInfo(originalContent, {
    version: options.version,
    sha,
  });
  if (sha) {
    console.log(`Git SHA: ${sha}`);
  }
  if (options.version) {
    console.log(`Version: ${options.version}`);
  } else {
    console.log(
      "No --version provided; using source-default version (dev build)",
    );
  }
  console.log(
    options.bundle ? "Build: bundled" : "Build: unbundled (--no-bundle)",
  );
  if (options.appPlatform) {
    const problem = await appPlatformDistProblem(root);
    if (problem !== undefined) {
      console.error(`Error: ${problem}`);
      return false;
    }
  } else {
    console.log("App platform: left out (--no-app-platform)");
  }
  const wroteStamp = stamped !== originalContent;

  const runner = new BuildRunner();
  return await withInterruptGuard(runner, () =>
    runStampedBuild({
      stamp: async () => {
        if (wroteStamp) {
          await Deno.writeTextFile(versionFile, stamped);
        }
      },
      build: () => compile(runner, options, root),
      restore: () =>
        restoreBuildState(
          versionFile,
          wroteStamp ? originalContent : undefined,
          join(root, "resources", "deno"),
          options.bundle ? join(root, BUNDLE_DIR) : undefined,
        ),
    }));
}

export interface CompileInputs {
  entry: string;
  dashboardDistExists: boolean;
  /** The app platform's build, which serve answers `/app-platform/` from. */
  appPlatformDistExists: boolean;
  extraIncludes: readonly string[];
}

export function compileArgs(
  options: { output: string; target?: string },
  inputs: CompileInputs,
): string[] {
  // individual flags, not --allow-all, to avoid auto-granting future
  // permission categories; Deno.open on device nodes then fails, so
  // extensions use Deno.Command for hardware I/O
  const args = [
    "compile",
    "--unstable-bundle",
    // Deno marks listening with SO_REUSEPORT unstable; serve --reuse-port needs it
    "--unstable-net",
    // the dashboard's build packages stay in the workspace but never ship
    "--exclude-unused-npm",
    "--allow-read",
    "--allow-write",
    "--allow-env",
    "--allow-run",
    "--allow-sys",
    "--allow-net",
    // ffi is for libc/libproc calls: raising the fd limit, the auth gate's
    // ancestry check, and /proc and sysctl reads for writer liveness.
    "--allow-ffi",
    "--include",
    ".claude/skills",
    "--include",
    "resources/deno",
    // a Worker's module is loaded by URL at run time, so it is named here
    "--include",
    "src/infrastructure/datastore_v3/head_base/head_base_fold_worker.ts",
    // swamp app init copies these into a new app
    "--include",
    "packages/app-sdk",
    "--include",
    "packages/client",
    // included only when pre-built; CI builds it before compile
    ...(inputs.dashboardDistExists
      ? ["--include", "packages/dashboard/dist"]
      : []),
    // main() refuses a missing or stale build unless --no-app-platform
    ...(inputs.appPlatformDistExists
      ? ["--include", "packages/app-platform/dist"]
      : []),
    ...inputs.extraIncludes,
    "--exclude",
    "agent-constraints",
    "--exclude",
    ".agents",
    "--exclude",
    ".claude/skills/ddd",
    "--exclude",
    ".claude/skills/github-pr",
    "--exclude",
    ".claude/skills/jujutsu",
    "--exclude",
    ".claude/skills/issue-lifecycle",
    "--exclude",
    ".claude/skills/skill-creator",
    "--exclude",
    ".claude/skills/terminal-output",
    "--exclude",
    ".github",
    "--exclude",
    ".vault-test-vault",
    "--exclude",
    "design",
    "--exclude",
    "evals",
    "--exclude",
    "integration",
    "--exclude",
    "scripts",
    "--exclude",
    "verification",
    "--exclude",
    "workflows",
  ];

  if (options.target) {
    args.push("--target", options.target);
  }

  args.push("--output", options.output, inputs.entry);
  return args;
}

const FORWARDED_SIGNALS: Deno.Signal[] = Deno.build.os === "windows"
  ? ["SIGINT", "SIGBREAK"]
  : ["SIGINT", "SIGTERM", "SIGHUP"];

export interface BuildChild {
  readonly status: Promise<{ success: boolean }>;
  kill(): void;
}

export type SpawnDeno = (args: readonly string[], cwd: string) => BuildChild;

const spawnDeno: SpawnDeno = (args, cwd) =>
  new Deno.Command("deno", {
    args: [...args],
    cwd,
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();

// an interrupt stops the running child and fails every later step, so the
// restore runs after the child has exited instead of the signal killing us
export class BuildRunner {
  #interrupted = false;
  #child: BuildChild | undefined;

  constructor(private readonly spawn: SpawnDeno = spawnDeno) {}

  get interrupted(): boolean {
    return this.#interrupted;
  }

  // true when the build was already interrupted, so the caller can force-quit
  interrupt(): boolean {
    const repeated = this.#interrupted;
    this.#interrupted = true;
    try {
      this.#child?.kill();
    } catch {
      // already exited
    }
    return repeated;
  }

  async run(args: readonly string[], cwd: string): Promise<boolean> {
    if (this.#interrupted) return false;
    console.log(`Running: deno ${args.join(" ")}`);
    const child = this.spawn(args, cwd);
    this.#child = child;
    try {
      return (await child.status).success && !this.#interrupted;
    } finally {
      this.#child = undefined;
    }
  }
}

async function withInterruptGuard<T>(
  runner: BuildRunner,
  work: () => Promise<T>,
): Promise<T> {
  // a second signal force-quits, skipping the restore, if the first hangs
  const interrupt = () => {
    if (runner.interrupt()) Deno.exit(130);
  };
  for (const signal of FORWARDED_SIGNALS) {
    Deno.addSignalListener(signal, interrupt);
  }
  try {
    return await work();
  } finally {
    for (const signal of FORWARDED_SIGNALS) {
      Deno.removeSignalListener(signal, interrupt);
    }
  }
}

async function bundle(
  runner: BuildRunner,
  root: string,
): Promise<string[] | undefined> {
  const externals = requireNpmExternals(await readWorkspaceConfigs(root));
  // a leftover from an interrupted build would be embedded with the new one
  await Deno.remove(join(root, BUNDLE_DIR), { recursive: true }).catch(
    (error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    },
  );
  if (!(await runner.run(bundleArgs(BUNDLE_DIR, externals), root))) {
    return undefined;
  }
  const fileNames: string[] = [];
  const sources: string[] = [];
  const chunks: BundleChunk[] = [];
  for await (const entry of Deno.readDir(join(root, BUNDLE_DIR))) {
    if (!entry.isFile) continue;
    fileNames.push(entry.name);
    if (entry.name.endsWith(".js")) {
      chunks.push({
        name: entry.name,
        text: await Deno.readTextFile(join(root, BUNDLE_DIR, entry.name)),
      });
    }
    if (entry.name.endsWith(".map")) {
      const map = JSON.parse(
        await Deno.readTextFile(join(root, BUNDLE_DIR, entry.name)),
      ) as { sources?: string[] };
      sources.push(...(map.sources ?? []));
    }
  }
  // map sources hold resolved paths, so every base they meet must be resolved
  const realRoot = await Deno.realPath(root);
  const realBundleDir = await Deno.realPath(join(root, BUNDLE_DIR));
  const npmCache = await npmCacheDir(root);
  const realNpmCache = await Deno.realPath(npmCache).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return npmCache;
    throw error;
  });
  if (runner.interrupted) return undefined;
  requireRepoSources(sources, { bundleDir: realBundleDir, root: realRoot });
  const inlined = inlinedNpmPackages(sources, {
    bundleDir: realBundleDir,
    npmCache: realNpmCache,
  }).filter((name) => !isInlinedNpmPackage(name));
  if (inlined.length > 0) {
    throw new Error(
      `The bundle inlined npm packages that should stay external: ` +
        `${inlined.join(", ")}. Declare each in a workspace deno.json, ` +
        "deno.jsonc or package.json, and import it by that bare name rather " +
        'than an npm: specifier (for example "zod", not "npm:zod@4").',
    );
  }
  const commonJsEntries = commonJsEntryChunks(chunks);
  if (commonJsEntries.length > 0) {
    const described = commonJsEntries.map(({ chunk, source }) => {
      const pkg = source === undefined ? [] : inlinedNpmPackages([source], {
        bundleDir: realRoot,
        npmCache: realNpmCache,
      });
      return pkg.length > 0 ? `${chunk} (${pkg[0]})` : chunk;
    });
    throw new Error(
      `The bundle has CommonJS modules imported dynamically, which expose ` +
        `only a default export: ${described.join(", ")}. Import the package ` +
        "statically, or re-export what you use from a local module and " +
        "import that dynamically.",
    );
  }
  return sourceMapIncludes(BUNDLE_DIR, fileNames);
}

async function compile(
  runner: BuildRunner,
  options: CompileOptions,
  root: string,
): Promise<boolean> {
  if (!(await downloadDeno(runner, root, options.target))) return false;

  let entry = "main.ts";
  let extraIncludes: string[] = [];
  if (options.bundle) {
    const mapIncludes = await bundle(runner, root);
    if (mapIncludes === undefined) return false;
    entry = join(BUNDLE_DIR, "main.js");
    extraIncludes = mapIncludes;
  }

  const dashboardDistExists = await Deno.stat(
    join(root, "packages", "dashboard", "dist"),
  ).then(() => true).catch(() => false);
  const appPlatformDistExists = options.appPlatform;
  return await runner.run(
    compileArgs(options, {
      entry,
      dashboardDistExists,
      appPlatformDistExists,
      extraIncludes,
    }),
    root,
  );
}

if (import.meta.main) {
  if (!(await main())) {
    Deno.exit(1);
  }
}
