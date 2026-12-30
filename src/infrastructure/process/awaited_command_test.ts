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

import { assertEquals, assertInstanceOf } from "@std/assert";
import { awaitedCommand } from "./awaited_command.ts";

interface Start {
  via: "output" | "outputSync" | "spawn";
  command: string | URL;
  options: Deno.CommandOptions | undefined;
}

function recorder() {
  const starts: Start[] = [];
  const output = { code: 0 } as Deno.CommandOutput;
  class Native {
    constructor(
      readonly command: string | URL,
      readonly options?: Deno.CommandOptions,
    ) {}
    record(via: Start["via"]) {
      starts.push({ via, command: this.command, options: this.options });
    }
    output() {
      this.record("output");
      return Promise.resolve(output);
    }
    outputSync() {
      this.record("outputSync");
      return output;
    }
    spawn() {
      this.record("spawn");
      return {} as Deno.ChildProcess;
    }
  }
  return { starts, output, Native: Native as unknown as typeof Deno.Command };
}

const lent = (env: Record<string, string>) => ({ awaitedChildEnv: () => env });

Deno.test("awaitedCommand: output and outputSync tell the child its run waits, spawn does not", async () => {
  const { starts, output, Native } = recorder();
  const Command = awaitedCommand(Native, lent({ AWAITED: "n" }));

  assertEquals(await new Command("a").output(), output);
  assertEquals(new Command("b").outputSync(), output);
  new Command("c").spawn();

  assertEquals(
    starts.map((s) => [s.via, s.command, s.options?.env]),
    [
      ["output", "a", { AWAITED: "n" }],
      ["outputSync", "b", { AWAITED: "n" }],
      ["spawn", "c", undefined],
    ],
  );
});

Deno.test("awaitedCommand: keeps every option, and the caller's env wins", async () => {
  const { starts, Native } = recorder();
  const signal = new AbortController().signal;
  const options: Deno.CommandOptions = {
    args: ["x"],
    cwd: "/tmp",
    stdin: "null",
    stdout: "piped",
    signal,
    env: { AWAITED: "mine", OTHER: "1" },
  };
  await new (awaitedCommand(Native, lent({ AWAITED: "n", MORE: "2" })))(
    "a",
    options,
  ).output();

  assertEquals(starts[0].options, {
    ...options,
    env: { AWAITED: "mine", OTHER: "1", MORE: "2" },
  });
  assertEquals(options.env, { AWAITED: "mine", OTHER: "1" });
});

Deno.test("awaitedCommand: passes the caller's own options through when there is nothing to tell the child", async () => {
  const { starts, Native } = recorder();
  const options = { args: ["x"] };
  await new (awaitedCommand(Native, lent({})))("a", options).output();
  assertEquals(starts[0].options === options, true);
});

Deno.test("awaitedCommand: a cleared environment stays as the caller made it", async () => {
  const { starts, Native } = recorder();
  const options = { clearEnv: true, env: { PATH: "/bin" } };
  await new (awaitedCommand(Native, lent({ AWAITED: "n" })))("a", options)
    .output();
  assertEquals(starts[0].options === options, true);
});

Deno.test("awaitedCommand: reads what to tell the child when it starts, not when the command is built", async () => {
  const { starts, Native } = recorder();
  let env: Record<string, string> = { AWAITED: "built" };
  const command = new (awaitedCommand(Native, {
    awaitedChildEnv: () => env,
  }))("a");
  env = { AWAITED: "started" };
  await command.output();
  assertEquals(starts[0].options?.env, { AWAITED: "started" });
});

Deno.test("awaitedCommand: its commands are still instances of the class it wraps", () => {
  const { Native } = recorder();
  const Command = awaitedCommand(Native, lent({}));
  assertInstanceOf(new Command("a"), Command);
  assertInstanceOf(new Command("a"), Native);
});

Deno.test("awaitedCommand: a withheld environment replaces the process's for every way to start a child", async () => {
  const { starts, Native } = recorder();
  const Command = awaitedCommand(
    Native,
    lent({ AWAITED: "n" }),
    () => ({ PATH: "/bin" }),
  );
  await new Command("a").output();
  new Command("b").outputSync();
  new Command("c", { args: ["x"] }).spawn();

  assertEquals(starts.map((s) => [s.via, s.options]), [
    ["output", { env: { PATH: "/bin", AWAITED: "n" }, clearEnv: true }],
    ["outputSync", { env: { PATH: "/bin", AWAITED: "n" }, clearEnv: true }],
    ["spawn", { args: ["x"], env: { PATH: "/bin" }, clearEnv: true }],
  ]);
});

Deno.test("awaitedCommand: env the caller names reaches the child over a withheld environment", () => {
  const { starts, Native } = recorder();
  new (awaitedCommand(Native, lent({}), () => ({ PATH: "/bin" })))("a", {
    env: { SECRET: "on purpose", PATH: "/mine" },
  }).spawn();
  assertEquals(starts[0].options, {
    env: { SECRET: "on purpose", PATH: "/mine" },
    clearEnv: true,
  });
});

Deno.test("awaitedCommand: a cleared environment is left alone when one is withheld", () => {
  const { starts, Native } = recorder();
  const options = { clearEnv: true, env: { PATH: "/bin" } };
  new (awaitedCommand(Native, lent({}), () => ({ OTHER: "1" })))("a", options)
    .spawn();
  assertEquals(starts[0].options === options, true);
});
