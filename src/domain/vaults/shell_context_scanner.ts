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

export type ShellContext =
  | "unquoted"
  | "double"
  | "single"
  | "ansi-c"
  | "heredoc"
  | "heredoc-literal";

/** an open parenthesis, a name after `function`, or the part of a case clause */
type Open =
  | "paren"
  | "function-name"
  | "subject"
  | "in"
  | "pattern-start"
  | "pattern"
  | "body";

interface CommandSubstitution {
  kind: "cmdsub";
  open: Open[];
  /** a reserved word is one only where a command can start */
  commandStart: boolean;
}

type Frame =
  | { kind: "top" }
  | CommandSubstitution
  | { kind: "backtick" }
  | { kind: "parameter" }
  | { kind: "arith"; parens: number; inDouble: boolean };

interface PendingHeredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

export function classifyShellPositions(
  command: string,
  positions: readonly number[],
): ShellContext[] {
  return scanShellPositions(command, positions).map((p) => p.context);
}

export interface ShellPosition {
  readonly context: ShellContext;
  /**
   * inside (( )) bash evaluates an expanded value again as arithmetic (array
   * subscripts run command substitutions), so a reference there does not keep
   * the value literal
   */
  readonly arithmetic: boolean;
}

export function scanShellPositions(
  command: string,
  positions: readonly number[],
): ShellPosition[] {
  const wanted = new Map<number, number[]>();
  positions.forEach((position, index) => {
    const list = wanted.get(position) ?? [];
    list.push(index);
    wanted.set(position, list);
  });
  const sorted = [...wanted.keys()].sort((a, b) => a - b);
  const result: ShellContext[] = new Array(positions.length).fill("unquoted");
  const arithmetic: boolean[] = new Array(positions.length).fill(false);
  const record = (from: number, to: number, context: ShellContext) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (sorted[mid] < from) low = mid + 1;
      else high = mid;
    }
    for (let k = low; k < sorted.length && sorted[k] < to; k++) {
      for (const index of wanted.get(sorted[k])!) {
        result[index] = context;
        arithmetic[index] = frames.some((f) => f.kind === "arith");
      }
    }
  };

  const frames: Frame[] = [{ kind: "top" }];
  let quote: "none" | "double" | "single" | "ansi-c" = "none";
  const quoteStack: ("none" | "double")[] = [];
  const pending: PendingHeredoc[] = [];
  let i = 0;
  let wordStart = true;

  const frame = () => frames[frames.length - 1];

  while (i < command.length) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === "single") {
      record(i, i + 1, "single");
      if (ch === "'") quote = "none";
      i++;
      continue;
    }
    if (quote === "ansi-c") {
      record(i, i + 1, "ansi-c");
      if (ch === "\\") {
        record(i + 1, i + 2, "ansi-c");
        i += 2;
        continue;
      }
      if (ch === "'") quote = "none";
      i++;
      continue;
    }

    if (
      ch === "\n" && quote === "none" && pending.length > 0 &&
      frame().kind !== "parameter"
    ) {
      i++;
      while (pending.length > 0) {
        const doc = pending.shift()!;
        const bodyStart = i;
        let bodyEnd = command.length;
        let after = command.length;
        let lineStart = i;
        while (lineStart <= command.length) {
          const newline = command.indexOf("\n", lineStart);
          const lineEnd = newline === -1 ? command.length : newline;
          const line = command.slice(lineStart, lineEnd);
          const candidate = doc.stripTabs ? line.replace(/^\t+/, "") : line;
          if (candidate === doc.delimiter) {
            bodyEnd = lineStart;
            after = newline === -1 ? command.length : newline + 1;
            break;
          }
          if (newline === -1) break;
          lineStart = newline + 1;
        }
        record(bodyStart, bodyEnd, doc.quoted ? "heredoc-literal" : "heredoc");
        i = after;
      }
      wordStart = true;
      const outer = frame();
      if (outer.kind === "cmdsub") outer.commandStart = true;
      continue;
    }

    if (quote === "none" && wordStart && !/[\s;&|()#]/.test(ch)) {
      const outer = frame();
      const continued = ch === "\\" && next === "\n";
      if (outer.kind === "cmdsub" && !continued) {
        startWord(outer, bareWordAt(command, i));
      }
    }

    if (ch === "\\") {
      const outer = frame();
      const context =
        quote === "double" || (outer.kind === "arith" && outer.inDouble)
          ? "double"
          : "unquoted";
      record(i, i + 2, context);
      i += 2;
      if (next !== "\n") wordStart = false;
      continue;
    }

    if (quote === "double") {
      record(i, i + 1, "double");
      if (ch === '"') {
        quote = "none";
        i++;
        continue;
      }
      if (ch === "$" && next === "(" && command[i + 2] === "(") {
        record(i + 1, i + 3, "double");
        quote = "none";
        frames.push({ kind: "arith", parens: 0, inDouble: true });
        i += 3;
        continue;
      }
      if (ch === "$" && next === "(" && command[i + 2] !== "(") {
        quoteStack.push("double");
        quote = "none";
        frames.push(commandSubstitution());
        i += 2;
        wordStart = true;
        continue;
      }
      if (ch === "`") {
        quoteStack.push("double");
        quote = "none";
        frames.push({ kind: "backtick" });
        i++;
        wordStart = true;
        continue;
      }
      i++;
      continue;
    }

    const current = frame();
    if (current.kind === "arith") {
      record(i, i + 1, current.inDouble ? "double" : "unquoted");
      if (ch === "(") current.parens++;
      else if (ch === ")") {
        if (current.parens === 0 && next === ")") {
          record(i + 1, i + 2, current.inDouble ? "double" : "unquoted");
          frames.pop();
          if (current.inDouble) quote = "double";
          i += 2;
          continue;
        }
        current.parens--;
      }
      i++;
      continue;
    }

    // no comment, (( or command starts in a parameter expansion
    if (current.kind === "parameter") wordStart = false;

    if (ch === "#" && wordStart) {
      const newline = command.indexOf("\n", i);
      const end = newline === -1 ? command.length : newline;
      record(i, end, "unquoted");
      i = end;
      continue;
    }
    if (ch === "'") {
      record(i, i + 1, "single");
      quote = "single";
      i++;
      wordStart = false;
      continue;
    }
    if (ch === "$" && next === "'") {
      record(i, i + 2, "ansi-c");
      quote = "ansi-c";
      i += 2;
      wordStart = false;
      continue;
    }
    if (ch === '"') {
      record(i, i + 1, "double");
      quote = "double";
      i++;
      wordStart = false;
      continue;
    }
    // The arithmetic command `(( ... ))` at a command start, where `<<` is a
    // shift, not a here-document.
    if (ch === "(" && next === "(" && wordStart) {
      frames.push({ kind: "arith", parens: 0, inDouble: false });
      record(i, i + 2, "unquoted");
      i += 2;
      continue;
    }
    if (ch === "$" && next === "(" && command[i + 2] === "(") {
      frames.push({ kind: "arith", parens: 0, inDouble: false });
      record(i, i + 3, "unquoted");
      i += 3;
      wordStart = false;
      continue;
    }
    if (ch === "$" && next === "(") {
      quoteStack.push("none");
      frames.push(commandSubstitution());
      record(i, i + 2, "unquoted");
      i += 2;
      wordStart = true;
      continue;
    }
    if (ch === "`") {
      record(i, i + 1, "unquoted");
      if (current.kind === "backtick") {
        frames.pop();
        quote = quoteStack.pop() === "double" ? "double" : "none";
      } else {
        quoteStack.push("none");
        frames.push({ kind: "backtick" });
      }
      i++;
      continue;
    }
    // `${ cmd; }` and `${| cmd; }` hold commands, not text
    if (ch === "$" && next === "{" && !/[\s|]/.test(command[i + 2] ?? "")) {
      frames.push({ kind: "parameter" });
      record(i, i + 2, "unquoted");
      i += 2;
      wordStart = false;
      continue;
    }
    if (current.kind === "parameter") {
      record(i, i + 1, "unquoted");
      if (ch === "}") frames.pop();
      i++;
      continue;
    }
    if (current.kind === "cmdsub" && (ch === "(" || ch === ")")) {
      record(i, i + 1, "unquoted");
      wordStart = current.open.at(-1) === "pattern";
      if (ch === "(") {
        openParen(current, command[i - 1]);
        wordStart = current.commandStart;
      } else if (closeParen(current)) {
        frames.pop();
        quote = quoteStack.pop() === "double" ? "double" : "none";
      }
      i++;
      continue;
    }
    if (current.kind === "cmdsub" && /[\n;&|]/.test(ch)) {
      current.commandStart = true;
      const last = current.open.length - 1;
      if (/^;[;&]/.test(ch + next) && current.open[last] === "body") {
        current.open[last] = "pattern-start";
      }
    }
    if (ch === "<" && next === "<" && command[i + 2] !== "<") {
      const heredoc = parseHeredocOperator(command, i);
      if (heredoc) {
        pending.push(heredoc.doc);
        record(i, heredoc.end, "unquoted");
        i = heredoc.end;
        wordStart = false;
        continue;
      }
    }
    if (ch === "<" && next === "<" && command[i + 2] === "<") {
      record(i, i + 3, "unquoted");
      i += 3;
      wordStart = true;
      continue;
    }

    record(i, i + 1, "unquoted");
    wordStart = /[\s;&|()]/.test(ch);
    i++;
  }
  return result.map((context, index) => ({
    context,
    arithmetic: arithmetic[index],
  }));
}

