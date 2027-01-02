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

import { walk } from "@std/fs";
import { dirname, fromFileUrl, join, relative } from "@std/path";
import {
  type FakeCall,
  type FakeIssue,
  FakeSwampClub,
} from "../_lib/fake_swamp_club_test_helper.ts";

const MODELS = dirname(dirname(fromFileUrl(import.meta.url)));
const PINNED = "upstream_extensions.json";
const SOURCES = [
  "issue_factory_process.ts",
  "issue_factory_methods.ts",
  "issue_lifecycle.ts",
];

/** Where a file may find the Lab or a sign-in, and what the copy has instead. */
const WAYS_TO_THE_LAB: Record<string, [real: string, fake: string][]> = {
  "_lib/swamp_club.ts": [
    ['Deno.env.get("XDG_CONFIG_HOME")', 'fakeEnv("FAKE_CONFIG_HOME")'],
    ['Deno.env.get("HOME")', 'fakeEnv("FAKE_HOME")'],
    ['Deno.env.get("SWAMP_API_KEY")', 'fakeEnv("FAKE_API_KEY")'],
    ['Deno.env.get("SWAMP_CLUB_URL")', 'fakeEnv("FAKE_CLUB_URL")'],
    ['"https://swamp-club.com"', '"http://127.0.0.1:2"'],
    ['"https://swamp.club"', '"http://127.0.0.1:2"'],
    ['"auth.json"', '"auth" + ".json"'],
  ],
  "_lib/schemas.ts": [
    ["(defaults to https://swamp-club.com)", ""],
    ["(defaults to SWAMP_API_KEY env var)", ""],
  ],
};
const FAKES = `
const fakeEnv = (name: string) => Deno["env"].get(name);
/** Whatever address the code found, it gets no further than this machine. */
const fetch: typeof globalThis.fetch = (to, init) => {
  const { hostname } = new URL(to instanceof Request ? to.url : to);
  if (hostname !== "127.0.0.1") throw new Error("not the fake Lab: " + hostname);
  return globalThis["fetch"](to, init);
};
`;
const SUSPECT =
  /\benv\b|homedir|userInfo|auth\.json|swamp-club\.com|swamp\.club\b|globalThis|node:https?|\bDeno\.(connect|createHttpClient)/;

/**
 * `swamp` itself needs the sign-in of this machine, so only the lifecycle's own
 * code is held to the fake Lab: no file finds the real one in a way not listed
 * above, and no call leaves this machine.
 */
export function heldToTheFakeLab(file: string, source: string): string {
  for (const [real, fake] of WAYS_TO_THE_LAB[file] ?? []) {
    if (!source.includes(real)) {
      throw new Error(`${file} no longer has ${real}`);
    }
    source = source.replaceAll(real, fake);
  }
  const code = source.split("\n").filter((line) =>
    !/^\s*(\/\/|\/?\*)/.test(line)
  );
  const found = code.find((line) => SUSPECT.test(line));
  if (found) {
    throw new Error(`${file} may find the real Lab: ${found.trim()}`);
  }
  return /\bfetch\b|\bfakeEnv\b/.test(source) ? source + FAKES : source;
}

export type Input = Record<string, unknown>;
export interface Answer {
  ok: boolean;
  phase: string;
  error?: string;
}

/** Each issue has one of its own beside it, to link to. */
export const other = (number: number) => 9000 + number;

/** What goes wrong in the Lab: it refuses entries, or changes, or is down. */
export type Trouble = "entries" | "changes" | "down";

