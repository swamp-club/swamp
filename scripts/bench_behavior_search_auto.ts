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

/**
 * times whole `behavior search` commands over 5,000 auto-definitions, against a
 * swamp built before the change (swamp-club#6152):
 *
 *   deno run -A scripts/bench_behavior_search_auto.ts <base swamp> <new swamp> [runs] [auto-definitions]
 *
 * with SWAMP_BENCH_SERVE set to a serve's URL (and SWAMP_SERVER_TOKEN), it times
 * the new swamp through that serve instead, on whatever repo it serves. it exits
 * 1 when a limit is missed; the limits hold for 5,000
 */
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { writeLifecycleRecord } from "../src/domain/models/lifecycle_store.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { withGateCredentialEnv } from "../integration/auth_gate_fixture.ts";
import { initializeTestRepo } from "../integration/test_helpers.ts";
import "../src/domain/models/models.ts";

const ITEM = ModelType.create("@bench/item");
const PART = ModelType.create("command/shell");
const PER_ITEM = 14;

const EXTENSION = `import { z } from "npm:zod@4";
export const model = {
  type: "${ITEM.normalized}",
  version: "2026.12.29.1",
  methods: {
    submit: {
      description: "Submit",
      arguments: z.object({}),
      execute: async () => ({ dataHandles: [] }),
    },
  },
  lifecycle: {
    states: ["draft", "review"],
    initial: "draft",
    final: ["review"],
    transitions: { submit: { from: ["draft"], to: "review" } },
  },
};
`;

async function repoOf(count: number, perItem: number): Promise<string> {
  const repoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-auto-search-bench-" }),
  );
  await initializeTestRepo(repoDir);
  await ensureDir(join(repoDir, "extensions", "models"));
  await Deno.writeTextFile(
    join(repoDir, "extensions", "models", "item.ts"),
    EXTENSION,
  );
  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  for (let i = 0; i < count; i++) {
    const isItem = i % perItem === 0;
    const type = isItem ? ITEM : PART;
    const definition = Definition.create({ name: `auto-${i}` });
    const dir = join(
      repoDir,
      ".swamp",
      "auto-definitions",
      type.toDirectoryPath(),
    );
    await ensureDir(dir);
    await Deno.writeTextFile(
      join(dir, `${definition.name}.yaml`),
      stringifyYaml({ ...definition.toData(), type: type.normalized }, { skipInvalid: true }),
    );
    if (!isItem) continue;
    await writeLifecycleRecord({
      repo: repoContext.unifiedDataRepo,
      type: ITEM,
      modelId: definition.id,
      behaviorName: definition.name,
    }, {
      state: "review",
      previousState: "draft",
      method: "submit",
      lifecycleOwner: ITEM.normalized,
      transitionedAt: "2026-12-29T00:00:00.000Z",
    });
  }
  repoContext.catalogStore.close();
  return repoDir;
}

interface Timed {
  seconds: number;
  results: number;
}

async function search(
  swamp: string,
  cwd: string,
  env: Record<string, string>,
  args: string[],
): Promise<Timed> {
  const started = performance.now();
  const { code, stdout, stderr } = await new Deno.Command(swamp, {
    args: ["behavior", "search", ...args, "--json"],
    cwd,
    env: { ...env, SWAMP_NO_TELEMETRY: "1" },
    clearEnv: true,
  }).output();
  const seconds = (performance.now() - started) / 1000;
  if (code !== 0) throw new Error(new TextDecoder().decode(stderr));
  const { results } = JSON.parse(new TextDecoder().decode(stdout));
  return { seconds, results: results.length };
}

async function median(runs: number, fn: () => Promise<Timed>): Promise<Timed> {
  const timed: Timed[] = [];
  for (let i = 0; i < runs; i++) timed.push(await fn());
  timed.sort((a, b) => a.seconds - b.seconds);
  return timed[Math.floor(timed.length / 2)];
}

function report(label: string, timed: Timed): void {
  console.log(
    `${label.padEnd(42)} ${timed.seconds.toFixed(3)} s  ${timed.results} rows`,
  );
}

async function dropExtensionCatalog(repoDir: string): Promise<void> {
  for await (const entry of Deno.readDir(join(repoDir, ".swamp"))) {
    if (entry.name.startsWith("_extension_catalog.db")) {
      await Deno.remove(join(repoDir, ".swamp", entry.name));
    }
  }
}

const SEARCHES = [
  { name: "plain", args: [], newOnly: false },
  { name: "--state review", args: ["--state", "review"], newOnly: false },
  { name: "--auto", args: ["--auto"], newOnly: true },
];

async function throughServe(
  swamp: string,
  env: Record<string, string>,
  runs: number,
): Promise<void> {
  for (const { name, args } of SEARCHES) {
    report(
      `serve ${name}`,
      await median(runs, () => search(swamp, Deno.cwd(), env, args)),
    );
  }
}

async function shape(
  name: string,
  perItem: number,
  count: number,
  swamps: { base: string; changed: string },
  env: Record<string, string>,
  runs: number,
): Promise<Map<string, number>> {
  const warm = new Map<string, number>();
  const repoDir = await repoOf(count, perItem);
  try {
    for (const [which, swamp] of Object.entries(swamps)) {
      for (const { name: searched, args, newOnly } of SEARCHES) {
        if (newOnly && which === "base") continue;
        const run = () => search(swamp, repoDir, env, args);
        const label = `${name} ${which} ${searched}`;
        report(
          `${label} cold`,
          await median(runs, async () => {
            await dropExtensionCatalog(repoDir);
            return await run();
          }),
        );
        const timed = await median(runs, run);
        report(`${label} warm`, timed);
        warm.set(`${which} ${searched}`, timed.seconds);
      }
    }
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
  return warm;
}

if (import.meta.main) {
  const [base, changed, runs = "5", count = "5000"] = Deno.args;
  if (changed === undefined) {
    console.error("usage: <base swamp> <new swamp> [runs] [auto-definitions]");
    Deno.exit(2);
  }
  const serveUrl = Deno.env.get("SWAMP_BENCH_SERVE");
  const missed = await withGateCredentialEnv(async (gateEnv) => {
    if (serveUrl !== undefined) {
      const token = Deno.env.get("SWAMP_SERVER_TOKEN");
      await throughServe(changed, {
        ...gateEnv,
        SWAMP_SERVE_URL: serveUrl,
        ...(token === undefined ? {} : { SWAMP_SERVER_TOKEN: token }),
      }, Number(runs));
      return [];
    }
    const timesOf = (name: string, perItem: number) =>
      shape(
        name,
        perItem,
        Number(count),
        { base, changed },
        gateEnv,
        Number(runs),
      );
    const factory = await timesOf("factory", PER_ITEM);
    const worst = await timesOf("worst", 1);
    const over = (a: string, b: string) => factory.get(a)! - factory.get(b)!;
    const limits = [
      // repeated runs of one binary differ by about this much
      ["plain, more than base", over("changed plain", "base plain"), 0.1],
      [
        "--state, more than base",
        over("changed --state review", "base --state review"),
        0.3,
      ],
      ["--auto, more than plain", over("changed --auto", "changed plain"), 1.5],
      ["--state, worst case", worst.get("changed --state review")!, 3],
    ] as const;
    return limits.filter(([name, seconds, limit]) => {
      const ok = seconds <= limit;
      console.log(
        `${ok ? "ok    " : "MISSED"} ${name}: ${
          seconds.toFixed(3)
        } s, limit ${limit} s`,
      );
      return !ok;
    });
  });
  if (missed.length > 0) Deno.exit(1);
}
