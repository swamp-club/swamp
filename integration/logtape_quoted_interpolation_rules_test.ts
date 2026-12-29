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
import { relative } from "@std/path";
import {
  productionSourceFiles,
  ROOT,
  SRC_DIR,
  toPosixPath,
} from "./arch_fitness_helpers.ts";

const LOG_TEMPLATE =
  /\.(?:trace|debug|info|warn|warning|error|fatal)`((?:[^`\\]|\\.)*)`/gs;
const QUOTED_INTERPOLATION = /(['"])\$\{[^}]*\}\1/;

Deno.test("logtape templates: no interpolation is wrapped in literal quotes", async () => {
  const offenders: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    for (const match of source.matchAll(LOG_TEMPLATE)) {
      if (QUOTED_INTERPOLATION.test(match[1])) {
        const line = source.slice(0, match.index).split("\n").length;
        offenders.push(`${toPosixPath(relative(ROOT, path))}:${line}`);
      }
    }
  }

  assertEquals(
    offenders,
    [],
    "a LogTape template wraps an interpolated value in literal quotes. The " +
      "formatter already quotes strings, so the value prints doubled; " +
      "interpolate it bare.",
  );
});

const LOG_TEMPLATE_START = /\.(?:trace|debug|info|warn|warning|error|fatal)`/g;

/** index just past the quote that closes the string opened at start */
function skipString(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length && source[i] !== quote) {
    i += source[i] === "\\" ? 2 : 1;
  }
  return i + 1;
}

/**
 * the interpolated expressions of the template whose text starts at start,
 * and the index of its closing backtick
 */
function templateInterpolations(
  source: string,
  start: number,
): { expressions: string[]; end: number } {
  const expressions: string[] = [];
  let i = start;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") {
      i += 2;
    } else if (c === "`") {
      return { expressions, end: i };
    } else if (source.startsWith("${", i)) {
      const exprStart = i + 2;
      let depth = 1;
      i = exprStart;
      while (i < source.length && depth > 0) {
        const ch = source[i];
        if (ch === '"' || ch === "'") {
          i = skipString(source, i);
          continue;
        }
        if (ch === "`") {
          i = templateInterpolations(source, i + 1).end + 1;
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
        i++;
      }
      expressions.push(source.slice(exprStart, i - 1));
    } else {
      i++;
    }
  }
  return { expressions, end: i };
}

/**
 * a top-level ternary with a branch that starts with a string or template
 * literal; ?? and || fallbacks and ?. chains are not ternaries
 */
function hasLiteralTernaryBranch(expression: string): boolean {
  let depth = 0;
  let openTernaries = 0;
  let i = 0;
  const literalFollows = (from: number) =>
    /^\s*["'`]/.test(expression.slice(from));
  while (i < expression.length) {
    const c = expression[i];
    if (c === '"' || c === "'") {
      i = skipString(expression, i);
      continue;
    }
    if (c === "`") {
      i = templateInterpolations(expression, i + 1).end + 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === "?") {
      const next = expression[i + 1];
      if (next === "?" || next === ".") {
        i += 2;
        continue;
      }
      openTernaries++;
      if (literalFollows(i + 1)) return true;
    } else if (depth === 0 && c === ":" && openTernaries > 0) {
      openTernaries--;
      if (literalFollows(i + 1)) return true;
    }
    i++;
  }
  return false;
}

function literalTernaryOffenders(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(LOG_TEMPLATE_START)) {
    const start = match.index + match[0].length;
    const { expressions } = templateInterpolations(source, start);
    if (expressions.some(hasLiteralTernaryBranch)) {
      lines.push(source.slice(0, match.index).split("\n").length);
    }
  }
  return lines;
}

Deno.test("logtape templates: no interpolation picks between literal strings", async () => {
  const offenders: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = await Deno.readTextFile(path);
    for (const line of literalTernaryOffenders(source)) {
      offenders.push(`${toPosixPath(relative(ROOT, path))}:${line}`);
    }
  }

  assertEquals(
    offenders,
    [],
    "a LogTape template interpolates a ternary with a literal string branch. " +
      "The formatter quotes whatever is interpolated, so an empty branch " +
      'prints as "" and a prose branch prints in quotes. Choose between two ' +
      "log calls instead; for a placeholder value, use ?? or ||.",
  );
});

Deno.test("hasLiteralTernaryBranch: catches prose and empty branches, not values or fallbacks", () => {
  const offending = (template: string) =>
    literalTernaryOffenders(`logger.warn\`${template}\`;`).length > 0;

  assertEquals(
    offending(
      'because ${why.reason}${why.detail === undefined ? "" : `: ${why.detail}`}; done',
    ),
    true,
  );
  assertEquals(offending('${n} ${n === 1 ? "entry" : "entries"}'), true);
  assertEquals(offending("${a ? 'x' : b}"), true);
  assertEquals(offending("${a ? b : `${c} more`}"), true);
  assertEquals(
    offending(`Reading \${dir}\${
      same
        ? ""
        : \` and \${join(other, "_control")}\`
    }`),
    true,
  );

  assertEquals(offending("${value}"), false);
  assertEquals(offending("${a ? b : c}"), false);
  assertEquals(offending('${query ?? "(none)"}'), false);
  assertEquals(offending('${methods || "none"}'), false);
  assertEquals(offending('${record?.chunk ?? "(unknown)"}'), false);
  assertEquals(offending('${list.map((x) => `seq ${x}`).join(", ")}'), false);
  assertEquals(offending('${f({ a: "b" })}'), false);
});
