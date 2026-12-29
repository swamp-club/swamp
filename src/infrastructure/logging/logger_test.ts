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

import { assertEquals, assertStringIncludes } from "@std/assert";
import type { LogRecord } from "@logtape/logtape";
import { join } from "@std/path";
import {
  bufferStartupWarnings,
  createRedactingSink,
  createStderrSink,
  endSystemPipeOutput,
  escapeLogTemplate,
  getRunLogger,
  getSwampLogger,
  getWorkflowRunLogger,
  initializeLogging,
  RELAYED_LOG_CATEGORY,
  setSystemPipeWidth,
} from "./logger.ts";
import { JSON_MODE_WARNING_PROPERTY } from "./json_mode_warning.ts";
import { interactiveFormatter } from "./log_format.ts";
import { runFileSink } from "./run_file_sink.ts";
import { SecretRedactor } from "../../domain/secrets/mod.ts";
import { withConsoleGuard } from "../../domain/models/console_guard.ts";
import { shutdownLogs } from "../tracing/mod.ts";

// Note: LogTape can only be configured once per process.
// These tests are structured to work within that limitation.

Deno.test("initializeLogging and getSwampLogger", async (t) => {
  await t.step("initializeLogging succeeds", async () => {
    await initializeLogging({});
  });

  await t.step("getSwampLogger returns a logger object", () => {
    const logger = getSwampLogger(["test"]);
    assertEquals(typeof logger, "object");
  });

  await t.step("getSwampLogger returns logger with expected methods", () => {
    const logger = getSwampLogger(["test", "methods"]);
    assertEquals(typeof logger.debug, "function");
    assertEquals(typeof logger.info, "function");
    assertEquals(typeof logger.warn, "function");
    assertEquals(typeof logger.error, "function");
  });

  await t.step("getSwampLogger can create multiple loggers", () => {
    const logger1 = getSwampLogger(["logger1"]);
    const logger2 = getSwampLogger(["logger2"]);
    assertEquals(typeof logger1.info, "function");
    assertEquals(typeof logger2.info, "function");
  });
});

Deno.test("getRunLogger", async (t) => {
  await t.step("returns a logger object", () => {
    const logger = getRunLogger("mymodel", "write");
    assertEquals(typeof logger, "object");
  });

  await t.step("returns logger with expected methods", () => {
    const logger = getRunLogger("mymodel", "write");
    assertEquals(typeof logger.debug, "function");
    assertEquals(typeof logger.info, "function");
    assertEquals(typeof logger.warn, "function");
    assertEquals(typeof logger.error, "function");
  });

  await t.step("can create loggers for different models", () => {
    const logger1 = getRunLogger("model-a", "read");
    const logger2 = getRunLogger("model-b", "write");
    assertEquals(typeof logger1.info, "function");
    assertEquals(typeof logger2.info, "function");
  });
});

Deno.test("initializeLogging is idempotent", async () => {
  await initializeLogging({});
  await initializeLogging({ prettyOutput: true });
  await initializeLogging({});

  assertEquals(true, true);
});

Deno.test("initializeLogging accepts prettyOutput option", async () => {
  await initializeLogging({ prettyOutput: true });
  assertEquals(true, true);
});

Deno.test("initializeLogging accepts showProperties option", async () => {
  await initializeLogging({
    prettyOutput: true,
    showProperties: true,
  });
  assertEquals(true, true);
});

Deno.test("initializeLogging accepts logLevel option", async () => {
  await initializeLogging({ logLevel: "warning" });
  assertEquals(true, true);
});

