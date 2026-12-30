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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { basename, join } from "@std/path";
import fc from "fast-check";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  executeProcess,
  killLiveProcessGroups,
  streamLines,
  streamOutput,
} from "./process_executor.ts";
import { setProcessGroupIsolation } from "./process_group_policy.ts";
import { isProcessAlive } from "./process_kill.ts";
import { hasChildExited } from "../runtime/process.ts";
import { processStateOf } from "../runtime/process_ancestry.ts";
import type { ProcessJob } from "./windows_job.ts";
import { SecretRedactor } from "../../domain/secrets/mod.ts";
import { OutputMask } from "../../domain/secrets/output_mask.ts";
import { readLongText } from "../../domain/models/long_text_source.ts";
import { DECODE_TOO_LONG_MESSAGE } from "./spooled_stdout.ts";

Deno.test("streamLines processes complete lines", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("line1\nline2\nline3"));
      controller.close();
    },
  });

  const lines: string[] = [];
  const result = await streamLines(stream, (line) => lines.push(line));

  assertEquals(lines, ["line1", "line2", "line3"]);
  assertEquals(result, "line1\nline2\nline3");
});

Deno.test("streamLines handles partial chunks", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("hel"));
      controller.enqueue(encoder.encode("lo\nwor"));
      controller.enqueue(encoder.encode("ld\n"));
      controller.close();
    },
  });

  const lines: string[] = [];
  const result = await streamLines(stream, (line) => lines.push(line));

  assertEquals(lines, ["hello", "world"]);
  assertEquals(result, "hello\nworld");
});

Deno.test("streamLines handles trailing content without newline", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("line1\npartial"));
      controller.close();
    },
  });

  const lines: string[] = [];
  await streamLines(stream, (line) => lines.push(line));

  assertEquals(lines, ["line1", "partial"]);
});

Deno.test("streamLines works without callback", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("hello\nworld"));
      controller.close();
    },
  });

  const result = await streamLines(stream);
  assertEquals(result, "hello\nworld");
});

function chunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

Deno.test("streamLines: normalizeCrlf reads CRLF output exactly as LF output", async () => {
  const lines: string[] = [];
  const result = await streamLines(
    chunkedStream(["goodbye\r\n"]),
    (line) => lines.push(line),
    undefined,
    { normalizeCrlf: true },
  );

  assertEquals(result, "goodbye");
  assertEquals(lines, ["goodbye"]);
});

Deno.test("streamLines: normalizeCrlf drops the CR from every CRLF line", async () => {
  const lines: string[] = [];
  const result = await streamLines(
    chunkedStream(["one\r\ntwo\r\nthree\r\n"]),
    (line) => lines.push(line),
    undefined,
    { normalizeCrlf: true },
  );

  assertEquals(result, "one\ntwo\nthree");
  assertEquals(lines, ["one", "two", "three"]);
});

Deno.test("streamLines: normalizeCrlf drops a CR whose LF arrives in the next chunk", async () => {
  const lines: string[] = [];
  const result = await streamLines(
    chunkedStream(["one\r", "\ntwo\r", "\n"]),
    (line) => lines.push(line),
    undefined,
    { normalizeCrlf: true },
  );

  assertEquals(result, "one\ntwo");
  assertEquals(lines, ["one", "two"]);
});

Deno.test("streamLines: normalizeCrlf keeps a mid-line CR and an unterminated final CR", async () => {
  const lines: string[] = [];
  const result = await streamLines(
    chunkedStream(["10%\r50%\r\n", "done\r"]),
    (line) => lines.push(line),
    undefined,
    { normalizeCrlf: true },
  );

  assertEquals(result, "10%\r50%\ndone\r");
  assertEquals(lines, ["10%\r50%", "done\r"]);
});

Deno.test("streamLines: keeps every CR by default", async () => {
  const lines: string[] = [];
  const result = await streamLines(
    chunkedStream(["one\r\ntwo\r\n"]),
    (line) => lines.push(line),
  );

  assertEquals(result, "one\r\ntwo\r");
  assertEquals(lines, ["one\r", "two\r"]);
});

Deno.test("streamLines: a BOM starting a later read reaches onLine as it reaches the returned text", async () => {
  const reads = [[0x00], [0xef, 0xbb, 0xbf], [0x0a, 0x62]];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const read of reads) controller.enqueue(Uint8Array.from(read));
      controller.close();
    },
  });
  const lines: string[] = [];
  const result = await streamLines(stream, (line) => lines.push(line));

  assertEquals(result, "\u0000\ufeff\nb");
  assertEquals(lines, ["\u0000\ufeff", "b"]);
  assertEquals(lines.join("\n"), result);
});

const CAPTURE_PATHS = [
  { name: "buffered", logger: false, timeoutMs: undefined },
  { name: "streaming", logger: true, timeoutMs: undefined },
  { name: "streaming with timeout", logger: true, timeoutMs: 30_000 },
] as const;

for (const path of CAPTURE_PATHS) {
  Deno.test({
    name:
      `executeProcess: normalizeCrlf captures CRLF output as LF (${path.name})`,
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const streamed: string[] = [];
      const logged: string[] = [];
      const logger = {
        info: (message: string) => logged.push(message),
        warn: (message: string) => logged.push(message),
      } as unknown as import("@logtape/logtape").Logger;

      const result = await executeProcess({
        command: "sh",
        args: ["-c", "printf 'one\\r\\ntwo\\r\\n'; printf 'err\\r\\n' >&2"],
        normalizeCrlf: true,
        timeoutMs: path.timeoutMs,
        ...(path.logger
          ? { logger, onOutput: (line: string) => streamed.push(line) }
          : {}),
      });

      assertEquals(result.stdout, "one\ntwo");
      assertEquals(result.stderr, "err");
      if (path.logger) {
        assertEquals(streamed.sort(), ["err", "one", "two"]);
        assertEquals(logged.some((line) => line.includes("\r")), false);
      }
    },
  });

  Deno.test({
    name:
      `executeProcess: keeps CRLF output byte for byte by default (${path.name})`,
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const streamed: string[] = [];
      const logger = {
        info: () => {},
        warn: () => {},
      } as unknown as import("@logtape/logtape").Logger;

      const result = await executeProcess({
        command: "sh",
        args: ["-c", "printf 'one\\r\\ntwo\\r\\n'"],
        timeoutMs: path.timeoutMs,
        ...(path.logger
          ? { logger, onOutput: (line: string) => streamed.push(line) }
          : {}),
      });

      assertEquals(result.stdout, "one\r\ntwo\r");
      if (path.logger) assertEquals(streamed, ["one\r", "two\r"]);
    },
  });
}

