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

import { assert, assertEquals } from "@std/assert";
import { dirname, fromFileUrl, join } from "@std/path";
import { parse } from "@std/yaml";
import { z } from "zod";
import { extension } from "./issue_factory_methods.ts";
import { extension as process, steps } from "./issue_factory_process.ts";
import { model } from "./issue_lifecycle.ts";

const ROOT = dirname(dirname(dirname(fromFileUrl(import.meta.url))));
const SKILL = join(ROOT, ".claude", "skills", "issue-lifecycle");
const OLDER = /\n## An Issue on the Older Lifecycle\n[\s\S]*?(?=\n## )/;

const read = (from: string, ...path: string[]) =>
  Deno.readTextFileSync(join(from, ...path)).replaceAll("\r\n", "\n");
const main = read(SKILL, "SKILL.md");
const older = OLDER.exec(main)?.[0] ?? "";
const pages: Record<string, string> = {
  "SKILL.md": main.replace(OLDER, ""),
  "verification-conventions.md": read(
    ROOT,
    "agent-constraints",
    "verification-conventions.md",
  ),
};
for (const { name } of Deno.readDirSync(join(SKILL, "references"))) {
  if (name.endsWith(".md")) pages[name] = read(SKILL, "references", name);
}
const everything = Object.values(pages).join("\n");

const methods: Record<string, { arguments: z.ZodType }> = extension.methods[0];
const inputsOf = (method: string) => {
  const { properties = {}, required = [] } = z.toJSONSchema(
    methods[method].arguments,
    { io: "input" },
  );
  return { all: Object.keys(properties), required };
};

/** The example files the pages show, by the path in their first line. */
const files = new Map(
  [...everything.matchAll(/^ *# (\/tmp\/\S+\.yaml)\n([\s\S]*?)^ *```$/gm)]
    .map(([, path, body]) => [path, parse(body) as Record<string, unknown>]),
);

interface Command {
  page: string;
  line: string;
}
/** Every swamp command in a code block, on one line. */
const commands: Command[] = Object.entries(pages).flatMap(([page, text]) =>
  [...text.matchAll(/^ *```\w*\n([\s\S]*?)^ *```$/gm)].flatMap(([, block]) =>
    [...block.replaceAll(/\\\n\s*/g, "").matchAll(/\bswamp (?!\()(.+)/g)]
      .map(([, line]) => ({ page, line }))
  )
);
const onIssues = commands.filter(({ line }) =>
  /^(behavior|model) (?!output )/.test(line)
);

Deno.test("issue lifecycle skill: every command is of a kind this test knows", () => {
  const known =
    /^(behavior|model|data (query|list)|workflow (run|history)|issue feature|<command>) |^extension install$/;
  assertEquals(commands.filter(({ line }) => !known.test(line)), []);
});

Deno.test("issue lifecycle skill: every command is a step, with the inputs it takes", () => {
  assert(onIssues.length >= 35, `only ${onIssues.length} steps found`);
  for (const { page, line } of onIssues) {
    const at = `${page}: ${line}`;
    const [, method, rest] =
      /^behavior run @swamp\/factory\/item (\w+) issue-(?:<[NM]>|\d+)( .*)?$/
        .exec(line) ?? [];
    assert(method, `${at} does not run a step on an issue`);
    assert(method in methods, `${at} is not a step`);
    const inputs = [
      ...[...(rest ?? "").matchAll(/--input (\w+)=/g)].map(([, name]) => name),
      ...[...(rest ?? "").matchAll(/--input-file (\S+)/g)].flatMap(([, path]) =>
        Object.keys(files.get(path.replace("-v2", "")) ?? {})
      ),
    ];
    const { all, required } = inputsOf(method);
    assertEquals(inputs.filter((name) => !all.includes(name)), [], at);
    assertEquals(required.filter((name) => !inputs.includes(name)), [], at);
  }
});

Deno.test("issue lifecycle skill: every example file is one its step accepts", () => {
  const taken: Record<string, string> = {
    findings: "swamp_adversarial_review",
    resolutions: "swamp_resolve_findings",
    conformance: "swamp_code_conformance_review",
    justifications: "swamp_justify_deviations",
    plan: "swamp_plan",
  };
  assertEquals(
    [...files.keys()].toSorted(),
    Object.keys(taken).map((name) => `/tmp/${name}-issue-<N>.yaml`).toSorted(),
  );
  for (const [name, method] of Object.entries(taken)) {
    const given = files.get(`/tmp/${name}-issue-<N>.yaml`)!;
    const rest = { summary: "s", dddAnalysis: "d", testingStrategy: "t" };
    const all = name === "plan" ? { ...rest, ...given } : given;
    const { error } = methods[method].arguments.safeParse(all);
    assertEquals(error?.issues, undefined, name);
  }
});

Deno.test("issue lifecycle skill: an input named in the text belongs to some step", () => {
  const known = new Set(
    Object.keys(methods).flatMap((method) => inputsOf(method).all),
  );
  const named = [
    pages["SKILL.md"],
    ...Object.entries(pages)
      .filter(([page]) => page !== "verification-conventions.md")
      .map(([, text]) => text),
  ].join("\n").matchAll(/--input (\w+)=/g);
  assertEquals(
    [...named].map(([, name]) => name).filter((name) => !known.has(name)),
    [],
  );
});

Deno.test("issue lifecycle skill: every record it looks up exists", () => {
  const records = new Set([
    "_lifecycle",
    "state-main",
    ...Object.keys(extension.resources),
  ]);
  const queried = [...everything.matchAll(
    /modelName == "issue-[^']*?name (?:==|in) ([^']+)'/g,
  )].flatMap(([, names]) => [...names.matchAll(/"([^"]+)"/g)]);
  const named = [...everything.matchAll(/`(swamp[A-Z]\w+)`/g)];
  assert(queried.length >= 11, `only ${queried.length} names found`);
  assertEquals(
    [...queried, ...named].map(([, name]) => name)
      .filter((name) => !records.has(name)),
    [],
  );
});

Deno.test("issue lifecycle skill: the table for resuming has every phase", () => {
  const rows = [...pages["SKILL.md"].matchAll(/^\| `(\w+)` +\|/gm)];
  assertEquals(
    rows.map(([, phase]) => phase).toSorted(),
    process.lifecycle.states.filter((state) => state !== "created")
      .toSorted(),
  );
});

Deno.test("issue lifecycle skill: an issue on the older lifecycle can be finished there", () => {
  assert(older.includes("@swamp/issue-lifecycle <step> issue-<N>"));
  assertEquals(
    Object.keys(steps).filter((name) => !(name in model.methods)),
    [],
  );
  const own = [...older.matchAll(/`(swamp[A-Z]\w+|_lifecycle)`/g)]
    .map(([, name]) => name);
  assertEquals(own, [
    "_lifecycle",
    "swampContext",
    "swampPlan",
    "swampVerificationResult",
    "swampPullRequest",
    "swampPrWatch",
  ]);
  const code = read(ROOT, "extensions", "models", "issue_lifecycle.ts") +
    read(ROOT, "extensions", "models", "_lib", "watch_pr.ts");
  for (const [, name] of older.matchAll(/`(\w+)-main`/g)) {
    assert(code.includes(`"${name}"`), `${name} is not a record of today's`);
  }
});
