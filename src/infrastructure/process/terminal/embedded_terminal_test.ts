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
import { embeddedTerminalCommand, Scrollback } from "./embedded_terminal.ts";

const INPUT = {
  scriptPath: "/ws/it's here/.swamp/start/launch.command",
  ttyFile: "/ws/it's here/.swamp/start/embedded.tty",
  userShell: "/bin/zsh",
  env: {
    HOME: "/Users/me",
    PATH: "/usr/bin",
    SWAMP_API_KEY: "secret",
    SWAMP_SIGNIN_TOKEN: "token",
    SWAMP_HOME: "/Users/me/.swamp",
    TERM_PROGRAM: "iTerm.app",
    ITERM_SESSION_ID: "w0t0p0",
    TMUX: "/tmp/tmux-501/default,1,0",
    TERM: "xterm-ghostty",
    SHELL: "/bin/zsh",
  },
};

Deno.test("embeddedTerminalCommand: macOS script runs sh -c with the launcher under the login shell", () => {
  const { args } = embeddedTerminalCommand(INPUT, "darwin");
  assertEquals(args.slice(0, 4), ["-q", "/dev/null", "/bin/sh", "-c"]);
  const inner = args[4];
  // a resize waits for the tty file, so the starting size must already be set
  assert(inner.startsWith("stty rows 40 cols 120 "), inner);
  assert(inner.includes("; tty > "), inner);
  assert(inner.includes("exec '/bin/zsh' -l -i -c "), inner);
});

Deno.test("embeddedTerminalCommand: util-linux script takes the command with -c and flushes output", () => {
  const { args } = embeddedTerminalCommand(INPUT, "linux");
  assertEquals(args.slice(0, 4), ["-q", "-f", "-e", "-c"]);
  assertEquals(args.at(-1), "/dev/null");
});

Deno.test("embeddedTerminalCommand: a path with a quote stays one argument", () => {
  const inner = embeddedTerminalCommand(INPUT, "darwin").args[4];
  // the apostrophe is closed, escaped and reopened, never left bare
  assert(!inner.includes("it's here"), inner);
  assert(inner.includes("it'\\''s here"), inner);
});

Deno.test("embeddedTerminalCommand: drops swamp credentials and the outer terminal, keeps the launcher's own", () => {
  const { env } = embeddedTerminalCommand(INPUT, "darwin");
  assertEquals(env.SWAMP_API_KEY, undefined);
  assertEquals(env.SWAMP_SIGNIN_TOKEN, undefined);
  assertEquals(env.SWAMP_HOME, "/Users/me/.swamp");
  assertEquals(env.TERM_PROGRAM, undefined);
  assertEquals(env.ITERM_SESSION_ID, undefined);
  assertEquals(env.TMUX, undefined);
  assertEquals(env.TERM, "xterm-256color");
  assertEquals(env.COLORTERM, "truecolor");
  assertEquals(env.SHELL, "/bin/sh");
  assertEquals(env.HOME, "/Users/me");
  assertEquals(env.LANG, "en_US.UTF-8");
});

Deno.test("Scrollback: keeps the newest output within the limit, and always the last chunk", () => {
  const back = new Scrollback(10);
  for (const n of [4, 4, 4]) back.push(new Uint8Array(n));
  assertEquals(back.chunks.map((c) => c.byteLength), [4, 4]);
  back.push(new Uint8Array(25));
  assertEquals(back.chunks.map((c) => c.byteLength), [25]);
});

Deno.test("Scrollback: is trimmed only once output was dropped", () => {
  const back = new Scrollback(10);
  back.push(new Uint8Array(6));
  back.push(new Uint8Array(4));
  assertEquals(back.trimmed, false);
  back.push(new Uint8Array(1));
  assertEquals(back.trimmed, true);
});