Deno.test("executeProcess runs simple command", async () => {
  const result = await executeProcess({
    command: "echo",
    args: ["hello"],
  });

  assertEquals(result.success, true);
  assertEquals(result.exitCode, 0);
  assertEquals(result.stdout.trim(), "hello");
  assertEquals(result.stderr, "");
  assertEquals(result.durationMs >= 0, true);
});

Deno.test("executeProcess captures exit code", async () => {
  const result = await executeProcess({
    command: "sh",
    args: ["-c", "exit 42"],
  });

  assertEquals(result.success, false);
  assertEquals(result.exitCode, 42);
});

Deno.test("executeProcess captures stderr", async () => {
  const result = await executeProcess({
    command: "sh",
    args: ["-c", "echo error >&2"],
  });

  assertEquals(result.success, true);
  assertStringIncludes(result.stderr, "error");
});

Deno.test("executeProcess supports env", async () => {
  const result = await executeProcess({
    command: "printenv",
    args: ["TEST_EXEC_VAR"],
    env: { TEST_EXEC_VAR: "hello_from_exec" },
  });

  assertEquals(result.success, true);
  assertEquals(result.stdout.trim(), "hello_from_exec");
});

Deno.test("executeProcess supports cwd", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-exec-cwd-" });
  try {
    const result = await executeProcess({
      command: "pwd",
      cwd: dir,
    });

    assertEquals(result.success, true);
    // pwd may print a different spelling of the directory (/private/tmp on
    // macOS, an MSYS /c/... path from Git's pwd on Windows), but the last
    // segment is the same.
    assertStringIncludes(result.stdout.trim(), basename(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("executeProcess streams to logger", async () => {
  const infoLines: string[] = [];
  const warnLines: string[] = [];

  const mockLogger = {
    info: (line: string) => {
      infoLines.push(line);
    },
    warn: (line: string) => {
      warnLines.push(line);
    },
  } as unknown as import("@logtape/logtape").Logger;

  const result = await executeProcess({
    command: "sh",
    args: ["-c", "echo stdout_line && echo stderr_line >&2"],
    logger: mockLogger,
  });

  assertEquals(result.success, true);
  assertEquals(infoLines, ["stdout_line"]);
  assertEquals(warnLines, ["stderr_line"]);
  assertStringIncludes(result.stdout, "stdout_line");
  assertStringIncludes(result.stderr, "stderr_line");
});

Deno.test("executeProcess handles timeout", async () => {
  try {
    await executeProcess({
      command: "sleep",
      args: ["10"],
      timeoutMs: 100,
    });
    throw new Error("Expected timeout error");
  } catch (error) {
    assertStringIncludes((error as Error).message, "timed out");
  }
});

Deno.test("executeProcess handles timeout with logger", async () => {
  const mockLogger = {
    info: () => {},
    warn: () => {},
  } as unknown as import("@logtape/logtape").Logger;

  try {
    await executeProcess({
      command: "sleep",
      args: ["10"],
      timeoutMs: 100,
      logger: mockLogger,
    });
    throw new Error("Expected timeout error");
  } catch (error) {
    assertStringIncludes((error as Error).message, "timed out");
  }
});

Deno.test({
  name:
    "executeProcess: AbortSignal aborted mid-execution surfaces AbortError (streaming mode)",
  // sleep(1) and SIGTERM via process.kill are POSIX-only contracts. The
  // production code only attaches abort handling in streaming mode (when
  // a logger is provided), so we exercise that path here.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const mockLogger = {
      info: () => {},
      warn: () => {},
    } as unknown as import("@logtape/logtape").Logger;

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    let caught: unknown;
    try {
      await executeProcess({
        command: "sleep",
        args: ["5"],
        logger: mockLogger,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    assertEquals(
      caught !== undefined,
      true,
      "expected executeProcess to reject when signal aborts",
    );
    const err = caught as { name?: string; message?: string };
    assertEquals(
      err.name,
      "AbortError",
      `expected AbortError; got name=${err.name} message=${err.message}`,
    );
  },
});

Deno.test({
  name:
    "executeProcess: timeout sends SIGTERM to child and surfaces timeout error",
  // the child is killed with SIGTERM, not SIGKILL, so signal-aware children can
  // clean up, and the executor then surfaces a generic timed out error; this
  // pins both
  ignore: Deno.build.os === "windows",
  fn: async () => {
    // Use sh with a SIGTERM-trapping handler. If SIGTERM arrives, the
    // trap runs and the child exits cleanly with code 143. If only
    // SIGKILL arrives, the trap never runs.
    let caught: unknown;
    try {
      await executeProcess({
        command: "sh",
        args: ["-c", "trap 'exit 143' TERM; sleep 5"],
        timeoutMs: 200,
      });
    } catch (err) {
      caught = err;
    }

    assertEquals(
      caught !== undefined,
      true,
      "expected executeProcess to throw on timeout",
    );
    const err = caught as Error;
    assertStringIncludes(err.message, "timed out");
    assertStringIncludes(err.message, "200ms");
  },
});

Deno.test({
  name:
    "executeProcess: timeout + surviving child returns actual exit code, not -1 (buffered mode)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    // the shell exits 0 at once but backgrounds a child that briefly holds the
    // pipes open; the real exit code must win over the timeout
    const result = await executeProcess({
      command: "sh",
      args: ["-c", "echo hello; sleep 1 & exit 0"],
      timeoutMs: 10_000,
    });

    assertEquals(result.success, true);
    assertEquals(result.exitCode, 0);
    assertStringIncludes(result.stdout, "hello");
  },
});

Deno.test({
  name:
    "executeProcess: timeout + surviving child returns actual exit code (streaming mode)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const infoLines: string[] = [];
    const mockLogger = {
      info: (line: string) => {
        infoLines.push(line);
      },
      warn: () => {},
      debug: () => {},
    } as unknown as import("@logtape/logtape").Logger;

    const result = await executeProcess({
      command: "sh",
      args: ["-c", "echo streamed; sleep 1 & exit 0"],
      timeoutMs: 10_000,
      logger: mockLogger,
    });

    assertEquals(result.success, true);
    assertEquals(result.exitCode, 0);
    assertEquals(infoLines.includes("streamed"), true);
  },
});

Deno.test({
  name:
    "executeProcess: genuine timeout still throws even with surviving child fix",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    let caught: unknown;
    try {
      await executeProcess({
        command: "sleep",
        args: ["10"],
        timeoutMs: 200,
      });
    } catch (err) {
      caught = err;
    }

    assertEquals(
      caught !== undefined,
      true,
      "expected executeProcess to throw on genuine timeout",
    );
    assertStringIncludes((caught as Error).message, "timed out");
  },
});

Deno.test("executeProcess redacts secrets from streamed stdout lines", async () => {
  const infoLines: string[] = [];
  const warnLines: string[] = [];

  const mockLogger = {
    info: (line: string) => {
      infoLines.push(line);
    },
    warn: (line: string) => {
      warnLines.push(line);
    },
  } as unknown as import("@logtape/logtape").Logger;

  const redactor = new SecretRedactor();
  redactor.addSecret("my-secret-token");

  const result = await executeProcess({
    command: "sh",
    args: ["-c", "echo my-secret-token && echo my-secret-token >&2"],
    logger: mockLogger,
    redactor,
  });

  assertEquals(result.success, true);
  assertEquals(infoLines, ["***"]);
  assertEquals(warnLines, ["***"]);
  // Raw captured output is NOT redacted by process executor (shell model handles that)
  assertStringIncludes(result.stdout, "my-secret-token");
  assertStringIncludes(result.stderr, "my-secret-token");
});

Deno.test({
  name:
    "executeProcess: AbortSignal aborted mid-execution surfaces AbortError (buffered mode)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    let caught: unknown;
    try {
      await executeProcess({
        command: "sleep",
        args: ["5"],
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    assertEquals(
      caught !== undefined,
      true,
      "expected executeProcess to reject when signal aborts",
    );
    const err = caught as { name?: string; message?: string };
    assertEquals(
      err.name,
      "AbortError",
      `expected AbortError; got name=${err.name} message=${err.message}`,
    );
  },
});

Deno.test({
  name:
    "executeProcess: AbortSignal kills subprocess before it completes (streaming mode)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const infoLines: string[] = [];
    const mockLogger = {
      info: (line: string) => infoLines.push(line),
      warn: () => {},
    } as unknown as import("@logtape/logtape").Logger;

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    let caught: unknown;
    try {
      await executeProcess({
        command: "sh",
        args: ["-c", "echo start; sleep 20; echo end"],
        logger: mockLogger,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    assert(caught !== undefined, "expected rejection");
    assert(
      !infoLines.includes("end"),
      "subprocess should have been killed before printing 'end'",
    );
  },
});

Deno.test({
  name:
    "executeProcess: AbortSignal kills subprocess before it completes (buffered mode)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    let caught: unknown;
    try {
      await executeProcess({
        command: "sh",
        args: ["-c", "echo start; sleep 20; echo end"],
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    assert(caught !== undefined, "expected rejection");
  },
});

// each script backgrounds a grandchild and writes its pid to a file, so the
// test can check what survived the kill

const silentLogger = {
  info: () => {},
  warn: () => {},
  debug: () => {},
} as unknown as import("@logtape/logtape").Logger;

async function withIsolatedGroups(fn: () => Promise<void>): Promise<void> {
  const previous = setProcessGroupIsolation("always");
  try {
    await fn();
  } finally {
    setProcessGroupIsolation(previous);
  }
}

async function withPidFile(
  fn: (pidFile: string, readPid: () => Promise<number>) => Promise<void>,
): Promise<void> {
  const pidFile = await Deno.makeTempFile({ prefix: "swamp-pid-" });
  const readPid = async () => Number((await Deno.readTextFile(pidFile)).trim());
  try {
    await fn(pidFile, readPid);
  } finally {
    const pid = await readPid().catch(() => 0);
    if (pid > 0) {
      try {
        Deno.kill(pid, "SIGKILL");
      } catch { /* the process is already gone */ }
    }
    await Deno.remove(pidFile).catch(() => {});
    await Deno.remove(leaveFile(pidFile)).catch(() => {});
  }
}

async function pidWritten(readPid: () => Promise<number>): Promise<boolean> {
  return await readPid().then((pid) => pid > 0, () => false);
}

function leaveFile(pidFile: string): string {
  return `${pidFile}.leave`;
}

/** Deno reaps at once a command that ends as it is spawned, so one waits to be let go */
function exitOnceLet(pidFile: string): string {
  return `until [ -e '${leaveFile(pidFile)}' ]; do sleep 0.01; done; exit 0`;
}

/**
 * lets the command go, and returns with it exited and Deno not yet told:
 * nothing here yields, so a caller that does not either acts inside that gap
 */
function blockUntilUnheardExit(pid: number, pidFile: string): void {
  Deno.writeTextFileSync(leaveFile(pidFile), "");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30_000;
  while (processStateOf(pid)?.zombie !== true) {
    assert(
      Date.now() < deadline,
      "the command should exit without being reaped",
    );
    Atomics.wait(cell, 0, 0, 1);
  }
}

Deno.test("hasChildExited: sees an exit before it is reaped, and the exit code still arrives", async () => {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["eval", "Deno.stdin.readSync(new Uint8Array(1)); Deno.exit(7)"],
    stdin: "piped",
    stdout: "null",
    stderr: "null",
  }).spawn();
  assertEquals(hasChildExited(child.pid), false);
  await child.stdin.close();

  // Blocking the thread keeps Deno from reaping the child before it is seen.
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30_000;
  while (!hasChildExited(child.pid) && Date.now() < deadline) {
    Atomics.wait(cell, 0, 0, 5);
  }
  assertEquals(hasChildExited(child.pid), true);

  assertEquals((await child.status).code, 7);
  assertEquals(hasChildExited(child.pid), true);
});

function grandchildScript(pidFile: string, prefix = ""): string[] {
  // a group kill can end the sleep first: a bare wait would then exit 0
  return ["-c", `${prefix}sleep 30 & echo $! > '${pidFile}'; wait $!`];
}

for (
  const [label, withLogger] of [["streaming", true], [
    "buffered",
    false,
  ]] as const
) {
  Deno.test({
    name:
      `executeProcess: abort terminates the whole process tree (${label} mode)`,
    ignore: Deno.build.os === "windows",
    fn: () =>
      withIsolatedGroups(() =>
        withPidFile(async (pidFile, readPid) => {
          const controller = new AbortController();
          const run = executeProcess({
            command: "sh",
            args: grandchildScript(pidFile),
            logger: withLogger ? silentLogger : undefined,
            signal: controller.signal,
            terminateProcessTree: true,
          });
          await waitFor(() => pidWritten(readPid), "grandchild pid file");
          controller.abort();

          const err = await assertRejects(() => run);
          assertEquals((err as DOMException).name, "AbortError");
          const grandchild = await readPid();
          await waitFor(
            () => !isProcessAlive(grandchild),
            "grandchild to be terminated",
          );
        })
      ),
  });
}

Deno.test({
  name: "executeProcess: timeout terminates the whole process tree",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        await assertRejects(
          () =>
            executeProcess({
              command: "sh",
              args: grandchildScript(pidFile),
              // Long enough that sh has recorded the pid under load.
              timeoutMs: 2000,
              terminateProcessTree: true,
            }),
          Error,
          "timed out",
        );
        const grandchild = await readPid();
        assert(grandchild > 0, "grandchild should have started");
        await waitFor(
          () => !isProcessAlive(grandchild),
          "grandchild to be terminated",
        );
      })
    ),
});

Deno.test({
  name:
    "executeProcess: a tree that ignores SIGTERM is SIGKILLed after the grace period",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        const controller = new AbortController();
        const run = executeProcess({
          command: "sh",
          // Ignored dispositions survive exec, so sleep ignores SIGTERM too.
          args: grandchildScript(pidFile, "trap '' TERM; "),
          timeoutMs: 60_000,
          signal: controller.signal,
          terminateProcessTree: true,
          killGraceMs: 200,
        });
        await waitFor(() => pidWritten(readPid), "grandchild pid file");
        controller.abort();

        await assertRejects(() => run);
        const grandchild = await readPid();
        await waitFor(
          () => !isProcessAlive(grandchild),
          "grandchild to be SIGKILLed",
        );
      })
    ),
});

