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

import { assert, assertEquals, assertGreater } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  EmbeddedTerminalSession,
  type EmbeddedTerminalViewer,
  type TerminalSize,
} from "../src/infrastructure/process/terminal/embedded_terminal.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";

// the page offers no terminal on Windows
const ignore = Deno.build.os === "windows";

// Answers each line typed with the size signals it had and the size it sees.
// Some shells hold a trap until read returns, so a child reads while this waits.
const AGENT = `
n=0
seen=
trap 'n=$((n+1)); seen="$seen,$(stty size | tr " " x)"' WINCH
[ -z "$FILL" ] || head -c 700000 /dev/zero | tr '\\0' x
echo "READY"
while :; do
  { read -r line && echo "$line" > "$0.line"; } < /dev/tty &
  reader=$!
  while kill -0 $reader 2>/dev/null; do wait $reader; done
  read -r line < "$0.line" || exit 1
  rm "$0.line"
  [ "$line" != quit ] || exit 0
  echo "GOT $line signals=$n size=$(stty size) seen=$seen."
done
`;

class Page implements EmbeddedTerminalViewer {
  readonly sizes: TerminalSize[] = [];
  text = "";
  readonly #decoder = new TextDecoder();
  size(size: TerminalSize): void {
    this.sizes.push(size);
  }
  data(bytes: Uint8Array): void {
    this.text += this.#decoder.decode(bytes, { stream: true });
  }
  exit(): void {}
}

async function withAgent(
  options: { fill: boolean },
  fn: (session: EmbeddedTerminalSession) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-pty-size-" });
  try {
    const script = join(dir, "agent.sh");
    await Deno.writeTextFile(
      script,
      `FILL=${options.fill ? "1" : ""}\n${AGENT}`,
    );
    const session = withMockedEnv(
      { SHELL: "/bin/sh", HOME: dir, ENV: undefined },
      () => new EmbeddedTerminalSession(dir, script, () => {}),
    );
    try {
      await fn(session);
      // killing it instead makes script wait seconds for its shell
      await session.write(new TextEncoder().encode("quit\n"));
      await waitFor(() => !session.live, "the agent to quit");
    } finally {
      session.kill();
      await session.done;
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function ask(
  session: EmbeddedTerminalSession,
  page: Page,
  word: string,
): Promise<{ signals: number; size: string; seen: string[] }> {
  await session.write(new TextEncoder().encode(`${word}\n`));
  const answer = new RegExp(
    `GOT ${word} signals=(\\d+) size=(\\d+ \\d+) seen=([\\dx,]*)\\.`,
  );
  await waitFor(() => answer.test(page.text), `the agent to answer ${word}`);
  const [, signals, size, seen] = answer.exec(page.text)!;
  return { signals: Number(signals), size, seen: seen.split(",") };
}

Deno.test({
  name:
    "EmbeddedTerminalSession: a resize sent at once is the size the agent sees",
  ignore,
  fn: () =>
    withAgent({ fill: false }, async (session) => {
      const page = new Page();
      session.attach(page);
      await session.resize(90, 30);
      assertEquals((await ask(session, page, "one")).size, "30 90");
      assertEquals(page.sizes, [{ cols: 120, rows: 40 }, {
        cols: 90,
        rows: 30,
      }]);
    }),
});

Deno.test({
  name:
    "EmbeddedTerminalSession: of a burst of resizes sent at once, the last is applied",
  ignore,
  fn: () =>
    withAgent({ fill: false }, async (session) => {
      const page = new Page();
      session.attach(page);
      await Promise.all([
        session.resize(90, 30),
        session.resize(100, 31),
        session.resize(110, 32),
      ]);
      assertEquals((await ask(session, page, "one")).size, "32 110");
      assertEquals(page.sizes.at(-1), { cols: 110, rows: 32 });
    }),
});

Deno.test({
  name:
    "EmbeddedTerminalSession: every open page is told the size the agent has",
  ignore,
  fn: () =>
    withAgent({ fill: false }, async (session) => {
      const wide = new Page();
      const narrow = new Page();
      session.attach(wide);
      await session.resize(140, 40);
      session.attach(narrow);
      assertEquals(narrow.sizes, [{ cols: 140, rows: 40 }]);
      await session.resize(90, 30);
      assertEquals(wide.sizes.at(-1), { cols: 90, rows: 30 });
      assertEquals(narrow.sizes.at(-1), { cols: 90, rows: 30 });
      assertEquals((await ask(session, wide, "one")).size, "30 90");
    }),
});

for (const fill of [true, false]) {
  Deno.test({
    name: `EmbeddedTerminalSession: a page that reattaches at the same size ${
      fill
        ? "makes the agent redraw when kept output was dropped"
        : "leaves the agent alone when all output was kept"
    }`,
    ignore,
    fn: () =>
      withAgent({ fill }, async (session) => {
        const first = new Page();
        const detach = session.attach(first);
        await session.resize(90, 30);
        await waitFor(() => first.text.includes("READY"), "the agent to start");
        const before = await ask(session, first, "before");
        detach();

        const late = new Page();
        session.attach(late);
        await session.resize(90, 30);
        const after = await ask(session, late, "after");
        assertEquals(after.size, "30 90");
        assertEquals(
          new Set(late.sizes.map((s) => `${s.cols}x${s.rows}`)).size,
          1,
        );
        if (fill) {
          assertGreater(after.signals, before.signals);
          // an agent that never sees another size finds nothing to redraw
          assert(after.seen.includes("29x90"), after.seen.join());
        } else assertEquals(after.signals, before.signals);

        await session.resize(90, 30);
        const again = await ask(session, late, "again");
        assertEquals(again.signals, after.signals);
      }),
  });
}

Deno.test({
  name: "EmbeddedTerminalSession: a resize of a session that has ended returns",
  ignore,
  fn: () =>
    withAgent({ fill: false }, async (session) => {
      const resized = session.resize(90, 30);
      session.kill();
      await resized;
      await session.done;
      await session.resize(100, 40);
    }),
});