/** One side talks to this instead of the Lab. */
function fakeLab() {
  const real = globalThis.fetch;
  const lab = new FakeSwampClub();
  lab.roster = [
    { userId: "user-tester", username: "tester" },
    { userId: "user-team", username: "team" },
  ];
  const trouble = new Map<number, Trouble>();
  lab.failWhen = ({ method, path }) => {
    const no = () => Response.json({ error: "no" }, { status: 400 });
    if (path === "/healthz") {
      const down = [...trouble.values()].includes("down");
      return down ? new Response("down", { status: 503 }) : undefined;
    }
    const kind = trouble.get(issueIn(path) ?? 0);
    if (kind === "entries" && path.endsWith("/lifecycle")) return no();
    if (kind === "changes" && method === "PATCH") return no();
  };
  lab.install();
  const answer = globalThis.fetch;
  globalThis.fetch = real;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      const body = request.method === "GET" ? undefined : await request.text();
      const path = new URL(request.url).pathname;
      if (path.endsWith("/admin/attestations")) {
        lab.calls.push({
          method: request.method,
          path,
          body: JSON.parse(body!),
        });
        return Response.json({ id: "a", postedBy: "p", postedAt: "t" });
      }
      return await answer(request.url, { method: request.method, body });
    },
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  /** What was asked about an issue and the one beside it, in order. */
  const callsAbout = (number: number) =>
    lab.calls.filter(({ path, body }) => {
      const about = issueIn(path) ??
        Number((body?.subject as Input | undefined)?.branch);
      return about === number || about === other(number);
    });
  return { url, server, lab, trouble, callsAbout };
}
type Lab = ReturnType<typeof fakeLab>;

const issueIn = (path: string) => {
  const found = /\/issues\/(\d+)/.exec(path);
  return found ? Number(found[1]) : undefined;
};

/** Answers for a pull request by its number. */
const GH = `#!/bin/sh
case "$3" in
  */1) state=MERGED labels="" checks="[]";;
  */2) state=OPEN labels="" checks='[{"name":"test","bucket":"fail"}]';;
  */3) state=OPEN labels='{"name":"hold"}' checks="[]";;
  *) state=OPEN labels="" checks="[]";;
esac
if [ "$2" = checks ]; then echo "$checks"; else
  echo '{"state":"'$state'","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN",'
  echo '"reviewDecision":"","labels":['"$labels"'],"mergedAt":"2027-01-01T00:00:00Z"}'
fi
`;

/** A scratch repo with the published kit, the factory and today's model. */
export class Repo implements AsyncDisposable {
  #serial = 0;
  private constructor(
    readonly dir: string,
    readonly todayLab: Lab,
    readonly factoryLab: Lab,
  ) {}