Deno.test("escapeLogTemplate: escapes curly braces for LogTape", async (t) => {
  await t.step("escapes JSON object", () => {
    assertEquals(escapeLogTemplate('{"a":1}'), '{{"a":1}}');
  });

  await t.step("escapes empty object", () => {
    assertEquals(escapeLogTemplate("{}"), "{{}}");
  });

  await t.step("escapes nested braces", () => {
    assertEquals(
      escapeLogTemplate('{"outer":{"inner":true}}'),
      '{{"outer":{{"inner":true}}}}',
    );
  });

  await t.step("leaves a closing brace alone when no brace opens", () => {
    assertEquals(escapeLogTemplate("7 | +};"), "7 | +};");
    assertEquals(escapeLogTemplate("}}"), "}}");
  });

  await t.step("escapes both braces when a closing brace comes first", () => {
    assertEquals(escapeLogTemplate("} else {"), "}} else {{");
  });

  await t.step("leaves arrays unchanged", () => {
    assertEquals(escapeLogTemplate("[1,2]"), "[1,2]");
  });

  await t.step("leaves plain strings unchanged", () => {
    assertEquals(escapeLogTemplate("plain line"), "plain line");
  });

  await t.step("leaves empty string unchanged", () => {
    assertEquals(escapeLogTemplate(""), "");
  });

  await t.step("handles mixed content", () => {
    assertEquals(
      escapeLogTemplate('tags: {} inputs: {"key":"val"}'),
      'tags: {{}} inputs: {{"key":"val"}}',
    );
  });
});

Deno.test("getWorkflowRunLogger", async (t) => {
  await t.step("returns a logger with workflow name only", () => {
    const logger = getWorkflowRunLogger("deploy-stack");
    assertEquals(typeof logger, "object");
    assertEquals(typeof logger.info, "function");
    assertEquals(typeof logger.error, "function");
  });

  await t.step("returns a logger with workflow and job name", () => {
    const logger = getWorkflowRunLogger("deploy-stack", "provision");
    assertEquals(typeof logger, "object");
    assertEquals(typeof logger.info, "function");
  });

  await t.step("returns a logger with workflow, job, and step name", () => {
    const logger = getWorkflowRunLogger(
      "deploy-stack",
      "provision",
      "create-server",
    );
    assertEquals(typeof logger, "object");
    assertEquals(typeof logger.info, "function");
  });

  await t.step("can create loggers for different workflows", () => {
    const logger1 = getWorkflowRunLogger("workflow-a");
    const logger2 = getWorkflowRunLogger("workflow-b", "job-1");
    assertEquals(typeof logger1.info, "function");
    assertEquals(typeof logger2.info, "function");
  });
});