Deno.test({
  name:
    "executeProcess: a direct child that ignores SIGTERM is SIGKILLed without tree termination",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withPidFile(async (pidFile, readPid) => {
      const controller = new AbortController();
      const run = executeProcess({
        command: "sh",
        args: grandchildScript(pidFile, "trap '' TERM; "),
        signal: controller.signal,
        killGraceMs: 200,
      });
      await waitFor(() => pidWritten(readPid), "grandchild pid file");
      controller.abort();

      await assertRejects(() => run);
      // only the direct child is signalled, so the grandchild is still running:
      // the run settled through SIGKILL escalation, not by waiting out the
      // sleep
      assert(
        isProcessAlive(await readPid()),
        "grandchild should outlive a direct-child kill",
      );
    }),
});

Deno.test({
  name:
    "executeProcess: a signal aborted before spawn still terminates the tree",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        const controller = new AbortController();
        controller.abort();
        const err = await assertRejects(() =>
          executeProcess({
            command: "sh",
            args: grandchildScript(pidFile),
            signal: controller.signal,
            terminateProcessTree: true,
          })
        );
        assertEquals((err as DOMException).name, "AbortError");
        // The group may be killed before sh backgrounds anything.
        const grandchild = await readPid().catch(() => 0);
        if (grandchild > 0) {
          await waitFor(
            () => !isProcessAlive(grandchild),
            "grandchild to be terminated",
          );
        }
      })
    ),
});