  /** The sign-in and the gh that a step's own code sees. Neither is the real one. */
  #pretend() {
    return {
      FAKE_CONFIG_HOME: join(this.dir, "config"),
      PATH: `${join(this.dir, "bin")}:${Deno.env.get("PATH")}`,
    };
  }

  async #setUpPretence() {
    await Deno.mkdir(join(this.dir, "bin"));
    await Deno.writeTextFile(join(this.dir, "bin", "gh"), GH, { mode: 0o755 });
    await Deno.mkdir(join(this.dir, "config", "swamp"), { recursive: true });
    await Deno.writeTextFile(
      join(this.dir, "config", "swamp", "auth.json"),
      JSON.stringify({
        serverUrl: this.factoryLab.url,
        apiKey: "fake",
        username: "tester",
      }),
    );
  }

  /** `change` edits the copied sources, to see what a missing rule lets through. */
  static async create(
    change: (path: string, source: string) => string = (_, source) => source,
    { kit = true } = {},
  ): Promise<Repo> {
    const repo = new Repo(
      await Deno.makeTempDir({ prefix: "issue-factory-" }),
      fakeLab(),
      fakeLab(),
    );
    try {
      await repo.#setUpPretence();
      await repo.#must("repo", "init", "--tool", "none");
      const models = join(repo.dir, "extensions", "models");
      await Deno.mkdir(models, { recursive: true });
      await Deno.copyFile(join(MODELS, PINNED), join(models, PINNED));
      if (kit) await repo.#must("extension", "install");
      const shared = await Array.fromAsync(
        walk(join(MODELS, "_lib"), {
          exts: [".ts"],
          skip: [/_test(_helper)?\.ts$/],
        }),
        ({ path }) => relative(MODELS, path),
      );
      for (const file of [...shared, ...SOURCES]) {
        const source = await Deno.readTextFile(join(MODELS, file));
        const to = join(models, file);
        await Deno.mkdir(dirname(to), { recursive: true });
        await Deno.writeTextFile(
          to,
          change(file, heldToTheFakeLab(file, source)),
        );
      }
      await Deno.writeTextFile(
        join(repo.dir, "deno.json"),
        JSON.stringify({
          imports: {
            zod: "npm:zod@4.6.7",
            "@std/path": "jsr:@std/path@^1.1.4",
          },
        }),
      );
      return repo;
    } catch (error) {
      await repo[Symbol.asyncDispose]();
      throw error;
    }
  }

  async [Symbol.asyncDispose]() {
    await Promise.all([
      this.todayLab.server.shutdown(),
      this.factoryLab.server.shutdown(),
    ]);
    await Deno.remove(this.dir, { recursive: true });
  }

  async swamp(args: string[], env: Record<string, string> = {}) {
    const { success, stdout, stderr } = await new Deno.Command("swamp", {
      args,
      cwd: this.dir,
      env: {
        SWAMP_REPO_DIR: this.dir,
        SWAMP_NO_TELEMETRY: "1",
        NO_COLOR: "1",
        ...env,
      },
      stdin: "null",
    }).output();
    const text = new TextDecoder();
    return {
      success,
      stdout: text.decode(stdout),
      text: text.decode(stdout) + text.decode(stderr),
    };
  }

  async #must(...args: string[]) {
    const result = await this.swamp(args);
    if (!result.success) {
      throw new Error(`swamp ${args.join(" ")}:\n${result.text}`);
    }
    return result.stdout;
  }

  run(
    behavior: string,
    method: string,
    input: Input = {},
    env?: Record<string, string>,
    type?: string,
  ) {
    return this.swamp([
      "behavior",
      "run",
      ...(type ? [type, method, behavior] : [behavior, method]),
      ...Object.entries(input).flatMap(([name, value]) => [
        "--input",
        typeof value === "string"
          ? `${name}=${value}`
          : `${name}:json=${JSON.stringify(value)}`,
      ]),
    ], { ...this.#pretend(), ...env });
  }

  /** The newest data of a name, or null. */
  async data(behavior: string, name: string): Promise<Input | null> {
    const out = await this.#must(
      "data",
      "query",
      `modelName == "${behavior}" && name == "${name}"`,
      "--select",
      "attributes",
      "--json",
    );
    return JSON.parse(out).results[0] ?? null;
  }

  /** Every version of everything a behavior has stored. */
  async history(behavior: string): Promise<unknown[]> {
    const out = await this.#must(
      "data",
      "query",
      `modelName == "${behavior}" && version >= 0`,
      "--select",
      '{"name": name, "version": version, "attributes": attributes}',
      "--json",
    );
    return JSON.parse(out).results.map((row: unknown) => JSON.stringify(row))
      .toSorted();
  }

  /** A number no other issue in this repo has. */
  next(): number {
    return ++this.#serial;
  }

  /** An issue that does not exist yet: `start` creates all of it. */
  factory(number = this.next()): Promise<Factory> {
    addIssues(this.factoryLab, number);
    return Promise.resolve(new Factory(this, number));
  }

  async today(
    number = this.next(),
    name = `today-${number}`,
  ): Promise<Today> {
    addIssues(this.todayLab, number);
    await this.#must(
      "behavior",
      "create",
      "@swamp/issue-lifecycle",
      name,
      "--global-arg",
      `issueNumber=${number}`,
      "--global-arg",
      `swampClubUrl=${this.todayLab.url}`,
      "--global-arg",
      "swampClubApiKey=fake",
    );
    return new Today(this, number, name);
  }
}

