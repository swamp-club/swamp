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

import { basename, dirname, fromFileUrl, join } from "@std/path";
import { parseDocument, visit } from "yaml";
import { emptyBehaviorQuery } from "../src/domain/models/behavior_query.ts";
import { parseDefinitionText } from "../src/infrastructure/persistence/definition_file_parse.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
  listDefinitionFiles,
} from "../src/infrastructure/persistence/definition_scan_source.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createCrossWorkspaceSearchDeps,
  crossWorkspaceBehaviorSearch,
} from "../src/libswamp/workspace/cross_workspace_search.ts";

const SCRIPT = fromFileUrl(import.meta.url);
const REPO_ROOT = dirname(dirname(SCRIPT));
const MIB = 1024 * 1024;
const NO_TIMEOUT_MS = 60 * 60 * 1000;
const SWEEP_CONCURRENCY = [1, 2, 4, 8, 16];
const STRESS_CONCURRENCY = [1, 2, 4, 8];
const CONTENDED_CUTOFF_MS = 60_000;
const MARKER = "swampVersion: '1'\n";

// definition sizes by quantile in the largest real repo measured
const SIZE_QUANTILES: ReadonlyArray<readonly [number, number]> = [
  [0, 150],
  [0.1, 180],
  [0.5, 395],
  [0.9, 6618],
  [0.99, 13980],
  [1, 56319],
];
// share of definitions 2, 3 and 4 folders below models/
const DEPTH_WEIGHTS: ReadonlyArray<readonly [number, number]> = [
  [2, 0.49],
  [3, 0.48],
  [4, 0.03],
];

type ScanSpec = {
  kind: "scan";
  folder: string;
  limits: DefinitionScanLimits;
};
type SplitSpec = {
  kind: "split";
  folder: string;
  limits: DefinitionScanLimits;
};
type SweepSpec = {
  kind: "sweep";
  configDir: string;
  dataDir: string;
  limits: DefinitionScanLimits;
  concurrency: number;
};
type Spec = ScanSpec | SplitSpec | SweepSpec;

interface Measured {
  wallMs: number;
  baselineRss: number;
  peakRss: number;
  peakHeap: number;
  detail: Record<string, unknown>;
}