Deno.test({
  name:
    "executeProcess: a command that exits on its own leaves what it backgrounded running",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        const result = await executeProcess({
          command: "sh",
          args: [
            "-c",
            `sleep 30 >/dev/null 2>&1 & echo $! > '${pidFile}'; exit 0`,
          ],
          logger: silentLogger,
          terminateProcessTree: true,
        });
        assertEquals(result.exitCode, 0);

        // The group is no longer tracked, so the exit sweep spares it.
        killLiveProcessGroups();
        assert(
          isProcessAlive(await readPid()),
          "an intentionally backgrounded process should keep running",
        );
      })
    ),
});

for (
  const [label, timeoutMs] of [["timeout", 20_000], [
    "streaming",
    undefined,
  ]] as const
) {
  Deno.test({
    name:
      `executeProcess: an abort after the command exited spares what it backgrounded (${label} mode)`,
    ignore: Deno.build.os === "windows",
    fn: () =>
      withIsolatedGroups(() =>
        withPidFile(async (pidFile, readPid) => {
          const controller = new AbortController();
          const { attachJob, events } = recordingJobs();
          // The backgrounded sleep keeps stdout open, so the executor is
          // still draining pipes after sh exits.
          const run = executeProcess({
            command: "sh",
            args: ["-c", `sleep 30 & echo $! > '${pidFile}'; exit 0`],
            logger: silentLogger,
            signal: controller.signal,
            timeoutMs,
            terminateProcessTree: true,
            attachJob,
          });
          // The pid can be gone before the executor hears of the exit.
          await waitFor(
            () => events.includes("release"),
            "the executor to see sh exit",
          );
          controller.abort();

          await run.catch(() => {});
          assert(
            isProcessAlive(await readPid()),
            "a command that exited on its own must not have its group signalled",
          );
        })
      ),
  });
}

