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

import { assertEquals, assertThrows } from "@std/assert";
import { consumeStream } from "../../libswamp/stream.ts";
import type { ExtensionListEvent } from "../../libswamp/extensions/list.ts";
import { createExtensionListRenderer } from "./extension_list.ts";
import { UserError } from "../../domain/errors.ts";

async function* toStream(
  events: ExtensionListEvent[],
): AsyncGenerator<ExtensionListEvent> {
  for (const event of events) {
    yield event;
  }
}

Deno.test("JsonExtensionListRenderer - completed outputs JSON", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createExtensionListRenderer("json");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              {
                name: "@ns/ext",
                version: "1.0.0",
                pulledAt: "2026-01-01",
                files: [],
              },
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.extensions.length, 1);
    assertEquals(parsed.extensions[0].name, "@ns/ext");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("ExtensionListRenderer - error throws UserError", () => {
  const renderer = createExtensionListRenderer("log");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "test", message: "boom" },
      }),
    UserError,
    "boom",
  );
});

Deno.test("JsonExtensionListRenderer - emits enrichment fields when present", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createExtensionListRenderer("json");
    await renderer.handlers().completed({
      kind: "completed",
      data: {
        extensions: [
          {
            name: "@ns/ext",
            version: "2026.01.01.1",
            pulledAt: "2026-01-01",
            files: [],
            latestVersion: "2026.02.01.1",
            updateStatus: "update_available",
          },
          {
            name: "@ns/offline",
            version: "2026.01.01.1",
            pulledAt: "2026-01-01",
            files: [],
            latestVersion: null,
            updateStatus: "unknown_offline",
          },
        ],
      },
    });
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.extensions[0].latestVersion, "2026.02.01.1");
    assertEquals(parsed.extensions[0].updateStatus, "update_available");
    assertEquals(parsed.extensions[1].latestVersion, null);
    assertEquals(parsed.extensions[1].updateStatus, "unknown_offline");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonExtensionListRenderer - omits enrichment fields when absent", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createExtensionListRenderer("json");
    await renderer.handlers().completed({
      kind: "completed",
      data: {
        extensions: [
          {
            name: "@ns/ext",
            version: "2026.01.01.1",
            pulledAt: "2026-01-01",
            files: [],
          },
        ],
      },
    });
    const parsed = JSON.parse(logs[0]);
    assertEquals(
      "latestVersion" in parsed.extensions[0],
      false,
      "latestVersion should not appear when enrichment was not run",
    );
    assertEquals(
      "updateStatus" in parsed.extensions[0],
      false,
      "updateStatus should not appear when enrichment was not run",
    );
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogExtensionListRenderer - flags an on-disk version that differs from the pin", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              {
                name: "@swamp/s3-datastore",
                version: "2026.08.27.1",
                pulledAt: "2026-01-01",
                files: [],
                onDiskVersion: "2026.09.01.1",
              },
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const row = lines.find((l) => l.includes("(pulled 2026-01-01)")) ?? "";
  assertEquals(row.includes("(on disk 2026.09.01.1)"), true, row);
  assertEquals(row.includes("(auto-resolved)"), false, row);
  assertEquals(
    lines.some((l) => l.includes("Auto-resolved extensions")),
    false,
    lines.join("\n"),
  );
  const remedy = lines.find((l) => l.includes("on disk, not the pinned")) ??
    "";
  assertEquals(
    remedy.includes(
      "swamp extension pull @swamp/s3-datastore@2026.08.27.1 --force",
    ),
    true,
    remedy,
  );
  assertEquals(
    remedy.includes("is 2026.09.01.1 on disk, not the pinned 2026.08.27.1;"),
    true,
    remedy,
  );
});

