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
import {
  classifyShellPositions,
  type ShellContext,
} from "./shell_context_scanner.ts";

function contexts(command: string): ShellContext[] {
  const positions: number[] = [];
  for (
    let i = command.indexOf("X");
    i !== -1;
    i = command.indexOf("X", i + 1)
  ) {
    positions.push(i);
  }
  return classifyShellPositions(command, positions);
}

const cases: [string, string, ShellContext[]][] = [
  ["unquoted word", "echo X", ["unquoted"]],
  ["double quotes", 'echo "a X b"', ["double"]],
  ["single quotes", "echo 'a X b'", ["single"]],
  ["ANSI-C quotes", "echo $'a\\'X'", ["ansi-c"]],
  ["escaped quote outside quotes", "echo \\'X", ["unquoted"]],
  ["comment with an apostrophe", "echo X # don't\necho X", [
    "unquoted",
    "unquoted",
  ]],
  ["command substitution restarts quoting", `echo "$(echo 'X') X"`, [
    "single",
    "double",
  ]],
  ["backticks restart quoting", "echo \"`echo 'X'` X\"", ["single", "double"]],
  ["arithmetic shift is not a heredoc", "echo $((1<<2)) X", ["unquoted"]],
  ["here-string", "cat <<< X", ["unquoted"]],
  ["unquoted heredoc body", "cat <<EOF\nX\nEOF\necho X", [
    "heredoc",
    "unquoted",
  ]],
  ["quoted heredoc body", "cat <<'EOF'\nX\nEOF", ["heredoc-literal"]],
  ["partly quoted delimiter", 'cat <<E"O"F\nX\nEOF', ["heredoc-literal"]],
  ["backslash delimiter", "cat <<\\EOF\nX\nEOF", ["heredoc-literal"]],
  ["dash heredoc strips tabs", "cat <<-EOF\n\tX\n\tEOF\necho 'X'", [
    "heredoc",
    "single",
  ]],
  ["two heredocs on one line", "cat <<A <<'B'\nX\nA\nX\nB", [
    "heredoc",
    "heredoc-literal",
  ]],
  ["missing terminator runs to the end", "cat <<EOF\nX", ["heredoc"]],
  ["heredoc operator inside quotes", "echo '<<EOF'\nX", ["unquoted"]],
  ["shift inside an arithmetic command", "(( n <<= 1 ))\necho 'X' X", [
    "single",
    "unquoted",
  ]],
  [
    "quotes after a case pattern in a substitution",
    `echo "$(case a in a) echo "X" 'X' X;; esac) X" X`,
    ["double", "single", "unquoted", "double", "unquoted"],
  ],
  [
    "each case clause has its own pattern",
    `echo "$(case b in a|c) echo 'X';; (d) :;& b) echo 'X';; esac; echo 'X')"`,
    ["single", "single", "single"],
  ],
  [
    "a quoted here-document after a case pattern",
    "echo \"$(case a in a) cat <<'E'\nX\nE\ncase b in b) echo 'X';; esac;; esac)\"",
    ["heredoc-literal", "single"],
  ],
  [
    "a case in a subshell, a function and a loop",
    `echo "$( (case a in a) echo 'X';; esac); f(){ case a in a) echo 'X';; esac; }; for i in 1; do case a in a) echo 'X';; esac; done)"`,
    ["single", "single", "single"],
  ],
  [
    "a comment and a continued line around a case pattern",
    `echo "$(true && \\\ncase a in # b)\na) echo 'X';; esac)"`,
    ["single"],
  ],
  [
    "a continued line right after in",
    `echo "$(case a in\\\n a) echo 'X';; esac)"`,
    ["single"],
  ],
  [
    "an array whose first element is the word case",
    `echo "$(v=(case a b c); echo 'X') X"`,
    ["single", "double"],
  ],
  [
    "a case subject that is an arithmetic expansion",
    `echo "$(case $((1))0 in 10) echo 'X';; esac)"`,
    ["single"],
  ],
  [
    "a case clause with no patterns",
    `echo "$(case a in esac) X"`,
    ["double"],
  ],
  [
    "case that is not a reserved word",
    `echo "$(echo case a in) X" "$("case" a in) X" "$(case) X"`,
    ["double", "double", "double"],
  ],
  [
    "an array holding the words of a case clause",
    `echo "$(v=(case a in b); echo 'X') X"`,
    ["single", "double"],
  ],
  [
    "a shift in an array subscript in a substitution",
    'echo "$(echo ${a[i<<1]}) X"',
    ["double"],
  ],
  [
    "a parenthesis and a hash in a parameter expansion in a substitution",
    'echo "$(echo ${v#(*)#}) X"',
    ["double"],
  ],
  [
    "a hash in a parameter expansion in a substitution",
    'echo "$(echo ${v:- #}\n) X"',
    ["double"],
  ],
];

for (const [name, command, expected] of cases) {
  Deno.test(`classifyShellPositions: ${name}`, () => {
    assertEquals(contexts(command), expected);
  });
}
