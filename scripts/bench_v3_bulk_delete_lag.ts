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
import { fromFileUrl, join } from "@std/path";
import type { SyncWriteTally } from "./bench_v3_bulk_delete_lag_preload.ts";

const args = parseArgs(Deno.args, {
  string: [
    "swamp",
    "runs",
    "concurrency",
    "work-dir",
    "from-snapshot",
    "save-snapshot",
    "repeat",
  ],
  boolean: ["count-sync", "keep"],
  default: { swamp: "swamp", runs: "1100", concurrency: "8", repeat: "1" },
});

const RUNS = Number(args.runs);
const CONCURRENCY = Number(args.concurrency);
const REPEAT = Number(args.repeat);
const PROBE_INTERVAL_MS = 20;
const BASELINE_MS = 3_000;
const WORKFLOW = "bulk-delete-lag";
const REPO_ROOT = fromFileUrl(new URL("..", import.meta.url));
const PRELOAD = fromFileUrl(
  new URL("./bench_v3_bulk_delete_lag_preload.ts", import.meta.url),
);

const workDir = await Deno.makeTempDir({
  prefix: "swamp-bulk-delete-lag-",
  ...(args["work-dir"] ? { dir: args["work-dir"] } : {}),
});
const repoDir = join(workDir, "repo");