Deno.test("LogExtensionListRenderer - an auto-resolved skew remedy deletes what it installed instead of pulling", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              {
                name: "@swamp/aws/ec2",
                version: "2026.08.27.1",
                pulledAt: "2026-01-01",
                files: [],
                onDiskVersion: "2026.09.01.1",
                autoResolved: true,
                removeToReinstall: [
                  ".swamp/config/pulled-extensions/@swamp/aws/ec2",
                  ".swamp/pulled-extensions/skills/ec2",
                ],
              },
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const row = lines.find((l) => l.includes("(pulled 2026-01-01)")) ?? "";
  assertEquals(row.includes("(auto-resolved)"), true, row);
  const remedy = lines.find((l) => l.includes("on disk, not the pinned")) ??
    "";
  assertEquals(
    remedy.includes(
      "delete .swamp/config/pulled-extensions/@swamp/aws/ec2, " +
        ".swamp/pulled-extensions/skills/ec2 and it is reinstalled at 2026.08.27.1 on next use.",
    ),
    true,
    remedy,
  );
  assertEquals(remedy.includes("extension pull"), false, remedy);
  assertEquals(
    lines.filter((l) =>
      l.includes("Auto-resolved extensions are recorded in this checkout only")
    )
      .length,
    1,
    lines.join("\n"),
  );
});

Deno.test("LogExtensionListRenderer - tags the published channel, and the followed one where it differs", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  const entry = (name: string, extra: object) => ({
    name,
    version: "2026.10.01.1",
    pulledAt: "2026-01-01",
    files: [],
    ...extra,
  });
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              entry("@ns/exact-beta", { publishedChannel: "beta" }),
              entry("@ns/on-beta", {
                channel: "beta",
                publishedChannel: "beta",
              }),
              entry("@ns/old-entry", { channel: "rc" }),
              entry("@ns/plain", { publishedChannel: "stable" }),
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const row = (name: string) => lines.find((l) => l.includes(name)) ?? "";
  assertEquals(
    row("@ns/exact-beta").includes("  2026.10.01.1 [beta, following stable]"),
    true,
    row("@ns/exact-beta"),
  );
  assertEquals(row("@ns/on-beta").includes("  2026.10.01.1 [beta]"), true);
  assertEquals(row("@ns/old-entry").includes("  2026.10.01.1 [rc]"), true);
  assertEquals(
    row("@ns/plain").includes("2026.10.01.1 ["),
    false,
    row("@ns/plain"),
  );
});

Deno.test("LogExtensionListRenderer - marks a pinned extension missing from disk and names install", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              {
                name: "@example/absent",
                version: "1.0.0",
                pulledAt: "2026-01-01",
                files: [],
                missing: "absent",
                missingFiles: [],
              },
              {
                name: "@example/truncated",
                version: "1.0.0",
                pulledAt: "2026-01-02",
                files: [],
                missing: "truncated",
                missingFiles: [],
              },
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const absent = lines.find((l) => l.includes("(pulled 2026-01-01)")) ?? "";
  assertEquals(absent.includes("(absent on disk)"), true, absent);
  const truncated = lines.find((l) => l.includes("(pulled 2026-01-02)")) ??
    "";
  assertEquals(truncated.includes("(truncated on disk)"), true, truncated);
  assertEquals(
    lines.some((l) => l.includes("Run 'swamp extension install'")),
    true,
    lines.join("\n"),
  );
});

Deno.test("LogExtensionListRenderer - an entry installed on next use gets no install footer", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              {
                name: "@example/later",
                version: "1.0.0",
                pulledAt: "2026-01-01",
                files: [],
                missing: "absent",
                missingFiles: [],
                installsOnNextUse: true,
              },
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const row = lines.find((l) => l.includes("(pulled 2026-01-01)")) ?? "";
  assertEquals(
    row.includes(
      "(absent on disk, installed when one of its behavior types is next needed)",
    ),
    true,
    row,
  );
  assertEquals(
    lines.some((l) => l.includes("Run 'swamp extension install'")),
    false,
    lines.join("\n"),
  );
});