function commandSubstitution(): CommandSubstitution {
  return { kind: "cmdsub", open: [], commandStart: true };
}

const COMMAND_FOLLOWS = new Set(
  ["if", "then", "elif", "else", "while", "until", "do", "{", "!", "time"],
);

/** undefined for a word that is quoted or expanded in any part */
function bareWordAt(command: string, start: number): string | undefined {
  const word = /[a-z!{]+(?=[\s;&|()<>]|\\\n|$)/y;
  word.lastIndex = start;
  return word.exec(command)?.[0];
}

function startWord(sub: CommandSubstitution, word: string | undefined): void {
  const last = sub.open.length - 1;
  switch (sub.open[last]) {
    case "function-name":
      sub.open.pop();
      sub.commandStart = true;
      return;
    case "subject":
      sub.open[last] = "in";
      return;
    case "in":
      if (word === "in") sub.open[last] = "pattern-start";
      else sub.open.pop();
      return;
    case "pattern-start":
      if (word === "esac") sub.open.pop();
      else sub.open[last] = "pattern";
      return;
    case "pattern":
      return;
  }
  if (!sub.commandStart) return;
  if (word === "case") sub.open.push("subject");
  else if (word === "function") sub.open.push("function-name");
  else if (word === "esac" && sub.open[last] === "body") sub.open.pop();
  sub.commandStart = word !== undefined && COMMAND_FOLLOWS.has(word);
}

function openParen(sub: CommandSubstitution, before: string): void {
  const last = sub.open.length - 1;
  if (sub.open[last] === "pattern-start") sub.open[last] = "pattern";
  else sub.open.push("paren");
  // not in an array assignment or an extglob
  sub.commandStart = /[\s;&|()<>]/.test(before);
}

/** true when the parenthesis ends the substitution */
function closeParen(sub: CommandSubstitution): boolean {
  sub.commandStart = true;
  const last = sub.open.length - 1;
  if (sub.open[last] === "pattern") {
    sub.open[last] = "body";
    return false;
  }
  // an unfinished case was not a case after all
  while (sub.open.length > 0 && sub.open.at(-1) !== "paren") sub.open.pop();
  return sub.open.pop() === undefined;
}

function parseHeredocOperator(
  command: string,
  start: number,
): { doc: PendingHeredoc; end: number } | undefined {
  let i = start + 2;
  const stripTabs = command[i] === "-";
  if (stripTabs) i++;
  while (command[i] === " " || command[i] === "\t") i++;
  let delimiter = "";
  let quoted = false;
  while (i < command.length && !/[\s;&|<>()]/.test(command[i])) {
    const ch = command[i];
    if (ch === "'" || ch === '"') {
      quoted = true;
      const close = command.indexOf(ch, i + 1);
      const end = close === -1 ? command.length : close;
      delimiter += command.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === "\\") {
      quoted = true;
      delimiter += command[i + 1] ?? "";
      i += 2;
      continue;
    }
    delimiter += ch;
    i++;
  }
  if (delimiter === "") return undefined;
  return { doc: { delimiter, quoted, stripTabs }, end: i };
}