const errorIn = (text: string) =>
  text.split("\n").filter((line) => /error|refused|\bnot\b/i.test(line))
    .slice(0, 4).join("\n") || text.slice(-500);

function addIssues({ lab }: Lab, number: number) {
  lab.addIssue({ number });
  lab.addIssue({ number: other(number) });
}

const TIME = /\d{4}-\d\d-\d\dT[\d:.]+Z/g;

/** What one side of an issue has in common with the other. */
abstract class Side {
  #seen = 0;
  constructor(
    readonly repo: Repo,
    readonly number: number,
    readonly name: string,
    readonly lab: Lab,
  ) {}

  /** What the Lab was asked since the last time, without times. */
  newCalls(): string[] {
    const calls = this.lab.callsAbout(this.number);
    const fresh = calls.slice(this.#seen);
    this.#seen = calls.length;
    return fresh.map((call: FakeCall) =>
      // The fake Lab counts relationships over all issues at once.
      JSON.stringify(call).replaceAll(TIME, "TIME").replaceAll(
        /"rel-\d+"/g,
        '"REL"',
      )
    );
  }

  /** Changes an issue in the Lab, as somebody else could. */
  inLab(number: number, change: Partial<FakeIssue>) {
    Object.assign(this.lab.lab.issues.get(number)!, change);
  }

  during<T>(trouble: Trouble, work: () => Promise<T>): Promise<T> {
    for (const n of [this.number, other(this.number)]) {
      this.lab.trouble.set(n, trouble);
    }
    return work().finally(() => {
      for (const n of [this.number, other(this.number)]) {
        this.lab.trouble.delete(n);
      }
    });
  }

  data(name: string) {
    return this.repo.data(this.name, name);
  }
}

/** An issue on the kit. */
export class Factory extends Side {
  constructor(repo: Repo, number: number) {
    super(repo, number, `issue-${number}`, repo.factoryLab);
  }

  async step(
    method: string,
    input: Input = {},
    env?: Record<string, string>,
  ): Promise<Answer> {
    const { success, text } = await this.repo.run(
      this.name,
      `swamp_${method}`,
      input,
      env,
      "@swamp/factory/item",
    );
    return {
      ok: success,
      phase: await this.phase(),
      ...(success ? {} : { error: errorIn(text) }),
    };
  }

  async phase(): Promise<string> {
    return String(
      (await this.repo.data(this.name, "_lifecycle"))?.state ?? "created",
    );
  }

  async subject(kind: "plan" | "conformance"): Promise<string> {
    return String((await this.data(`subject-${kind}`))?.subject);
  }

  ledger(ledger: "plan" | "findings") {
    return this.repo.history(`${this.name}-${ledger}`);
  }

  /** Writes to a ledger without the process, as anybody with the repo can. */
  async direct(ledger: "plan" | "findings" | "", method: string, input: Input) {
    const behavior = ledger ? `${this.name}-${ledger}` : this.name;
    const { success, text } = await this.repo.run(behavior, method, input);
    if (!success) throw new Error(text);
  }
}

/** The same issue on today's model. */
export class Today extends Side {
  constructor(repo: Repo, number: number, name: string) {
    super(repo, number, name, repo.todayLab);
  }

  async step(method: string, input: Input = {}): Promise<Answer> {
    const { success, text } = await this.repo.run(this.name, method, input);
    return {
      ok: success,
      phase: String(
        (await this.repo.data(this.name, "state-main"))?.phase ?? "created",
      ),
      ...(success ? {} : { error: errorIn(text) }),
    };
  }
}

/** At most four at a time. All of them end before a failure is thrown, since they share a repo. */
export async function several<T, R>(
  all: readonly T[],
  work: (one: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < all.length && errors.length === 0) {
      const i = next++;
      try {
        results[i] = await work(all[i]);
      } catch (error) {
        errors.push(error);
      }
    }
  }));
  if (errors.length > 0) throw errors[0];
  return results;
}