interface Census {
  files: number;
  entries: number;
  depth: number;
  bytes: number;
  largestFile: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededUuid(random: () => number): string {
  const hex = Array.from(
    { length: 32 },
    () => Math.floor(random() * 16).toString(16),
  );
  hex[12] = "4";
  hex[16] = "89ab"[Math.floor(random() * 4)];
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${
    s.slice(16, 20)
  }-${s.slice(20)}`;
}

/** log-linear interpolation between the measured quantiles */
function sampleSize(random: () => number): number {
  const u = random();
  for (let i = 1; i < SIZE_QUANTILES.length; i++) {
    const [q1, s1] = SIZE_QUANTILES[i];
    const [q0, s0] = SIZE_QUANTILES[i - 1];
    if (u <= q1) {
      const t = (u - q0) / (q1 - q0);
      return Math.round(
        Math.exp(Math.log(s0) + t * (Math.log(s1) - Math.log(s0))),
      );
    }
  }
  return SIZE_QUANTILES[SIZE_QUANTILES.length - 1][1];
}

function sampleDepth(random: () => number): number {
  let u = random();
  for (const [depth, weight] of DEPTH_WEIGHTS) {
    if (u < weight) return depth;
    u -= weight;
  }
  return 2;
}

function header(random: () => number, name: string, type?: string): string {
  return `${type ? `type: '${type}'\ntypeVersion: 2026.06.01.1\n` : ""}id: ${
    seededUuid(random)
  }\nname: ${name}\nversion: 1\n`;
}

function realisticDefinition(
  random: () => number,
  name: string,
  type: string,
  size: number,
): string {
  let text = header(random, name, type) +
    `description: Manages the ${name} resource for the ${
      type.split("/").pop()
    } stack.\n` +
    `tags:\n  app: platform\n  env: ${random() < 0.5 ? "prod" : "dev"}\n` +
    `globalArguments:\n  region: us-east-1\n  timeout: 5m\n`;
  if (text.length < size) {
    text += "  inline: |\n";
    const line = "    key: value-of-a-typical-manifest-line\n";
    while (text.length + line.length <= size) text += line;
  }
  return text;
}

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function buildRealisticRepo(
  dir: string,
  seed: number,
  definitions: number,
): Promise<void> {
  const random = mulberry32(seed);
  await write(join(dir, ".swamp.yaml"), MARKER);
  const namespaces = Array.from(
    { length: 3 + Math.floor(random() * 4) },
    (_, i) => `@ns${i}`,
  );
  for (let i = 0; i < definitions; i++) {
    const ns = namespaces[Math.floor(random() * namespaces.length)];
    const depth = sampleDepth(random);
    const folders = [ns];
    while (folders.length < depth) {
      folders.push(`t${Math.floor(random() * 8)}`);
    }
    const type = folders.join("/");
    await write(
      join(dir, "models", ...folders, `${seededUuid(random)}.yaml`),
      realisticDefinition(random, `def-${i}`, type, sampleSize(random)),
    );
  }
}

type CostlyShape = "keys" | "inputs" | "flow" | "deep" | "block";
const COSTLY_SHAPES: readonly CostlyShape[] = [
  "keys",
  "inputs",
  "flow",
  "deep",
  "block",
];

/** alias-free YAML up to size bytes, built to cost the most per byte to parse */
function costlyDefinition(
  random: () => number,
  name: string,
  shape: CostlyShape,
  size: number,
): string {
  const parts: string[] = [header(random, name)];
  let length = parts[0].length;
  const push = (chunk: string): boolean => {
    if (length + chunk.length > size) return false;
    parts.push(chunk);
    length += chunk.length;
    return true;
  };
  let i = 0;
  const key = () => `k${(i++).toString(36)}`;
  switch (shape) {
    case "keys":
      push("globalArguments:\n");
      while (push(`  ${key()}: 1\n`));
      break;
    case "inputs":
      push("inputs:\n  type: object\n  properties:\n");
      while (
        push(
          `    ${key()}:\n      type: object\n      properties:\n        a:\n          type: string\n        b:\n          type: integer\n`,
        )
      );
      break;
    case "flow":
      push("globalArguments:\n");
      while (push(`  ${key()}: {a: {b: [1, {c: [2, 3]}, {d: e}]}}\n`));
      break;
    case "deep": {
      push("globalArguments:\n");
      const levels = 32;
      let block = "";
      for (let level = 2; level <= levels; level++) {
        block += `${"  ".repeat(level)}n:\n`;
      }
      block += `${"  ".repeat(levels + 1)}v: 1\n`;
      while (push(`  ${key()}:\n${block}`));
      break;
    }
    case "block":
      push("globalArguments:\n  inline: |\n");
      while (push("    key: value-of-a-typical-manifest-line\n"));
      break;
  }
  return parts.join("");
}

async function buildCostlyRepo(
  dir: string,
  shape: CostlyShape,
  limits: DefinitionScanLimits,
): Promise<void> {
  const random = mulberry32(7);
  await write(join(dir, ".swamp.yaml"), MARKER);
  const fileSize = limits.maxFileBytes;
  const count = Math.max(1, Math.floor(limits.maxTotalBytes / fileSize));
  for (let i = 0; i < count; i++) {
    await write(
      join(dir, "models", "t", "u", `${i}.yaml`),
      costlyDefinition(random, `big-${i}`, shape, fileSize),
    );
  }
}

/** spreads count entries over folders of perFolder, so folders count too */
function folderLayout(count: number, perFolder: number): number[] {
  const sizes: number[] = [];
  for (let left = count; left > 0; left -= perFolder) {
    sizes.push(Math.min(perFolder, left));
  }
  return sizes;
}

async function buildManyFilesRepo(
  dir: string,
  limits: DefinitionScanLimits,
  oversized: boolean,
): Promise<void> {
  const random = mulberry32(11);
  await write(join(dir, ".swamp.yaml"), MARKER);
  const layout = folderLayout(limits.maxFiles, 1000);
  let n = 0;
  for (const [f, size] of layout.entries()) {
    const folder = join(dir, "models", `g${f}`);
    await Deno.mkdir(folder, { recursive: true });
    for (let i = 0; i < size; i++, n++) {
      const path = join(folder, `${n}.yaml`);
      if (oversized) {
        // sparse: over the size limit by stat, with nothing on disk
        const file = await Deno.create(path);
        await file.truncate(limits.maxFileBytes + 1);
        file.close();
      } else {
        await Deno.writeTextFile(path, header(random, `d${n}`));
      }
    }
  }
}

async function buildManyEntriesRepo(
  dir: string,
  limits: DefinitionScanLimits,
): Promise<void> {
  const random = mulberry32(13);
  await write(join(dir, ".swamp.yaml"), MARKER);
  const chain = Array.from({ length: limits.maxDepth }, (_, i) => `d${i}`);
  await write(
    join(dir, "models", ...chain, "deep.yaml"),
    header(random, "deep"),
  );
  // the chain's folders and its one file are entries too
  const junk = limits.maxEntries - chain.length - 1;
  const perFolder = 1000;
  const folders = Math.ceil(junk / (perFolder + 1));
  const layout = folderLayout(junk - folders, perFolder);
  for (const [f, size] of layout.entries()) {
    const folder = join(dir, "models", `j${f}`);
    await Deno.mkdir(folder, { recursive: true });
    for (let i = 0; i < size; i++) {
      await Deno.writeTextFile(join(folder, `${i}.txt`), "");
    }
  }
}

async function buildLargeMarkerRepo(
  dir: string,
  limits: DefinitionScanLimits,
): Promise<void> {
  const random = mulberry32(17);
  let marker = MARKER + "extra:\n";
  let i = 0;
  const line = () => `  k${(i++).toString(36)}: 1\n`;
  for (
    let next = line();
    marker.length + next.length <= limits.maxFileBytes;
    next = line()
  ) {
    marker += next;
  }
  await write(join(dir, ".swamp.yaml"), marker);
  await write(join(dir, "models", "t", "a.yaml"), header(random, "a"));
}

async function census(
  folder: string,
  limits: DefinitionScanLimits,
): Promise<Census> {
  const result: Census = {
    files: 0,
    entries: 0,
    depth: 0,
    bytes: 0,
    largestFile: 0,
  };
  const walk = async (dir: string, depth: number): Promise<void> => {
    result.depth = Math.max(result.depth, depth);
    for await (const entry of Deno.readDir(dir)) {
      result.entries++;
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        await walk(path, depth + 1);
      } else if (entry.name.endsWith(".yaml")) {
        result.files++;
        const size = (await Deno.stat(path)).size;
        result.largestFile = Math.max(result.largestFile, size);
        if (size <= limits.maxFileBytes) result.bytes += size;
      }
    }
  };
  try {
    await walk(join(folder, "models"), 0);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return result;
}


/** as definition_scan_source.ts checks it, which does not export it */
function holdsYamlAlias(text: string): boolean {
  try {
    const document = parseDocument(text, { uniqueKeys: false });
    if (document.errors.length > 0) return true;
    let found = false;
    visit(document, {
      Alias() {
        found = true;
        return visit.BREAK;
      },
    });
    return found;
  } catch {
    return true;
  }
}

async function peakRssFromProc(): Promise<number | undefined> {
  try {
    const status = await Deno.readTextFile("/proc/self/status");
    const match = status.match(/^VmHWM:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

async function runScenario(spec: Spec): Promise<Measured> {
  const baseline = Deno.memoryUsage();
  let peakHeap = baseline.heapUsed;
  let sampledRss = baseline.rss;
  const sample = () => {
    const now = Deno.memoryUsage();
    peakHeap = Math.max(peakHeap, now.heapUsed);
    sampledRss = Math.max(sampledRss, now.rss);
  };
  const timer = setInterval(sample, 2);
  const start = performance.now();
  let detail: Record<string, unknown>;
  try {
    detail = await measure(spec, sample);
  } finally {
    clearInterval(timer);
  }
  const wallMs = performance.now() - start;
  sample();
  return {
    wallMs,
    baselineRss: baseline.rss,
    peakRss: (await peakRssFromProc()) ?? sampledRss,
    peakHeap,
    detail,
  };
}

async function measure(
  spec: Spec,
  sample: () => void,
): Promise<Record<string, unknown>> {
  switch (spec.kind) {
    case "scan": {
      const result = await new DefinitionScanSource(spec.limits).summaries({
        name: "bench",
        folder: spec.folder,
      });
      sample();
      return result.kind === "scanned"
        ? {
          kind: "scanned",
          summaries: result.summaries.length,
          brokenFiles: result.brokenFiles,
        }
        : result.kind === "skipped"
        ? { kind: "skipped", reason: result.reason, limit: result.limit }
        : { kind: result.kind };
    }
    case "split": {
      const models = join(spec.folder, "models");
      const listing = await listDefinitionFiles(models, spec.limits);
      if (listing.kind !== "listed") return { kind: "too_large" };
      const texts: Array<{ text: string; segments: readonly string[] }> = [];
      for (const file of listing.files) {
        const info = await Deno.stat(file.path);
        if (!info.isFile || info.size > spec.limits.maxFileBytes) continue;
        texts.push({
          text: await Deno.readTextFile(file.path),
          segments: file.pathSegments,
        });
      }
      let start = performance.now();
      let aliases = 0;
      for (const { text } of texts) if (holdsYamlAlias(text)) aliases++;
      const aliasMs = performance.now() - start;
      start = performance.now();
      let broken = 0;
      for (const { text, segments } of texts) {
        if (parseDefinitionText(text, segments).kind === "broken") broken++;
      }
      const parseMs = performance.now() - start;
      return { files: texts.length, aliasMs, parseMs, aliases, broken };
    }
    case "sweep": {
      using shared = createCrossWorkspaceSearchDeps({
        configDir: spec.configDir,
        dataDir: spec.dataDir,
        limits: spec.limits,
      });
      // the scan limits are tuned against the live scan, so the sweep times it, not the index
      const deps = {
        registryAccess: shared.registryAccess,
        source: new DefinitionScanSource(spec.limits),
        concurrency: spec.concurrency,
        scanTimeoutMs: NO_TIMEOUT_MS,
      };
      const ctx = createLibSwampContext();
      let completed: Record<string, unknown> = { kind: "incomplete" };
      for await (
        const event of crossWorkspaceBehaviorSearch(ctx, deps, {
          query: emptyBehaviorQuery,
          workspaces: "all",
        })
      ) {
        sample();
        if (event.kind === "completed") {
          completed = {
            kind: "completed",
            results: event.data.results.length,
            scanned: event.data.scanned.length,
            skipped: event.data.skipped.map((s) =>
              `${s.workspace}:${s.reason}`
            ),
          };
        } else if (event.kind === "error") {
          completed = { kind: "error", message: event.error.message };
        }
      }
      return completed;
    }
  }
}


async function inChild(spec: Spec): Promise<Measured> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", SCRIPT, "--child", JSON.stringify(spec)],
    cwd: REPO_ROOT,
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!output.success) {
    throw new Error(`child failed for ${JSON.stringify(spec)}`);
  }
  return JSON.parse(new TextDecoder().decode(output.stdout)) as Measured;
}

async function register(
  configDir: string,
  workspaces: ReadonlyArray<{ name: string; path: string }>,
): Promise<void> {
  const registry = new WorkspaceRegistryFileRepository(configDir);
  await registry.update((r) => {
    for (const { name, path } of workspaces) {
      r.register({
        name,
        path,
        createdAt: new Date().toISOString(),
        origin: "imported",
      });
    }
  });
}

function parseArgs(args: string[]): {
  real: string[];
  repos: number;
  definitions: number;
  limits: DefinitionScanLimits;
  json: boolean;
} {
  const real: string[] = [];
  let repos = 20;
  let definitions = 300;
  let limits = DEFAULT_DEFINITION_SCAN_LIMITS;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--real") real.push(args[++i]);
    else if (arg === "--repos") repos = Number(args[++i]);
    else if (arg === "--definitions") definitions = Number(args[++i]);
    else if (arg === "--limits") {
      limits = { ...limits, ...JSON.parse(args[++i]) };
    } else if (arg === "--json") json = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return { real, repos, definitions, limits, json };
}

const mib = (bytes: number) => (bytes / MIB).toFixed(1);
const ms = (value: number) => value.toFixed(0);

function row(cells: Array<string | number>): string {
  return `| ${cells.join(" | ")} |`;
}

async function main(): Promise<void> {
  const options = parseArgs(Deno.args);
  const { limits } = options;
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-definition-scan-bench-" }),
  );
  const report: Record<string, unknown> = {
    deno: Deno.version.deno,
    os: Deno.build.os,
    arch: Deno.build.arch,
    limits,
  };
  try {
    const realistic: Array<{ name: string; path: string }> = [];
    for (let r = 0; r < options.repos; r++) {
      const random = mulberry32(1000 + r);
      const count = Math.round(options.definitions * (0.67 + random() * 0.66));
      const path = join(root, "realistic", `ws-${r}`);
      await buildRealisticRepo(path, 1000 + r, count);
      realistic.push({ name: `ws-${r}`, path });
    }
    for (const [i, path] of options.real.entries()) {
      realistic.push({ name: `real-${i}`, path });
    }

    console.log(
      `Deno ${Deno.version.deno} ${Deno.build.os}/${Deno.build.arch}`,
    );
    console.log(`Limits ${JSON.stringify(limits)}\n`);

    console.log("## One scan per workspace\n");
    console.log(
      row([
        "workspace",
        "files",
        "entries",
        "depth",
        "MiB",
        "largest KiB",
        "scan ms",
        "alias ms",
        "parse ms",
        "peak RSS MiB",
        "peak heap MiB",
      ]),
    );
    console.log(row(Array(11).fill("---")));
    const perWorkspace = [];
    for (const { name, path } of realistic) {
      const shape = await census(path, limits);
      const scan = await inChild({ kind: "scan", folder: path, limits });
      const split = await inChild({ kind: "split", folder: path, limits });
      perWorkspace.push({ name, shape, scan, split });
      console.log(row([
        name.startsWith("real-") ? `${name} (${basename(path)})` : name,
        shape.files,
        shape.entries,
        shape.depth,
        mib(shape.bytes),
        (shape.largestFile / 1024).toFixed(1),
        ms(scan.wallMs),
        ms(split.detail.aliasMs as number),
        ms(split.detail.parseMs as number),
        mib(scan.peakRss),
        mib(scan.peakHeap),
      ]));
    }
    report.perWorkspace = perWorkspace;

    const configDir = join(root, "config");
    await register(configDir, realistic);
    console.log(`\n## Full sweep of ${realistic.length} workspaces\n`);
    console.log(
      row([
        "concurrency",
        "wall ms",
        "results",
        "peak RSS MiB",
        "peak heap MiB",
      ]),
    );
    console.log(row(Array(5).fill("---")));
    const sweeps = [];
    for (const concurrency of SWEEP_CONCURRENCY) {
      const sweep = await inChild({
        kind: "sweep",
        configDir,
        dataDir: join(root, "data"),
        limits,
        concurrency,
      });
      sweeps.push({ concurrency, ...sweep });
      console.log(
        row([
          concurrency,
          ms(sweep.wallMs),
          String(sweep.detail.results),
          mib(sweep.peakRss),
          mib(sweep.peakHeap),
        ]),
      );
    }
    report.sweeps = sweeps;

    const stress: Array<{ name: string; path: string }> = [];
    const addStress = async (
      name: string,
      build: (dir: string) => Promise<void>,
    ) => {
      const path = join(root, "stress", name);
      await build(path);
      stress.push({ name, path });
    };
    await addStress("files-tiny", (d) => buildManyFilesRepo(d, limits, false));
    await addStress(
      "files-oversized",
      (d) => buildManyFilesRepo(d, limits, true),
    );
    for (const shape of COSTLY_SHAPES) {
      await addStress(
        `bytes-${shape}`,
        (d) => buildCostlyRepo(d, shape, limits),
      );
    }
    await addStress("entries", (d) => buildManyEntriesRepo(d, limits));
    await addStress("marker", (d) => buildLargeMarkerRepo(d, limits));

    console.log("\n## A workspace at the limits, one shape at a time\n");
    console.log(
      row([
        "shape",
        "files",
        "entries",
        "depth",
        "MiB",
        "scan ms",
        "peak RSS MiB",
        "peak heap MiB",
        "result",
      ]),
    );
    console.log(row(Array(9).fill("---")));
    const stressResults = [];
    for (const { name, path } of stress) {
      const shape = await census(path, limits);
      const scan = await inChild({ kind: "scan", folder: path, limits });
      stressResults.push({ name, path, shape, scan });
      const d = scan.detail;
      console.log(row([
        name,
        shape.files,
        shape.entries,
        shape.depth,
        mib(shape.bytes),
        ms(scan.wallMs),
        mib(scan.peakRss),
        mib(scan.peakHeap),
        d.kind === "scanned"
          ? `scanned ${d.summaries} (${d.brokenFiles} broken)`
          : `${d.reason} ${JSON.stringify(d.limit ?? "")}`,
      ]));
    }
    report.stress = stressResults;

    const worst = [...stressResults].sort((a, b) =>
      b.scan.wallMs - a.scan.wallMs
    )[0];
    console.log(
      `\n## The slowest shape (${worst.name}) scanned n times at once, at concurrency n\n`,
    );
    console.log(row(["n", "wall ms", "peak RSS MiB", "peak heap MiB"]));
    console.log(row(Array(4).fill("---")));
    const contended = [];
    for (const n of STRESS_CONCURRENCY) {
      const dir = join(root, `contended-${n}`);
      const aliases = [];
      for (let i = 0; i < n; i++) {
        // a link per copy: the registry refuses one folder under two names
        const path = join(dir, `copy-${i}`);
        await Deno.mkdir(dir, { recursive: true });
        await Deno.symlink(worst.path, path, { type: "dir" });
        aliases.push({ name: `copy-${i}`, path });
      }
      await register(join(dir, "config"), aliases);
      const sweep = await inChild({
        kind: "sweep",
        configDir: join(dir, "config"),
        dataDir: join(dir, "data"),
        limits,
        concurrency: n,
      });
      contended.push({ n, ...sweep });
      console.log(
        row([n, ms(sweep.wallMs), mib(sweep.peakRss), mib(sweep.peakHeap)]),
      );
      if (sweep.wallMs > CONTENDED_CUTOFF_MS) {
        console.log(
          `\nStopped: n=${n} took over ${CONTENDED_CUTOFF_MS / 1000} s.`,
        );
        break;
      }
    }
    report.contended = { shape: worst.name, runs: contended };

    if (options.json) {
      await Deno.writeTextFile(
        join(Deno.cwd(), "bench_definition_scan.json"),
        JSON.stringify(report, null, 2),
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const childIndex = Deno.args.indexOf("--child");
if (childIndex >= 0) {
  const spec = JSON.parse(Deno.args[childIndex + 1]) as Spec;
  console.log(JSON.stringify(await runScenario(spec)));
} else {
  await main();
}