Deno.test("LogExtensionListRenderer - pads the version and latest columns to the widest version, with no prefix", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await renderer.handlers().completed({
      kind: "completed",
      data: {
        extensions: [
          {
            name: "@ns/short",
            version: "2026.10.01.1",
            pulledAt: "2026-01-01",
            files: [],
            latestVersion: "2026.10.01.12",
            updateStatus: "update_available",
          },
          {
            name: "@ns/longer",
            version: "2026.10.01.12",
            pulledAt: "2026-01-02",
            files: [],
            latestVersion: null,
            updateStatus: "up_to_date",
          },
        ],
      },
    });
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const row = (name: string) => lines.find((l) => l.includes(name)) ?? "";
  assertEquals(
    row("@ns/short").includes(
      `"@ns/short   2026.10.01.1   2026.10.01.12  (update available)  (pulled 2026-01-01)"`,
    ),
    true,
    row("@ns/short"),
  );
  assertEquals(
    row("@ns/longer").includes(
      `"@ns/longer  2026.10.01.12  —              (pulled 2026-01-02)"`,
    ),
    true,
    row("@ns/longer"),
  );
});

Deno.test("LogExtensionListRenderer - a repo-trusted auto-resolved row names the share pull, warning about local edits", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [
              {
                name: "@swamp/aws",
                version: "2026.08.27.1",
                pulledAt: "2026-01-01",
                files: [],
                autoResolved: true,
                trust: "repo",
                localEdits: true,
              },
              {
                name: "@acme/tool",
                version: "1",
                pulledAt: "2026-01-01",
                files: [],
                autoResolved: true,
                trust: "login",
              },
            ],
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const share = lines.filter((l) => l.includes("To share"));
  assertEquals(share.length, 1, lines.join("\n"));
  assertEquals(
    share[0].includes(
      "swamp extension pull @swamp/aws@2026.08.27.1 --force (this overwrites local edits to its files)",
    ),
    true,
    share[0],
  );
});

Deno.test("LogExtensionListRenderer - shows packages, completeness and the repository's own code, escaped", async () => {
  const { initializeLogging } = await import(
    "../../infrastructure/logging/logger.ts"
  );
  await initializeLogging({
    _reset: true,
    logLevel: "info",
    _logsConfig: { exporterKind: "none" },
  });
  const lines: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn };
  const capture = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  try {
    const renderer = createExtensionListRenderer("log");
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [{
              name: "@ns/ext",
              version: "1.0.0",
              pulledAt: "2026-01-01",
              files: [],
              packages: {
                packages: [
                  {
                    registry: "npm",
                    name: "lodash",
                    version: "4.17.21",
                    direct: true,
                  },
                ],
                otherCode: ["https://example.com/\u001b[31mx/"],
                apps: [],
                completeness: "bundle-missing",
                unrecognised: 0,
                unversioned: [],
              },
            }],
            local: {
              packages: [
                {
                  registry: "jsr",
                  name: "@std/path",
                  version: "1.1.4",
                  direct: true,
                },
              ],
              otherCode: [],
              apps: [],
              completeness: "complete",
              unrecognised: 0,
              unversioned: [],
            },
          },
        },
      ]),
      renderer.handlers(),
    );
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
  }
  const all = lines.join("\n");
  assertEquals(
    all.includes(
      "packages: 1 (1 direct) [incomplete: a built bundle is missing]",
    ),
    true,
    all,
  );
  assertEquals(all.includes("lodash"), true, all);
  assertEquals(all.includes("\u001b[31mx"), false, all);
  assertEquals(all.includes("The repository's own extension code"), true, all);
  assertEquals(all.includes("@std/path"), true, all);
});

Deno.test("JsonExtensionListRenderer - carries packages and local as the contract", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  const inventory = {
    packages: [{
      registry: "npm" as const,
      name: "lodash",
      version: "4.17.21",
      direct: false,
    }],
    otherCode: [],
    apps: [],
    completeness: "complete" as const,
    unrecognised: 0,
    unversioned: [],
  };
  try {
    await consumeStream(
      toStream([
        { kind: "resolving" },
        {
          kind: "completed",
          data: {
            extensions: [{
              name: "@ns/ext",
              version: "1.0.0",
              pulledAt: "2026-01-01",
              files: [],
              packages: inventory,
            }],
            local: inventory,
          },
        },
      ]),
      createExtensionListRenderer("json").handlers(),
    );
  } finally {
    console.log = originalLog;
  }
  const parsed = JSON.parse(logs[0]);
  assertEquals(parsed.extensions[0].packages, inventory);
  assertEquals(parsed.local, inventory);
});
