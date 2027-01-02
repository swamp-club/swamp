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
import fc from "fast-check";
import {
  classifyShellPositions,
  type ShellContext,
} from "./shell_context_scanner.ts";

const MARKED: Record<string, ShellContext> = {
  "@d": "double",
  "@s": "single",
  "@u": "unquoted",
  "@h": "heredoc",
  "@l": "heredoc-literal",
};

const joined = (...parts: (string | fc.Arbitrary<string>)[]) =>
  fc.tuple(...parts.map((p) => typeof p === "string" ? fc.constant(p) : p))
    .map((texts) => texts.join(""));

const expansion = fc.letrec<{ word: string }>((tie) => ({
  word: fc.oneof(
    { maxDepth: 3 },
    fc.constantFrom(
      "${v%)*}",
      "${v#(}",
      "${v:- # ( }",
      "${v:- <<E}",
      "${a[i<<1]}",
      "${v:-;case a in b)}",
      "${v:-;function f}",
      "${v%'})'}",
      '${v%"})"}',
      "${v%\\})}",
      "${v:-a\n)}",
    ),
    joined("${v:-", tie("word"), ")}"),
    joined('${v:-$( echo "@d" ', tie("word"), " '@s' ))}"),
  ),
})).word;

const { script } = fc.letrec<Record<"script" | "command" | "clause", string>>(
  (tie) => ({
    command: fc.oneof(
      { maxDepth: 4, depthSize: "small" },
      fc.constantFrom(
        `echo "@d" '@s' @u`,
        "echo case a in @u",
        "echo in esac @u",
        `echo 'a)' "b)" c\\) @u`,
        'cat <<E\n@h ) "\nE\n:',
        "cat <<'E'\n@l ) '\nE\n:",
      ),
      joined(
        "case ",
        fc.constantFrom("a", "in", "case", '"$(echo a)"'),
        fc.constantFrom(" in ", " in\n", " in # b ) '\n"),
        fc.array(tie("clause"), { maxLength: 3 }).map((c) => c.join("")),
        "esac",
      ),
      joined("( ", tie("script"), " )"),
      joined("f() { ", tie("script"), "; }"),
      joined("function f { ", tie("script"), "; }"),
      joined("echo ", expansion, ` "@d" '@s' @u`),
      joined("if true; then ", tie("script"), "; fi"),
      joined("true && \\\n", tie("command")),
      joined('echo "$( ', tie("script"), ') @d"'),
      joined("echo $( ", tie("script"), " ) @u"),
    ),
    clause: joined(
      fc.constantFrom("", "("),
      fc.constantFrom("a", "*", "b|case", "'a)'", '"b)"|*', "in"),
      fc.constantFrom(") ", ")\n", ")# c ) '\n"),
      tie("script"),
      fc.constantFrom(";; ", "\n;;\n"),
    ),
    script: fc.array(tie("command"), { minLength: 1, maxLength: 3 }).map((c) =>
      c.join("; ")
    ),
  }),
);

Deno.test("classifyShellPositions: every position in a nested script has the context it was written in", () => {
  fc.assert(
    fc.property(script, (body) => {
      const command = `echo "$( ${body} ) @d" '@s' @u`;
      const marks = [...command.matchAll(/@[dsuhl]/g)];
      assertEquals(
        classifyShellPositions(command, marks.map((m) => m.index)),
        marks.map((m) => MARKED[m[0]]),
        command,
      );
    }),
  );
});