interface Output {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function swamp(
  argv: readonly string[],
  options: { readonly cwd?: string; readonly check?: boolean } = {},
): Promise<Output> {
  const output = await new Deno.Command(args.swamp, {
    args: [...argv],
    cwd: options.cwd ?? workDir,
    env: { NO_COLOR: "1" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const result = {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
  if (options.check !== false && result.code !== 0) {
    throw new Error(
      `swamp ${argv.join(" ")} exited ${result.code}: ${
        result.stderr || result.stdout
      }`,
    );
  }
  return result;
}

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  return port;
}

interface Serve {
  readonly url: string;
  readonly process: Deno.ChildProcess;
  readonly log: string;
  readonly syncOut?: string;
  readonly done: Promise<Deno.CommandStatus>;
}

async function startServe(countSync: boolean): Promise<Serve> {
  const port = freePort();
  const serveArgs = [
    "serve",
    "--port",
    String(port),
    "--host",
    "127.0.0.1",
    "--auth-mode",
    "none",
    "--repo-dir",
    repoDir,
  ];
  const syncOut = countSync ? join(workDir, "sync.json") : undefined;
  // the preload only reaches a serve run from source, never the compiled binary
  const command = countSync
    ? new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--unstable-bundle",
        "--unstable-net",
        "--allow-all",
        "--preload",
        PRELOAD,
        join(REPO_ROOT, "main.ts"),
        ...serveArgs,
      ],
      cwd: REPO_ROOT,
      env: { NO_COLOR: "1", SWAMP_BENCH_SYNC_OUT: syncOut! },
      stdout: "piped",
      stderr: "piped",
    })
    : new Deno.Command(args.swamp, {
      args: serveArgs,
      cwd: workDir,
      env: { NO_COLOR: "1" },
      stdout: "piped",
      stderr: "piped",
    });
  const process = command.spawn();
  const log = join(workDir, `serve-${port}.log`);
  const logFile = await Deno.open(log, { create: true, write: true });
  const logged = (async () => {
    try {
      const writer = logFile.writable.getWriter();
      const copy = async (stream: ReadableStream<Uint8Array>) => {
        for await (const chunk of stream) await writer.write(chunk);
      };
      await Promise.all([copy(process.stdout), copy(process.stderr)]);
      await writer.close();
    } catch {
      // a log that cannot be written only loses the diagnostics
    }
  })();
  let exited = false;
  const serve: Serve = {
    url: `http://127.0.0.1:${port}`,
    process,
    log,
    done: process.status.then(async (status) => {
      exited = true;
      await logged;
      return status;
    }),
    ...(syncOut === undefined ? {} : { syncOut }),
  };
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !exited) {
    try {
      const response = await fetch(`${serve.url}/ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
      if (response.status === 200) return serve;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stopServe(serve);
  const tail = (await Deno.readTextFile(log)).split("\n").slice(-20).join("\n");
  throw new Error(
    `swamp serve ${exited ? "exited" : "was not ready within 120s"}:\n${tail}`,
  );
}

async function stopServe(serve: Serve): Promise<void> {
  try {
    serve.process.kill("SIGTERM");
  } catch {
    // already exited
  }
  await serve.done;
}

async function countRunRecords(): Promise<number> {
  let count = 0;
  const root = join(repoDir, ".swamp", "workflow-runs");
  try {
    for await (const dir of Deno.readDir(root)) {
      if (!dir.isDirectory) continue;
      for await (const entry of Deno.readDir(join(root, dir.name))) {
        if (/^workflow-run-.*\.yaml$/.test(entry.name)) count++;
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return count;
}

async function seed(): Promise<void> {
  await Deno.mkdir(repoDir);
  await swamp(["repo", "init", "--tool", "none", "--json"], { cwd: repoDir });
  await swamp(["model", "create", "command/shell", "echoer", "--json"], {
    cwd: repoDir,
  });
  const modelPath = join(repoDir, "models", "command", "shell", "echoer.yaml");
  const model = await Deno.readTextFile(modelPath);
  await Deno.writeTextFile(
    modelPath,
    model.replace(
      "methods: {}",
      'methods:\n  execute:\n    arguments:\n      run: "echo hi"',
    ),
  );
  await swamp(["workflow", "create", WORKFLOW, "--json"], { cwd: repoDir });
  const workflowPath = join(repoDir, "workflows", `workflow-${WORKFLOW}.yaml`);
  const workflow = await Deno.readTextFile(workflowPath);
  await Deno.writeTextFile(
    workflowPath,
    workflow.replace("example-behavior", "echoer").replace(
      "methodName: run",
      "methodName: execute",
    ),
  );
  const serve = await startServe(false);
  try {
    let next = 0;
    const worker = async () => {
      while (next < RUNS) {
        next++;
        await swamp([
          "workflow",
          "run",
          WORKFLOW,
          "--server",
          serve.url,
          "--json",
        ]);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, RUNS) }, worker),
    );
  } finally {
    await stopServe(serve);
  }
}

async function restore(snapshot: string): Promise<void> {
  const tar = await new Deno.Command("tar", {
    args: ["xzf", snapshot, "-C", workDir],
  }).output();
  if (tar.code !== 0) throw new Error(`tar xzf ${snapshot} failed`);
}

async function saveSnapshot(snapshot: string): Promise<void> {
  const tar = await new Deno.Command("tar", {
    args: ["czf", snapshot, "-C", workDir, "repo"],
  }).output();
  if (tar.code !== 0) throw new Error(`tar czf ${snapshot} failed`);
}

interface ProbeSummary {
  readonly samples: number;
  readonly failures: number;
  readonly maxMs: number;
  readonly p99Ms: number;
  readonly p50Ms: number;
  readonly over100Ms: number;
}

function summarize(latencies: number[], failures: number): ProbeSummary {
  const sorted = [...latencies].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted.length === 0
      ? 0
      : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    samples: sorted.length,
    failures,
    maxMs: round(sorted.at(-1) ?? 0),
    p99Ms: round(at(0.99)),
    p50Ms: round(at(0.5)),
    over100Ms: sorted.filter((ms) => ms > 100).length,
  };
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

async function probe(
  url: string,
  until: { stopped: boolean },
): Promise<ProbeSummary> {
  const latencies: number[] = [];
  let failures = 0;
  while (!until.stopped) {
    const start = performance.now();
    try {
      const response = await fetch(`${url}/ready`, {
        signal: AbortSignal.timeout(30_000),
      });
      await response.body?.cancel();
      latencies.push(performance.now() - start);
    } catch {
      failures++;
    }
    const wait = PROBE_INTERVAL_MS - (performance.now() - start);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return summarize(latencies, failures);
}

async function readSync(
  serve: Serve,
): Promise<Record<string, SyncWriteTally>> {
  const out = serve.syncOut!;
  await Deno.remove(out).catch(() => {});
  serve.process.kill("SIGUSR2");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await Deno.readTextFile(out));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error("serve wrote no sync-write snapshot");
}

function diffSync(
  before: Record<string, SyncWriteTally>,
  after: Record<string, SyncWriteTally>,
  runs: number,
): Record<string, SyncWriteTally & { readonly perRun: number }> {
  const diff: Record<string, SyncWriteTally & { readonly perRun: number }> = {};
  const entries = Object.entries(after)
    .map(([key, tally]) => {
      const prior = before[key] ?? { count: 0, totalMs: 0, maxMs: 0 };
      return [key, {
        count: tally.count - prior.count,
        totalMs: round(tally.totalMs - prior.totalMs),
        maxMs: round(tally.maxMs),
        perRun: round((tally.count - prior.count) / Math.max(runs, 1)),
      }] as const;
    })
    .filter(([, tally]) => tally.count > 0)
    .sort(([, a], [, b]) => b.totalMs - a.totalMs);
  for (const [key, tally] of entries) diff[key] = tally;
  return diff;
}

async function measure(): Promise<Record<string, unknown>> {
  const seeded = await countRunRecords();
  if (seeded === 0) throw new Error("the seeded repo holds no workflow runs");
  const serve = await startServe(args["count-sync"]);
  try {
    const baselineStop = { stopped: false };
    const baselinePromise = probe(serve.url, baselineStop);
    await new Promise((resolve) => setTimeout(resolve, BASELINE_MS));
    baselineStop.stopped = true;
    const baseline = await baselinePromise;

    const syncBefore = serve.syncOut ? await readSync(serve) : undefined;
    const duringStop = { stopped: false };
    const duringPromise = probe(serve.url, duringStop);
    const started = performance.now();
    const batches: { deleted: number; total: number; ms: number }[] = [];
    let last = started;
    const child = new Deno.Command(args.swamp, {
      args: ["workflow", "delete", WORKFLOW, "--force", "--server", serve.url],
      cwd: workDir,
      env: { NO_COLOR: "1" },
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const scan = async (stream: ReadableStream<Uint8Array>) => {
      let buffered = "";
      for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
        buffered += chunk;
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          const match = /Deleted (\d+) of (\d+) runs/.exec(line);
          if (match === null) continue;
          const now = performance.now();
          batches.push({
            deleted: Number(match[1]),
            total: Number(match[2]),
            ms: round(now - last),
          });
          last = now;
        }
      }
    };
    const [status] = await Promise.all([
      child.status,
      scan(child.stdout),
      scan(child.stderr),
    ]);
    const deleteMs = performance.now() - started;
    duringStop.stopped = true;
    const during = await duringPromise;
    const syncAfter = serve.syncOut ? await readSync(serve) : undefined;
    if (!status.success) {
      throw new Error(`workflow delete exited ${status.code}`);
    }
    const batchMs = batches.map((batch) => batch.ms).sort((a, b) => a - b);
    return {
      platform: `${Deno.build.os}-${Deno.build.arch}`,
      swamp: args["count-sync"]
        ? "source"
        : (await swamp(["--version"])).stdout.trim(),
      workDir,
      runs: seeded,
      deleteMs: round(deleteMs),
      batches: {
        count: batches.length,
        maxMs: batchMs.at(-1) ?? 0,
        p50Ms: batchMs[Math.floor(batchMs.length / 2)] ?? 0,
        each: batches,
      },
      probe: { intervalMs: PROBE_INTERVAL_MS, baseline, during },
      ...(syncBefore && syncAfter
        ? { syncWrites: diffSync(syncBefore, syncAfter, seeded) }
        : {}),
    };
  } finally {
    await stopServe(serve);
  }
}

try {
  if (args["from-snapshot"]) await restore(args["from-snapshot"]);
  else await seed();
  // fsync times swing with other disk load, so each repeat deletes the same
  // seeded runs again
  const snapshot = args["save-snapshot"] ??
    (REPEAT > 1 ? join(workDir, "seed.tgz") : undefined);
  if (snapshot !== undefined) await saveSnapshot(snapshot);
  const reports: Record<string, unknown>[] = [];
  for (let attempt = 0; attempt < REPEAT; attempt++) {
    if (attempt > 0) {
      await Deno.remove(repoDir, { recursive: true });
      await restore(snapshot!);
    }
    reports.push(await measure());
  }
  console.log(
    JSON.stringify(REPEAT === 1 ? reports[0] : reports, null, 2),
  );
} finally {
  if (!args.keep) await Deno.remove(workDir, { recursive: true });
}