for (
  const [label, timeoutMs] of [["timeout", 20_000], [
    "streaming",
    undefined,
  ]] as const
) {
  Deno.test({
    name:
      `executeProcess: an abort before swamp hears of the exit spares what the command backgrounded (${label} mode)`,
    ignore: Deno.build.os === "windows",
    fn: () =>
      withIsolatedGroups(() =>
        withPidFile(async (pidFile, readPid) => {
          const controller = new AbortController();
          const { attachJob, events } = recordingJobs();
          let commandPid = 0;
          const run = executeProcess({
            command: "sh",
            args: [
              "-c",
              `sleep 30 & echo $! > '${pidFile}'; ${exitOnceLet(pidFile)}`,
            ],
            logger: silentLogger,
            signal: controller.signal,
            timeoutMs,
            terminateProcessTree: true,
            attachJob: (pid) => {
              commandPid = pid;
              return attachJob(pid);
            },
          });
          blockUntilUnheardExit(commandPid, pidFile);
          controller.abort();

          const err = await assertRejects(() => run);
          assertEquals((err as DOMException).name, "AbortError");
          assertEquals(events, ["attach", "release"]);
          assert(
            isProcessAlive(await readPid()),
            "a command that exited on its own must not have its group signalled",
          );
        })
      ),
  });
}

Deno.test({
  name:
    "killLiveProcessGroups: spares the group of a command whose exit swamp has not heard of",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        const sparedFile = `${pidFile}.spared`;
        // Only a process the sweep left alone can answer the SIGTERM below.
        const background =
          `trap 'echo yes > "${sparedFile}"; exit 0' TERM; echo $$ > "${pidFile}"; while :; do sleep 0.05; done`;
        let commandPid = 0;
        try {
          const run = executeProcess({
            command: "sh",
            args: [
              "-c",
              `sh -c "$1" >/dev/null 2>&1 & until [ -s "$2" ]; do sleep 0.01; done; ${
                exitOnceLet(pidFile)
              }`,
              "sh",
              background,
              pidFile,
            ],
            terminateProcessTree: true,
            attachJob: (pid) => {
              commandPid = pid;
              return undefined;
            },
          });
          blockUntilUnheardExit(commandPid, pidFile);

          killLiveProcessGroups();

          assertEquals((await run).exitCode, 0);
          const backgrounded = await readPid();
          Deno.kill(backgrounded, "SIGTERM");
          await waitFor(
            () => !isProcessAlive(backgrounded),
            "the background process to end",
          );
          assertEquals((await Deno.readTextFile(sparedFile)).trim(), "yes");
        } finally {
          await Deno.remove(sparedFile).catch(() => {});
        }
      })
    ),
});

Deno.test({
  name:
    "killLiveProcessGroups: SIGKILLs a member ignoring SIGTERM after its terminated command is gone",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        const controller = new AbortController();
        let commandPid = 0;
        const run = executeProcess({
          command: "sh",
          args: [
            "-c",
            `sh -c "$1" & wait`,
            "sh",
            `trap '' TERM; echo $$ > "${pidFile}"; exec sleep 30`,
          ],
          signal: controller.signal,
          terminateProcessTree: true,
          // Past the waits below, so only the sweep can end the member in time.
          killGraceMs: 25_000,
          attachJob: (pid) => {
            commandPid = pid;
            return undefined;
          },
        });
        const rejected = assertRejects(() => run);
        await waitFor(() => pidWritten(readPid), "grandchild pid file");
        controller.abort();
        await waitFor(() => !isProcessAlive(commandPid), "the command to end");
        const grandchild = await readPid();
        assert(isProcessAlive(grandchild), "the member should ignore SIGTERM");

        killLiveProcessGroups();

        await waitFor(
          () => !isProcessAlive(grandchild),
          "the member to be SIGKILLed",
        );
        await rejected;
      })
    ),
});

Deno.test({
  name: "killLiveProcessGroups: SIGKILLs the groups of commands still running",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        const run = executeProcess({
          command: "sh",
          args: grandchildScript(pidFile),
          terminateProcessTree: true,
        });
        await waitFor(() => pidWritten(readPid), "grandchild pid file");

        killLiveProcessGroups();

        const result = await run;
        assertEquals(result.success, false);
        const grandchild = await readPid();
        await waitFor(
          () => !isProcessAlive(grandchild),
          "grandchild to be SIGKILLed",
        );
      })
    ),
});

Deno.test({
  name:
    "executeProcess: a throwing output callback terminates the still-running tree",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(() =>
      withPidFile(async (pidFile, readPid) => {
        await assertRejects(
          () =>
            executeProcess({
              command: "sh",
              args: [
                "-c",
                `sleep 30 & echo $! > '${pidFile}'; echo ready; wait`,
              ],
              logger: silentLogger,
              onOutput: () => {
                throw new Error("sink failed");
              },
              terminateProcessTree: true,
            }),
          Error,
          "sink failed",
        );
        const grandchild = await readPid();
        await waitFor(
          () => !isProcessAlive(grandchild),
          "grandchild to be terminated",
        );
      })
    ),
});

