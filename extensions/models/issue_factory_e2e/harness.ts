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

import { copy } from "@std/fs";
import { dirname, fromFileUrl, join } from "@std/path";
import { FakeSwampClub } from "../_lib/fake_swamp_club_test_helper.ts";
import { findingsSettings, planSettings } from "../issue_factory_methods.ts";

const MODELS = dirname(dirname(fromFileUrl(import.meta.url)));
const KIT = ["item", "plan", "findings"];
const SOURCES = [
  "issue_factory_process.ts",
  "issue_factory_methods.ts",
  "issue_lifecycle.ts",
  "_lib/schemas.ts",
];

export type Input = Record<string, unknown>;
export interface Answer {
  ok: boolean;
  phase: string;
  error?: string;
}

/** An open issue that nobody works on, to link to. */
export const OTHER = 9000;

/** Today's model talks to this instead of the Lab. */
function fakeLab() {
  const real = globalThis.fetch;
  const lab = new FakeSwampClub();
  lab.addIssue({ number: OTHER });
  lab.install();
  const answer = globalThis.fetch;
  globalThis.fetch = real;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      const body = request.method === "GET" ? undefined : await request.text();
      if (new URL(request.url).pathname.endsWith("/admin/attestations")) {
        return Response.json({ id: "a", postedBy: "p", postedAt: "t" });
      }
      return await answer(request.url, { method: request.method, body });
    },
  );
  return { url: `http://127.0.0.1:${server.addr.port}`, server, lab };
}

/** A scratch repo with the published kit, the factory and today's model. */
export class Repo implements AsyncDisposable {
  #serial = 0;
  private constructor(
    readonly dir: string,
    readonly lab: ReturnType<typeof fakeLab>,
  ) {}

  /** `change` edits the copied sources, to see what a missing rule lets through. */
  static async create(
    change: (path: string, source: string) => string = (_, source) => source,
  ): Promise<Repo> {
    const repo = new Repo(
      await Deno.makeTempDir({ prefix: "issue-factory-" }),
      fakeLab(),
    );
    try {
      await repo.#must("repo", "init", "--tool", "none");
      for (const name of KIT) {
        await repo.#must("extension", "pull", `@swamp/factory/${name}`);
      }
      const models = join(repo.dir, "extensions", "models");
      await copy(join(MODELS, "_lib"), join(models, "_lib"), {
        overwrite: true,
      });
      for (const file of SOURCES) {
        const source = await Deno.readTextFile(join(MODELS, file));
        await Deno.writeTextFile(join(models, file), change(file, source));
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
    await this.lab.server.shutdown();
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
  ) {
    return this.swamp([
      "behavior",
      "run",
      behavior,
      method,
      ...Object.entries(input).flatMap(([name, value]) => [
        "--input",
        typeof value === "string"
          ? `${name}=${value}`
          : `${name}:json=${JSON.stringify(value)}`,
      ]),
    ], env);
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

  /** A number no other issue in this repo has. */
  next(): number {
    return ++this.#serial;
  }

  async factory(number = this.next()): Promise<Factory> {
    const name = `issue-${number}`;
    await this.#must("behavior", "create", "@swamp/factory/item", name);
    for (
      const [ledger, settings] of [
        ["plan", planSettings],
        ["findings", findingsSettings],
      ] as const
    ) {
      const behavior = `${name}-${ledger}`;
      await this.#must(
        "behavior",
        "create",
        `@swamp/factory/${ledger}`,
        behavior,
      );
      const opened = await this.run(behavior, "open", { settings });
      if (!opened.success) throw new Error(opened.text);
    }
    return new Factory(this, name);
  }

  async today(number = this.next()): Promise<Today> {
    const name = `today-${number}`;
    this.lab.lab.addIssue({ number });
    await this.#must(
      "behavior",
      "create",
      "@swamp/issue-lifecycle",
      name,
      "--global-arg",
      `issueNumber=${number}`,
      "--global-arg",
      `swampClubUrl=${this.lab.url}`,
      "--global-arg",
      "swampClubApiKey=fake",
    );
    return new Today(this, name);
  }
}

const errorIn = (text: string) =>
  text.split("\n").filter((line) => /error|refused|\bnot\b/i.test(line))
    .slice(0, 4).join("\n") || text.slice(-500);

/** An issue on the kit. */
export class Factory {
  constructor(readonly repo: Repo, readonly name: string) {}

  async step(
    method: string,
    input: Input = {},
    env?: Record<string, string>,
  ): Promise<Answer> {
    const begins = method === "start" && await this.phase() === "created";
    const { success, text } = begins
      ? await this.repo.run(this.name, "open", { title: "Issue" }, env)
      : await this.repo.run(this.name, `swamp_${method}`, input, env);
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

  data(name: string) {
    return this.repo.data(this.name, name);
  }

  async subject(kind: "plan" | "conformance"): Promise<string> {
    return String((await this.data(`subject-${kind}`))?.subject);
  }

  /** Writes to a ledger without the process, as anybody with the repo can. */
  async direct(ledger: "plan" | "findings" | "", method: string, input: Input) {
    const behavior = ledger ? `${this.name}-${ledger}` : this.name;
    const { success, text } = await this.repo.run(behavior, method, input);
    if (!success) throw new Error(text);
  }
}

/** The same issue on today's model. */
export class Today {
  constructor(readonly repo: Repo, readonly name: string) {}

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

/** Runs all of them, a few at a time, each on issues of its own. */
export async function several<T, R>(
  all: readonly T[],
  work: (one: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < all.length) {
      const i = next++;
      results[i] = await work(all[i]);
    }
  }));
  return results;
}
