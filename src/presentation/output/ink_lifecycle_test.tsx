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

// deno-lint-ignore verbatim-module-syntax
import React, { useEffect } from "react";
import { EventEmitter } from "node:events";
import { Text, useApp, useInput } from "ink";
import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { type InkPromptIo, runInkPrompt } from "./ink_lifecycle.ts";

// suppressInkTtyErrors removes its listeners on a timer after each prompt.
const inkTestOptions = { sanitizeOps: false, sanitizeResources: false };

const CTRL_C = "\x03";
const ESC = "\x1b";

// The shape ink-testing-library feeds Ink; isTTY true so Ink grants raw mode.
class FakeStdin extends EventEmitter {
  isTTY = true;
  private data: string | null = null;
  write(data: string): void {
    this.data = data;
    this.emit("readable");
  }
  read = (): string | null => {
    const { data } = this;
    this.data = null;
    return data;
  };
  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
}

class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 24;
  write = (_frame: string): boolean => true;
}

interface Harness {
  stdin: FakeStdin;
  io: InkPromptIo;
  interrupts: () => number;
}

function harness(): Harness {
  const stdin = new FakeStdin();
  let interrupts = 0;
  return {
    stdin,
    io: {
      stdin: stdin as unknown as InkPromptIo["stdin"],
      stdout: new FakeStdout() as unknown as InkPromptIo["stdout"],
      onInterrupt: () => {
        interrupts++;
      },
    },
    interrupts: () => interrupts,
  };
}

async function typeWhenListening(stdin: FakeStdin, keys: string) {
  await waitFor(
    () => stdin.listenerCount("readable") > 0,
    "Ink to start reading stdin",
  );
  stdin.write(keys);
}

async function settledWithin<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("prompt never settled")),
      5_000,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function Prompt(
  props: {
    onKey: (input: string, ctrl: boolean, escape: boolean) => void;
  },
): React.ReactElement {
  useInput((input, key) => props.onKey(input, key.ctrl, key.escape));
  return <Text>prompt</Text>;
}

Deno.test({
  name: "runInkPrompt: Ctrl-C reaches the prompt's own input handler",
  ...inkTestOptions,
  fn: async () => {
    const h = harness();
    function Handler(
      { settle }: { settle: (v: string | undefined) => void },
    ) {
      const { exit } = useApp();
      return (
        <Prompt
          onKey={(input, ctrl) => {
            if (ctrl && input === "c") {
              exit();
              settle("handled");
            }
          }}
        />
      );
    }
    const prompt = runInkPrompt<string>(
      (settle) => <Handler settle={settle} />,
      h.io,
    );
    await typeWhenListening(h.stdin, CTRL_C);

    assertEquals(await settledWithin(prompt), "handled");
    assertEquals(h.interrupts(), 0);
  },
});

function CancelOnCtrlCOrEsc(
  { settle }: { settle: (v: string | undefined) => void },
) {
  const { exit } = useApp();
  return (
    <Prompt
      onKey={(input, ctrl, escape) => {
        if (escape || (ctrl && input === "c")) {
          exit();
          settle(undefined);
        }
      }}
    />
  );
}

Deno.test({
  name: "runInkPrompt: a prompt cancelled by Ctrl-C marks the run interrupted",
  ...inkTestOptions,
  fn: async () => {
    const h = harness();
    const prompt = runInkPrompt<string>(
      (settle) => <CancelOnCtrlCOrEsc settle={settle} />,
      h.io,
    );
    await typeWhenListening(h.stdin, CTRL_C);

    assertEquals(await settledWithin(prompt), undefined);
    assertEquals(h.interrupts(), 1);
  },
});

Deno.test({
  name: "runInkPrompt: a prompt cancelled by Esc is not an interruption",
  ...inkTestOptions,
  fn: async () => {
    const h = harness();
    const prompt = runInkPrompt<string>(
      (settle) => <CancelOnCtrlCOrEsc settle={settle} />,
      h.io,
    );
    await typeWhenListening(h.stdin, ESC);

    assertEquals(await settledWithin(prompt), undefined);
    assertEquals(h.interrupts(), 0);
  },
});

Deno.test({
  name:
    "runInkPrompt: a value settled on Ctrl-C is returned and is not an interruption",
  ...inkTestOptions,
  fn: async () => {
    const h = harness();
    function PickOnCtrlC(
      { settle }: { settle: (v: string | undefined) => void },
    ) {
      const { exit } = useApp();
      return (
        <Prompt
          onKey={(input, ctrl) => {
            if (ctrl && input === "c") {
              exit();
              settle("picked");
            }
          }}
        />
      );
    }
    const prompt = runInkPrompt<string>(
      (settle) => <PickOnCtrlC settle={settle} />,
      h.io,
    );
    await typeWhenListening(h.stdin, CTRL_C);

    assertEquals(await settledWithin(prompt), "picked");
    assertEquals(h.interrupts(), 0);
  },
});

Deno.test({
  name: "runInkPrompt: Ink exiting without a settled value resolves undefined",
  ...inkTestOptions,
  fn: async () => {
    const h = harness();
    function ExitsAtOnce() {
      const { exit } = useApp();
      useEffect(() => {
        exit();
      }, [exit]);
      return <Text>bye</Text>;
    }
    const prompt = runInkPrompt<string>(() => <ExitsAtOnce />, h.io);

    assertEquals(await settledWithin(prompt), undefined);
    assertEquals(h.interrupts(), 0);
  },
});

Deno.test({
  name: "runInkPrompt: a prompt that throws while rendering resolves undefined",
  ...inkTestOptions,
  fn: async () => {
    const h = harness();
    function Throws(): React.ReactElement {
      throw new Error("simulated render crash");
    }
    const prompt = runInkPrompt<string>(() => <Throws />, h.io);

    assertEquals(await settledWithin(prompt), undefined);
    assertEquals(h.interrupts(), 0);
  },
});