Deno.test({
  name:
    "executeProcess: abort terminates the whole process tree on Windows (taskkill /T)",
  ignore: Deno.build.os !== "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "swamp-tree-" });
    const pidFile = `${dir}\\grandchild.pid`;
    const script = `${dir}\\grandchild.ts`;
    await Deno.writeTextFile(
      script,
      "Deno.writeTextFileSync(Deno.args[0], String(Deno.pid));\n" +
        "setTimeout(() => {}, 30_000);\n",
    );
    const readPid = async () =>
      Number((await Deno.readTextFile(pidFile)).trim());
    const isRunning = async (pid: number) => {
      const out = await new Deno.Command("tasklist", {
        args: ["/FI", `PID eq ${pid}`, "/NH"],
        stdout: "piped",
        stderr: "null",
      }).output();
      return new TextDecoder().decode(out.stdout).includes(String(pid));
    };
    try {
      const controller = new AbortController();
      const run = executeProcess({
        command: "cmd",
        args: ["/c", Deno.execPath(), "run", "-A", script, pidFile],
        signal: controller.signal,
        terminateProcessTree: true,
      });
      await waitFor(() => pidWritten(readPid), "grandchild pid file");
      controller.abort();

      await assertRejects(() => run);
      const grandchild = await readPid();
      await waitFor(
        async () => !await isRunning(grandchild),
        "grandchild to be terminated",
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

function recordingJobs(): {
  attachJob: (pid: number) => ProcessJob;
  events: string[];
} {
  const events: string[] = [];
  return {
    events,
    attachJob: (pid) => {
      events.push("attach");
      assert(pid > 0);
      return {
        terminate: () => events.push("terminate"),
        release: () => events.push("release"),
      };
    },
  };
}

for (
  const [label, options] of [
    ["timeout", { timeoutMs: 60_000 }],
    ["streaming", { logger: silentLogger }],
    ["buffered", {}],
  ] as const
) {
  Deno.test({
    name:
      `executeProcess (${label}): a command that exits on its own releases its job`,
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const { attachJob, events } = recordingJobs();

      const result = await executeProcess({
        command: "sh",
        args: ["-c", "exit 0"],
        terminateProcessTree: true,
        attachJob,
        ...options,
      });

      assertEquals(result.exitCode, 0);
      assertEquals(events, ["attach", "release"]);
    },
  });

  Deno.test({
    name: `executeProcess (${label}): an aborted command terminates its job`,
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const { attachJob, events } = recordingJobs();
      const controller = new AbortController();
      const run = executeProcess({
        command: "sh",
        args: ["-c", "sleep 30"],
        signal: controller.signal,
        terminateProcessTree: true,
        killGraceMs: 200,
        attachJob,
        ...options,
      });
      await waitFor(() => events.length > 0, "job to be attached");

      controller.abort();

      await assertRejects(() => run);
      assertEquals(events, ["attach", "terminate"]);
    },
  });
}

Deno.test({
  name: "executeProcess: a timed-out command terminates its job",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const { attachJob, events } = recordingJobs();

    await assertRejects(() =>
      executeProcess({
        command: "sh",
        args: ["-c", "sleep 30"],
        timeoutMs: 200,
        terminateProcessTree: true,
        killGraceMs: 200,
        attachJob,
      })
    );

    assertEquals(events, ["attach", "terminate"]);
  },
});

Deno.test({
  name: "executeProcess: attaches no job without tree termination",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const { attachJob, events } = recordingJobs();

    await executeProcess({ command: "sh", args: ["-c", "exit 0"], attachJob });

    assertEquals(events, []);
  },
});

Deno.test({
  name:
    "executeProcess: an aborted command's job is terminated after its tree is killed",
  ignore: Deno.build.os === "windows",
  fn: () =>
    withIsolatedGroups(async () => {
      // On Windows the tree kill walks parent links from the live child, so
      // ending the job first would leave it nothing to walk.
      let childPid = 0;
      let aliveAtTerminate: boolean | undefined;
      const controller = new AbortController();
      const run = executeProcess({
        command: "sh",
        args: ["-c", "sleep 30"],
        signal: controller.signal,
        terminateProcessTree: true,
        // Past the SIGKILL deadline a killed member can still show on Linux.
        killGraceMs: 30_000,
        attachJob: (pid) => {
          childPid = pid;
          return {
            // Probes the group the child leads, as the tree kill does: the
            // child itself can linger as an unreaped zombie.
            terminate: () => {
              aliveAtTerminate = isProcessAlive(-childPid);
            },
            release: () => {},
          };
        },
      });
      await waitFor(() => childPid > 0, "job to be attached");

      controller.abort();

      await assertRejects(() => run);
      assertEquals(aliveAtTerminate, false);
    }),
});

/** a stream of n chunks of one short line each, read without an event-loop turn */
function chunkedLines(n: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i === n) controller.close();
      else controller.enqueue(encoder.encode(`line${i++}\n`));
    },
  });
}

Deno.test("streamLines: a timer set before a long stream fires while it is read (swamp-club#5158)", async () => {
  const total = 100;
  let read = 0;
  let readWhenTimerFired: number | undefined;
  setTimeout(() => {
    readWhenTimerFired = read;
  }, 0);
  await streamLines(chunkedLines(total), () => {
    const until = performance.now() + 1;
    while (performance.now() < until) { /* a line's logging work */ }
    read++;
  });
  assertEquals(read, total);
  assertEquals(
    readWhenTimerFired !== undefined && readWhenTimerFired < total,
    true,
    `the timer fired after ${readWhenTimerFired} of ${total} lines`,
  );
});

Deno.test("streamLines: the next chunk waits for the consumer's backpressure (swamp-club#5158)", async () => {
  let release!: () => void;
  const behind = new Promise<void>((resolve) => release = resolve);
  let pressure: Promise<void> | undefined = behind;
  const lines: string[] = [];
  const reading = streamLines(
    chunkedLines(3),
    (line) => lines.push(line),
    undefined,
    { backpressure: () => pressure },
  );
  await waitFor(() => lines.length === 1, "the first chunk");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(lines, ["line0"], "the second chunk waits");
  pressure = undefined;
  release();
  await reading;
  assertEquals(lines, ["line0", "line1", "line2"]);
});