function captureConsoleSink(): { lines: string[]; restore: () => void } {
  const original = {
    debug: console.debug,
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const lines: string[] = [];
  const capture = (...args: unknown[]) => {
    lines.push(
      args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(
        " ",
      ),
    );
  };
  console.debug = capture;
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  console.error = capture;
  return {
    lines,
    restore: () => {
      console.debug = original.debug;
      console.log = original.log;
      console.info = original.info;
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

Deno.test("initializeLogging: json mode keeps run category records off the console", async () => {
  const capture = captureConsoleSink();
  try {
    await initializeLogging({
      jsonMode: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getRunLogger("json-sink-test", "greet")
      .info`model run record must not print`;
    getWorkflowRunLogger("json-sink-wf")
      .info`workflow run record must not print`;

    assertEquals(
      capture.lines.filter((line) => line.includes("must not print")),
      [],
    );
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: json mode with forceLog still emits nothing to the console", async () => {
  const capture = captureConsoleSink();
  try {
    await initializeLogging({
      jsonMode: true,
      forceLog: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getRunLogger("json-forcelog-test", "greet")
      .info`json forceLog record must not print`;
    getWorkflowRunLogger("json-forcelog-wf")
      .info`json forceLog workflow record must not print`;

    assertEquals(
      capture.lines.filter((line) => line.includes("must not print")),
      [],
    );
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: log mode with forceLog lets run categories inherit the console sink", async () => {
  const capture = captureConsoleSink();
  try {
    await initializeLogging({
      jsonMode: false,
      forceLog: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getRunLogger("forcelog-test", "greet").info`model run record does print`;
    getWorkflowRunLogger("forcelog-wf")
      .info`workflow run record does print`;

    const matches = capture.lines.filter((line) => line.includes("does print"));
    assertEquals(matches.length, 2);
    assertStringIncludes(matches[0], "model run record does print");
    assertStringIncludes(matches[1], "workflow run record does print");
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: default log mode severs run category console inheritance", async () => {
  const capture = captureConsoleSink();
  try {
    await initializeLogging({
      jsonMode: false,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getRunLogger("plain-log-test", "greet")
      .info`plain run record must not print`;
    getWorkflowRunLogger("plain-log-wf")
      .info`plain workflow record must not print`;
    getSwampLogger(["plain-log-general"]).info`general record does print`;

    assertEquals(
      capture.lines.filter((line) => line.includes("must not print")),
      [],
    );
    const general = capture.lines.filter((line) =>
      line.includes("general record does print")
    );
    assertEquals(general.length, 1);
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: quiet mode keeps run file sink at info level", async () => {
  const dir = await Deno.makeTempDir({ prefix: "logger-quiet-test-" });
  try {
    const logPath = join(dir, "run.log");
    const handle = await runFileSink.register(
      ["model", "method", "run", "quiet-test"],
      logPath,
    );
    try {
      await initializeLogging({
        logLevel: "error",
        quiet: true,
        _reset: true,
      });

      const logger = getRunLogger("quiet-test", "greet");
      logger.info`Extension says hello`;

      const content = await Deno.readTextFile(logPath);
      assertStringIncludes(content, "Extension says hello");
    } finally {
      runFileSink.unregister(handle);
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

/**
 * captures stdout and stderr separately; console methods are stubbed by level
 * and the stderr sink writes via Deno.stderr.writeSync, so a partial stub would
 * pass without the routing working
 */
function captureStreams() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const original = {
    debug: console.debug,
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    writeSync: Deno.stderr.writeSync,
  };
  const toStdout = (...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  };
  const toStderr = (...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  };
  console.debug = toStdout;
  console.log = toStdout;
  console.info = toStdout;
  console.warn = toStderr;
  console.error = toStderr;
  Deno.stderr.writeSync = (bytes: Uint8Array) => {
    stderr.push(new TextDecoder().decode(bytes));
    return bytes.length;
  };
  return {
    stdout,
    stderr,
    restore: () => {
      console.debug = original.debug;
      console.log = original.log;
      console.info = original.info;
      console.warn = original.warn;
      console.error = original.error;
      Deno.stderr.writeSync = original.writeSync;
    },
  };
}

Deno.test("initializeLogging: stderrOnly keeps records off stdout in pretty mode", async () => {
  const capture = captureStreams();
  try {
    await initializeLogging({
      prettyOutput: true,
      stderrOnly: true,
      logLevel: "debug",
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getSwampLogger(["invite", "link"]).debug`dbg-2254`;
    getSwampLogger(["invite", "link"]).info`inf-2254`;

    // prettyOutput depends on stdin being a tty, so piping stdout from a
    // terminal still takes the pretty sink; routing only the console sink would
    // corrupt the pipe
    assertEquals(capture.stdout, []);
    assertStringIncludes(
      capture.stderr.join(""),
      "dbg-2254",
    );
    assertStringIncludes(
      capture.stderr.join(""),
      "inf-2254",
    );
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: pretty mode without stderrOnly still writes to stdout", async () => {
  const capture = captureStreams();
  try {
    await initializeLogging({
      prettyOutput: true,
      logLevel: "debug",
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getSwampLogger(["version"]).info`stdout-2254`;

    assertStringIncludes(
      capture.stdout.join(""),
      "stdout-2254",
    );
    assertEquals(capture.stderr, []);
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: pretty mode writes gutter lines, system pipe lines while a pipe display is on screen, then gutter lines again", async () => {
  const capture = captureStreams();
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  try {
    await initializeLogging({
      prettyOutput: true,
      logLevel: "info",
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    const logger = getSwampLogger(["model", "loader"]);
    logger.warn`Using discovered deno config for ${"a.ts"}: ${"/x/deno.json"}`;
    setSystemPipeWidth(10);
    logger.warn`second ${"b.ts"}`;
    endSystemPipeOutput();
    logger.warn`third ${"c.ts"}`;

    assertEquals(capture.stderr.map((line) => line.replace(ansi, "")), [
      "    Warning   Using discovered deno config for a.ts: /x/deno.json",
      "     system │ Warning second b.ts",
      "    Warning   third c.ts",
    ]);
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: stderrOnly writes one newline per record, not two", async () => {
  for (const prettyOutput of [false, true]) {
    const capture = captureStreams();
    try {
      await initializeLogging({
        prettyOutput,
        stderrOnly: true,
        noColor: true,
        logLevel: "debug",
        _reset: true,
        _logsConfig: { exporterKind: "none" },
      });

      getSwampLogger(["dispatch"]).info`newline check`;

      // asserts exact bytes: the sink must add no newline to formatter output
      // that already ends with one, which a substring check cannot see
      assertEquals(capture.stderr.length, 1);
      const written = capture.stderr[0];
      assertEquals(written.endsWith("\n"), true);
      assertEquals(written.endsWith("\n\n"), false);
    } finally {
      capture.restore();
    }
  }
});

function recordHolding(value: string) {
  return {
    category: ["runner"],
    level: "info" as const,
    message: ["value ", value, ""],
    rawMessage: "value {v}",
    timestamp: Date.now(),
    properties: { v: value },
  };
}

Deno.test("createStderrSink: hands its writer the line with every active redactor's secrets masked (swamp-club#3526)", () => {
  const secrets = [
    "plain-secret-3526",
    'quo"ted-secret-3526',
    "back\\slash-secret-3526",
    'quo"ted\\secret-3526',
    'quo"ted\nsecret-3526',
  ];
  const redactor = new SecretRedactor();
  for (const secret of secrets) redactor.addSecret(secret);
  const handle = runFileSink.registerRedactor(redactor);
  const written: string[] = [];
  const sink = createStderrSink(undefined, (text) => written.push(text));
  try {
    for (const secret of secrets) sink(recordHolding(secret));
    sink(recordHolding("no secret here"));

    assertEquals(written.filter((line) => line.includes("secret-3526")), []);
    assertEquals(
      written.filter((line) => line.includes("***")).length,
      secrets.length,
    );
    assertStringIncludes(written[secrets.length], "no secret here");
    assertEquals(written[secrets.length].endsWith("\n"), true);
  } finally {
    runFileSink.unregisterRedactor(handle);
  }
});

Deno.test("createStderrSink: writes the line as it is when no redactor is active", () => {
  const written: string[] = [];
  const sink = createStderrSink(undefined, (text) => written.push(text));
  sink(recordHolding("plain-secret-3526"));
  assertEquals(written.length, 1);
  assertStringIncludes(written[0], "plain-secret-3526");
});

Deno.test("createStderrSink: masks structured secrets before the interactive formatter lays them out and leaves the record intact", () => {
  const secret = `START-${"word ".repeat(60)}\n${"line\n".repeat(20)}-END`;
  const redactor = new SecretRedactor();
  redactor.addSecret(secret);
  const handle = runFileSink.registerRedactor(redactor);
  const value = { token: secret, nested: { error: new Error(secret) } };
  const record = {
    ...recordHolding(secret),
    message: ["value ", value, ""],
    properties: { v: value },
  };
  const written: string[] = [];
  const sink = createStderrSink(
    interactiveFormatter({
      showCategory: true,
      showProperties: true,
      getPipeWidth: () => undefined,
    }),
    (text) => written.push(text),
  );
  try {
    sink(record);
    const output = written.join("");
    assertEquals(output.includes("START-"), false, output);
    assertEquals(output.includes("-END"), false, output);
    assertStringIncludes(output, "***");
    assertEquals(record.message[1], value);
    assertEquals(record.properties.v.token, secret);
    assertEquals(record.properties.v.nested.error.message, secret);
  } finally {
    runFileSink.unregisterRedactor(handle);
  }
});

Deno.test("initializeLogging: stderrOnly masks an active redactor's secrets under both formatters", async () => {
  // Mixed quotes, backslashes and newlines are scrubbed before inspection;
  // inspection also has its own escaping, distinct from JSON's.
  const secrets = [
    "dispatch-secret-3526",
    'quo"ted-secret-3526',
    "back\\slash-secret-3526",
    'quo"ted\\secret-3526',
    'quo"ted\nsecret-3526',
  ];
  for (const prettyOutput of [false, true]) {
    const capture = captureStreams();
    const redactor = new SecretRedactor();
    for (const secret of secrets) redactor.addSecret(secret);
    const handle = runFileSink.registerRedactor(redactor);
    try {
      await initializeLogging({
        prettyOutput,
        stderrOnly: true,
        noColor: true,
        logLevel: "debug",
        _reset: true,
        _logsConfig: { exporterKind: "none" },
      });

      for (const secret of secrets) {
        getSwampLogger(["runner"]).info("holds {v}", { v: secret });
      }

      const output = capture.stderr.join("");
      assertEquals(output.includes("secret-3526"), false, output);
      assertEquals(output.split("***").length - 1, secrets.length, output);
    } finally {
      runFileSink.unregisterRedactor(handle);
      capture.restore();
    }
  }
});

Deno.test("createRedactingSink: hands the inner sink a record with every active redactor's secrets masked and leaves the original intact", () => {
  const secret = `stdout-secret-${crypto.randomUUID()}`;
  const redactor = new SecretRedactor();
  redactor.addSecret(secret);
  const handle = runFileSink.registerRedactor(redactor);
  const value = { token: secret };
  const record = {
    ...recordHolding(secret),
    message: ["value ", value, ""],
    properties: { v: value, s: secret },
  };
  const received: LogRecord[] = [];
  try {
    createRedactingSink((r) => received.push(r))(record);
    const seen = JSON.stringify(received);
    assertEquals(seen.includes(secret), false, seen);
    assertStringIncludes(seen, "***");
    assertEquals(record.message[1], value);
    assertEquals(record.properties.s, secret);
  } finally {
    runFileSink.unregisterRedactor(handle);
  }
});

Deno.test("createRedactingSink: passes the record through unchanged when no redactor is active", () => {
  const record = recordHolding("plain-value");
  const received: LogRecord[] = [];
  createRedactingSink((r) => received.push(r))(record);
  assertEquals(received.length, 1);
  assertEquals(received[0] === record, true);
});

Deno.test("initializeLogging: under --log the stdout console sinks mask an active redactor's secrets in run log lines under both formatters", async () => {
  const secrets = [
    `run-secret-${crypto.randomUUID()}`,
    `quo"ted\\run-secret-${crypto.randomUUID()}`,
  ];
  for (const prettyOutput of [false, true]) {
    const capture = captureStreams();
    const redactor = new SecretRedactor();
    for (const secret of secrets) redactor.addSecret(secret);
    const handle = runFileSink.registerRedactor(redactor);
    try {
      await initializeLogging({
        prettyOutput,
        forceLog: true,
        noColor: true,
        _reset: true,
        _logsConfig: { exporterKind: "none" },
      });

      for (const secret of secrets) {
        getRunLogger("demo", "show").info`logger: ${secret}`;
      }

      const output = capture.stdout.join("\n");
      assertEquals(output.includes("run-secret-"), false, output);
      assertEquals(output.split("***").length - 1, secrets.length, output);
    } finally {
      runFileSink.unregisterRedactor(handle);
      capture.restore();
    }
  }
});

Deno.test("initializeLogging: json mode with jsonLogLines writes records to stdout as JSON lines", async () => {
  const capture = captureStreams();
  try {
    await initializeLogging({
      jsonMode: true,
      jsonLogLines: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });

    getSwampLogger(["serve", "host", "supervisor"])
      .warn("Serve {serve} was refused: {reason}", {
        serve: "workspace:edge",
        reason: "auth mode none",
      });
    getSwampLogger(["serve", "host"]).debug`below the level`;

    assertEquals(capture.stderr, []);
    assertEquals(capture.stdout.length, 1);
    const line = JSON.parse(capture.stdout[0]);
    assertEquals(line.status, "log");
    assertEquals(line.level, "warning");
    assertEquals(line.category, "serve.host.supervisor");
    assertEquals(
      line.message,
      'Serve "workspace:edge" was refused: "auth mode none"',
    );
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: json mode without jsonLogLines still drops records below fatal", async () => {
  const capture = captureStreams();
  try {
    await initializeLogging({
      jsonMode: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });
    getSwampLogger(["serve", "host"]).warn`dropped-warning`;
    assertEquals(capture.stdout, []);
    assertEquals(capture.stderr, []);
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: jsonLogLines keeps records on stdout and out of a running method's logs, secrets masked", async () => {
  const capture = captureStreams();
  const redactor = new SecretRedactor();
  redactor.addSecret("line-secret-5297");
  const handle = runFileSink.registerRedactor(redactor);
  const logs: string[] = [];
  try {
    await initializeLogging({
      jsonMode: true,
      jsonLogLines: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });
    await withConsoleGuard(
      () => {
        getSwampLogger(["serve"]).warn("token {token}", {
          token: "line-secret-5297",
        });
      },
      logs,
      { jsonMode: true },
    );
    assertEquals(logs, []);
    assertEquals(capture.stderr, []);
    assertEquals(
      capture.stdout.map((line) => JSON.parse(line).message),
      ['token "***"'],
    );
  } finally {
    runFileSink.unregisterRedactor(handle);
    capture.restore();
  }
});

Deno.test("initializeLogging: jsonLogLines with no reader on stdout drops the record", async () => {
  const capture = captureStreams();
  try {
    await initializeLogging({
      jsonMode: true,
      jsonLogLines: true,
      _reset: true,
      _logsConfig: { exporterKind: "none" },
    });
    console.log = () => {
      throw new Deno.errors.BrokenPipe("Broken pipe (os error 32)");
    };
    getSwampLogger(["serve"]).warn`nobody reads this`;
    assertEquals(capture.stderr, []);
  } finally {
    capture.restore();
  }
});

Deno.test("initializeLogging: a relayed record reaches the local sink and is not exported again", async () => {
  for (const jsonMode of [false, true]) {
    const capture = captureStreams();
    try {
      await initializeLogging({
        jsonMode,
        jsonLogLines: true,
        _reset: true,
        _logsConfig: { exporterKind: "console", useBatch: false },
      });
      getSwampLogger(RELAYED_LOG_CATEGORY).info`relayed-5297`;
      getSwampLogger(["serve", "host", "child"]).info`exported-5297`;
      await shutdownLogs();

      const out = capture.stdout.join("\n");
      const exported = capture.stderr.join("\n");
      assertStringIncludes(out, "relayed-5297");
      assertStringIncludes(out, "exported-5297");
      assertStringIncludes(exported, "exported-5297");
      assertEquals(exported.includes("relayed-5297"), false, exported);
    } finally {
      await shutdownLogs();
      capture.restore();
    }
  }
});

Deno.test("initializeLogging: json mode writes only a warning marked for it, to stderr, secrets masked", async () => {
  const redactor = new SecretRedactor();
  redactor.addSecret("warning-secret-6502");
  for (const quiet of [false, true]) {
    const capture = captureStreams();
    const handle = runFileSink.registerRedactor(redactor);
    try {
      await initializeLogging({
        jsonMode: true,
        quiet,
        _reset: true,
        _logsConfig: { exporterKind: "none" },
      });
      const logger = getSwampLogger(["swamp", "model", "loader"]);
      logger.warn`dropped-warning`;
      logger.with({
        [JSON_MODE_WARNING_PROPERTY]: "/repo/a\n.ts: kept warning-secret-6502",
      }).warn`a multi-line log message`;
      assertEquals(capture.stdout, []);
      assertEquals(
        capture.stderr,
        quiet ? [] : ["swamp-warning: /repo/a .ts: kept ***\n"],
      );
    } finally {
      runFileSink.unregisterRedactor(handle);
      capture.restore();
    }
  }
});

Deno.test("initializeLogging: json mode replays a marked warning logged before startup", async () => {
  const capture = captureStreams();
  try {
    await bufferStartupWarnings({ _reset: true });
    const logger = getSwampLogger(["swamp", "model", "loader"]);
    logger.warn`dropped-warning`;
    logger.with({ [JSON_MODE_WARNING_PROPERTY]: "/repo/a.ts: kept" })
      .warn`marked`;
    await initializeLogging({
      jsonMode: true,
      _logsConfig: { exporterKind: "none" },
    });
    assertEquals(capture.stdout, []);
    assertEquals(capture.stderr, ["swamp-warning: /repo/a.ts: kept\n"]);
  } finally {
    capture.restore();
  }
});
