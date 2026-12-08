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

import process from "node:process";
import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react";
import { render, type RenderOptions, useInput } from "ink";

function isWouldBlock(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  return (
    e.name === "WouldBlock" ||
    (typeof e.message === "string" && e.message.includes("os error 11"))
  );
}

/**
 * works around a Deno bug where EAGAIN on non-blocking TTY reads during ink's
 * stdin cleanup crashes instead of retrying; suppresses WouldBlock on stdin
 * error, unhandledrejection and error.
 */
export function suppressInkTtyErrors(): () => void {
  const onStdinError = (err: Error) => {
    if (!isWouldBlock(err)) throw err;
  };

  const onRejection = (event: PromiseRejectionEvent) => {
    if (isWouldBlock(event.reason)) event.preventDefault();
  };

  const onError = (event: ErrorEvent) => {
    if (isWouldBlock(event.error)) event.preventDefault();
  };

  process.stdin.on("error", onStdinError);
  globalThis.addEventListener("unhandledrejection", onRejection);
  globalThis.addEventListener("error", onError);

  return () => {
    // Delay removal to catch late-firing errors from ink's async cleanup
    setTimeout(() => {
      process.stdin.removeListener("error", onStdinError);
      globalThis.removeEventListener("unhandledrejection", onRejection);
      globalThis.removeEventListener("error", onError);
    }, 100);
  };
}

export interface InkPromptIo {
  stdin?: RenderOptions["stdin"];
  stdout?: RenderOptions["stdout"];
  onInterrupt?: () => void;
}

// Deno.exitCode sticks for the rest of the process: a caller that re-prompts
// after a cancel would still exit 130.
function exitAsInterrupted(): void {
  Deno.exitCode = 130;
}

function CtrlCWatch(
  props: { onCtrlC: () => void; children: ReactNode },
): ReactElement {
  useInput((input, key) => {
    if (key.ctrl && input === "c") props.onCtrlC();
  });
  return createElement(Fragment, null, props.children);
}

/**
 * Mounts an Ink prompt that ends with the value passed to settle, or with
 * undefined when Ink exits first. Ctrl-C goes to the prompt's own input
 * handler; a prompt it cancels marks the process interrupted (exit 130).
 */
export async function runInkPrompt<T>(
  mount: (settle: (value: T | undefined) => void) => ReactElement,
  io: InkPromptIo = {},
): Promise<T | undefined> {
  let ctrlC = false;
  // Ink spreads these over its defaults, so an undefined stream would
  // replace process.stdin rather than fall back to it.
  const options: RenderOptions = { exitOnCtrlC: false };
  if (io.stdin) options.stdin = io.stdin;
  if (io.stdout) options.stdout = io.stdout;

  const result = await new Promise<T | undefined>((resolve) => {
    const cleanupTty = suppressInkTtyErrors();
    const { waitUntilExit } = render(
      createElement(CtrlCWatch, {
        onCtrlC: () => {
          ctrlC = true;
        },
        children: mount(resolve),
      }),
      options,
    );
    waitUntilExit().then(() => {
      cleanupTty();
      resolve(undefined);
    }, () => {
      cleanupTty();
      resolve(undefined);
    });
  });

  // Read only after settling: the prompt's handler can settle before this
  // wrapper's handler has seen the same keypress.
  if (result === undefined && ctrlC) (io.onInterrupt ?? exitAsInterrupted)();
  return result;
}