/** the text of output split into lines, CR dropped from each LF-ended line when normalizing */
function linesTextOf(
  chunks: readonly string[],
  normalizeCrlf: boolean,
): string {
  const lines: string[] = [];
  let open = "";
  for (const chunk of chunks) {
    const parts = (open + chunk).split("\n");
    open = parts.pop()!;
    for (const line of parts) {
      lines.push(
        normalizeCrlf && line.endsWith("\r") ? line.slice(0, -1) : line,
      );
    }
  }
  if (open) lines.push(open);
  return lines.join("\n");
}

Deno.test("streamLines: returns the same text however the output is split into reads (swamp-club#5180)", async () => {
  const piece = fc.constantFrom("a", "bc", "\n", "\r", "\r\n", "é", "😀", "");
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.array(piece, { maxLength: 6 }), { maxLength: 8 }),
      fc.boolean(),
      async (reads, normalizeCrlf) => {
        const texts = reads.map((parts) => parts.join(""));
        const encoder = new TextEncoder();
        // split each read's bytes in two, so a character can cross a read
        const byteReads = texts.flatMap((text) => {
          const bytes = encoder.encode(text);
          const cut = Math.floor(bytes.length / 2);
          return [bytes.slice(0, cut), bytes.slice(cut)];
        });
        let i = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (i === byteReads.length) controller.close();
            else controller.enqueue(byteReads[i++]);
          },
        });
        const got = await streamLines(stream, undefined, undefined, {
          normalizeCrlf,
        });
        assertEquals(got, linesTextOf([texts.join("")], normalizeCrlf));
      },
    ),
    { numRuns: 300 },
  );
});

// the Windows branch keeps the file on disk until it is removed, so an empty
// directory shows the spool was removed on that path
async function withVisibleSpool(
  fn: (spoolStdout: {
    dir: string;
    pastBytes: number;
    os: typeof Deno.build.os;
  }, remaining: () => Promise<string[]>) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-exec-spool-" });
  const dir = join(root, "spool");
  const remaining = async () => {
    const names: string[] = [];
    try {
      for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return names;
  };
  try {
    await fn({ dir, pastBytes: 1024, os: "windows" }, remaining);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const SPOOLED_OUTPUT =
  "head -c 70000 /dev/zero | tr '\\0' a; printf 'é\\r\\nend\\n'";

Deno.test({
  name:
    "executeProcess: stdout past the threshold comes back as a spool holding today's text, and below it as a string",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withVisibleSpool(async (spoolStdout, remaining) => {
      const plain = await executeProcess({
        command: "sh",
        args: ["-c", SPOOLED_OUTPUT],
        normalizeCrlf: true,
      });
      for (const timeoutMs of [undefined, 30_000]) {
        const result = await executeProcess({
          command: "sh",
          args: ["-c", SPOOLED_OUTPUT],
          normalizeCrlf: true,
          timeoutMs,
          spoolStdout,
        });
        assertEquals(result.stdout, "");
        const spool = result.stdoutSpool!;
        assertEquals(readLongText(spool), plain.stdout);
        assertEquals((await remaining()).length, 1);
        await spool[Symbol.asyncDispose]();
        assertEquals(await remaining(), []);
      }
      const small = await executeProcess({
        command: "sh",
        args: ["-c", "echo small"],
        spoolStdout,
      });
      assertEquals(small.stdout, "small");
      assertEquals(small.stdoutSpool, undefined);
    });
  },
});

Deno.test({
  name:
    "executeProcess: a timeout, an abort or a throwing line handler removes the spool before it throws",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withVisibleSpool(async (spoolStdout, remaining) => {
      const run = `${SPOOLED_OUTPUT}; sleep 30`;
      await assertRejects(
        () =>
          executeProcess({
            command: "sh",
            args: ["-c", run],
            timeoutMs: 1500,
            terminateProcessTree: true,
            spoolStdout,
          }),
        Error,
        "timed out",
      );
      assertEquals(await remaining(), []);

      for (const timeoutMs of [undefined, 30_000]) {
        const controller = new AbortController();
        let lines = 0;
        await assertRejects(
          () =>
            executeProcess({
              command: "sh",
              args: ["-c", run],
              timeoutMs,
              signal: controller.signal,
              terminateProcessTree: true,
              logger: {
                info: () => {
                  if (++lines === 2) controller.abort();
                },
                warn: () => {},
              } as unknown as Parameters<typeof executeProcess>[0]["logger"],
              spoolStdout,
            }),
          DOMException,
        );
        assertEquals(await remaining(), []);
      }

      for (const timeoutMs of [undefined, 30_000]) {
        let lines = 0;
        await assertRejects(
          () =>
            executeProcess({
              command: "sh",
              args: ["-c", `${SPOOLED_OUTPUT}; sleep 1; echo late >&2`],
              timeoutMs,
              terminateProcessTree: true,
              logger: {
                info: () => {},
                warn: () => {
                  if (++lines === 1) throw new Error("sink failed");
                },
              } as unknown as Parameters<typeof executeProcess>[0]["logger"],
              spoolStdout,
            }),
          Error,
          "sink failed",
        );
        assertEquals(await remaining(), []);
      }

      // the spooled stream's own handler fails, after the spool was made; with
      // a timeout a reader's failure surfaces once the child exits
      for (const timeoutMs of [undefined, 30_000]) {
        let lines = 0;
        await assertRejects(
          () =>
            executeProcess({
              command: "sh",
              args: ["-c", `${SPOOLED_OUTPUT}; sleep 1`],
              timeoutMs,
              terminateProcessTree: true,
              logger: {
                info: () => {
                  if (++lines === 2) throw new Error("stdout sink failed");
                },
                warn: () => {},
              } as unknown as Parameters<typeof executeProcess>[0]["logger"],
              spoolStdout,
            }),
          Error,
          "stdout sink failed",
        );
        assertEquals(await remaining(), []);
      }
    });
  },
});

Deno.test("streamOutput: a CR ending one read after the spool began is still dropped before the next read's LF", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-spool-crlf-" });
  try {
    const pieces = ["ab\r", "\ncd\r", "\r\n", "e\r\n"].map((p) =>
      new TextEncoder().encode(p)
    );
    const stream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(piece);
          controller.close();
        },
      });
    const plain = await streamLines(stream(), undefined, undefined, {
      normalizeCrlf: true,
    });
    const spooled = await streamOutput(stream(), undefined, undefined, {
      normalizeCrlf: true,
      spool: { dir: join(root, "spool"), pastBytes: 1 },
    });
    assert(typeof spooled !== "string");
    try {
      assertEquals(plain, "ab\ncd\r\ne");
      assertEquals(readLongText(spooled), plain);
    } finally {
      await spooled[Symbol.asyncDispose]();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** a spool file that stores `budget` bytes, then fails as a full disk does */
function fullDiskAfter(budget: number) {
  return async (path: string, options: Deno.OpenOptions) => {
    const file = await Deno.open(path, options);
    const write = file.write.bind(file);
    let left = budget;
    file.write = async (bytes: Uint8Array) => {
      if (left === 0) throw new Error("No space left on device (os error 28)");
      const n = await write(bytes.subarray(0, Math.min(left, bytes.length)));
      left -= n;
      return n;
    };
    return file;
  };
}

const FALLBACK_PIECES = [
  "ab\r",
  "\ncd\r",
  "\r\n",
  "é€\r",
  "\n😀 x\r\n",
  "tail\n",
];

function fallbackStream(): ReadableStream<Uint8Array> {
  return chunkedStream(FALLBACK_PIECES);
}

Deno.test("streamOutput: a spool that cannot be created leaves the output in memory, the same text as without a spool", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-spool-blocked-" });
  try {
    const blocker = join(root, "not-a-dir");
    await Deno.writeTextFile(blocker, "");
    const plain = await streamLines(fallbackStream(), undefined, undefined, {
      normalizeCrlf: true,
    });
    const output = await streamOutput(fallbackStream(), undefined, undefined, {
      normalizeCrlf: true,
      spool: { dir: join(blocker, "spool"), pastBytes: 1 },
    });
    assertEquals(output, plain);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("streamOutput: after a spool fails the output stays in memory without trying another spool", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-spool-once-" });
  try {
    let opens = 0;
    const output = await streamOutput(fallbackStream(), undefined, undefined, {
      normalizeCrlf: true,
      spool: {
        dir: join(root, "spool"),
        pastBytes: 1,
        open: () => {
          opens++;
          return Promise.reject(new Error("Permission denied (os error 13)"));
        },
      },
    });
    assertEquals(typeof output, "string");
    assertEquals(opens, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("streamOutput: a spool write failing at any point, a partial write included, brings the output back into memory unchanged and leaves no spool", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-spool-full-" });
  try {
    const dir = join(root, "spool");
    const plain = await streamLines(fallbackStream(), undefined, undefined, {
      normalizeCrlf: true,
    });
    const total = new TextEncoder().encode(FALLBACK_PIECES.join("")).length;
    for (let budget = 0; budget <= total; budget++) {
      const output = await streamOutput(
        fallbackStream(),
        undefined,
        undefined,
        {
          normalizeCrlf: true,
          spool: {
            dir,
            pastBytes: 1,
            os: "windows",
            open: fullDiskAfter(budget),
          },
        },
      );
      try {
        const text = typeof output === "string" ? output : readLongText(output);
        assertEquals(text, plain, `budget ${budget}`);
      } finally {
        if (typeof output !== "string") await output[Symbol.asyncDispose]();
      }
      const left: string[] = [];
      for await (const entry of Deno.readDir(dir)) left.push(entry.name);
      assertEquals(left, [], `budget ${budget}`);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test({
  name:
    "executeProcess: a spooled stdout too long for one string throws what the whole decode throws and leaves no spool",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withVisibleSpool(async (spoolStdout, remaining) => {
      await assertRejects(
        () =>
          executeProcess({
            command: "sh",
            args: ["-c", SPOOLED_OUTPUT],
            spoolStdout: { ...spoolStdout, maxUnits: 50_000 },
          }),
        TypeError,
        DECODE_TOO_LONG_MESSAGE,
      );
      assertEquals(await remaining(), []);
    });
  },
});

Deno.test({
  name:
    "executeProcess: masks output mask values in live lines and returned text, with and without a timeout",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    for (const timeoutMs of [undefined, 30_000]) {
      const infoLines: string[] = [];
      const warnLines: string[] = [];
      const forwarded: string[] = [];
      const logger = {
        info: (line: string) => infoLines.push(line),
        warn: (line: string) => warnLines.push(line),
      } as unknown as import("@logtape/logtape").Logger;
      const result = await executeProcess({
        command: "sh",
        args: ["-c", "echo P=1.proofpart.sigpart && echo sigpart >&2"],
        logger,
        onOutput: (line) => forwarded.push(line),
        outputMask: OutputMask.of(["proofpart", "sigpart"]),
        timeoutMs,
      });
      assertEquals(infoLines, ["P=1.***.***"]);
      assertEquals(warnLines, ["***"]);
      assertEquals(forwarded, ["P=1.***.***", "***"]);
      assertEquals(result.stdout, "P=1.***.***");
      assertEquals(result.stderr, "***");
    }
  },
});

Deno.test({
  name:
    "executeProcess: a spooled stdout is flagged only when it holds an output mask value",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withVisibleSpool(async (spoolStdout) => {
      const outputMask = OutputMask.of(["proofpart"]);
      for (const [tail, flagged] of [["proofpart", true], ["other", false]]) {
        const result = await executeProcess({
          command: "sh",
          args: ["-c", `head -c 70000 /dev/zero | tr '\\0' a; echo ${tail}`],
          spoolStdout,
          outputMask,
        });
        const spool = result.stdoutSpool!;
        assertEquals(result.stdoutSpoolNeedsMask === true, flagged);
        assertStringIncludes(readLongText(spool), tail as string);
        await spool[Symbol.asyncDispose]();
      }
    });
  },
});
