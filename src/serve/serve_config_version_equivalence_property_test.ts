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
import { configure, type LogRecord } from "@logtape/logtape";
import { stringify as stringifyYaml } from "@std/yaml";
import { join } from "@std/path";
import fc from "fast-check";
import { initializeLogging } from "../infrastructure/logging/logger.ts";
import { loadServeConfig, mergeServeOptions } from "./serve_config.ts";

await initializeLogging({});

// version 1 files, valid and invalid, covering every key set the loader knows
const FIXTURES: string[] = [
  "",
  "port: 9090\n",
  "version: 1\nport: 9090\n",
  "version: 1\nfederation:\n  role: hub\n",
  "federation:\n  hub: https://hub.example\n  bogus: 1\n",
  "prot: 1\nauth:\n  mod: none\ntls:\n  cert: x\n",
  "auth:\n  mode: token\n  admins: [alice]\n  extra: true\n",
  "token-secrets:\n  vault: v\n  key: k\n  extra: 1\n",
  "audit:\n  storez: []\n  hmac:\n    vault: v\n    key: k\n    enable: true\n",
  "audit:\n  sinks:\n    - type: webhook\n      url: https://a.example\n      ur1: x\n    - type: syslog\n      host: h\n      prot: 1\n",
  "triggers:\n  nightly:\n    schedule: '0 0 * * *'\n    catchup: skip\n",
  "webhooks:\n  - route: /a\n    workflow: w\n    secret: s\n    shceme: github\n",
  "audit:\n  stores:\n    - target: t\n      retension: 1\n      retention:\n        days: 7\n        dayz: 1\n",
  "audit:\n  policy:\n    rule: []\n    rules:\n      - level: request\n        catgory: auth\n  wal:\n    max_size: 1GB\n",
  "audit:\n  alerts:\n    - name: a\n      thresold: 1\n      match:\n        outcom: failure\n      threshold:\n        count: 1\n        window-seconds: 60\n        window: 1\n      action:\n        type: log\n        ulr: x\n",
  "audit:\n  sinks:\n    - type: webhook\n      url: https://a.example\n      auth:\n        type: bearer\n        tokne: t\n      batch:\n        interval: 100\n      retry:\n        max-attempt: 3\n      filter:\n        tiers: all\n    - type: syslog\n      host: h\n      port: 514\n      filter:\n        outcome: [failure]\n",
  "triggers:\n  nightly:\n    inputs:\n      anything: 1\n",
  "port: not-a-number\n",
  "host: 0.0.0.0\nschedule: false\ndashboard: true\nremote-only: true\n",
  "- a list\n",
  "token-gc-grace-period: 0\n",
];

interface Outcome {
  result?: unknown;
  error?: string;
  warnings: string[];
}

async function withConfigDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-version-" });
  try {
    await Deno.mkdir(join(dir, ".swamp"), { recursive: true });
    return await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function outcome(dir: string, yaml: string): Promise<Outcome> {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [{
      category: ["serve", "config"],
      lowestLevel: "warning",
      sinks: ["capture"],
    }],
    reset: true,
  });
  try {
    await Deno.writeTextFile(join(dir, ".swamp", "serve.yaml"), yaml);
    const out: Outcome = { warnings: [] };
    try {
      out.result = loadServeConfig(undefined, dir);
    } catch (error) {
      out.error = error instanceof Error ? error.message : String(error);
    }
    out.warnings = captured.map((r) =>
      `${String(r.rawMessage)} ${JSON.stringify(r.properties)}`
    );
    return out;
  } finally {
    await initializeLogging({ _reset: true });
  }
}

function withoutVersion(out: Outcome): Outcome {
  if (out.result === null || typeof out.result !== "object") return out;
  const { version: _version, ...rest } = out.result as Record<string, unknown>;
  return { ...out, result: rest };
}

// an empty file is no config at all, while version: 1 alone is an empty one
function isMappingFixture(yaml: string): boolean {
  return yaml !== "" && !yaml.startsWith("- ") && !/^version:/m.test(yaml);
}

Deno.test("loadServeConfig: a file with no version key loads exactly as the same file with version: 1", async () => {
  for (const yaml of FIXTURES.filter(isMappingFixture)) {
    await withConfigDir(async (dir) => {
      assertEquals(
        withoutVersion(await outcome(dir, `version: 1\n${yaml}`)),
        await outcome(dir, yaml),
        yaml,
      );
    });
  }
});

const KNOWN_KEYS = [
  "port",
  "host",
  "schedule",
  "dashboard",
  "remote-only",
  "auth",
  "tls",
  "triggers",
  "webhooks",
  "federation",
];

Deno.test("loadServeConfig property: generated files load the same with no version key and with version: 1", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(
        fc.oneof(
          fc.constantFrom(...KNOWN_KEYS),
          fc.string({ minLength: 1 }).filter((key) =>
            key !== "version" && key !== "__proto__"
          ),
        ),
        fc.oneof(
          fc.integer(),
          fc.boolean(),
          fc.string(),
          fc.dictionary(fc.string({ minLength: 1 }), fc.string()),
        ),
        { maxKeys: 6 },
      ),
      async (mapping) => {
        await withConfigDir(async (dir) => {
          assertEquals(
            withoutVersion(
              await outcome(dir, stringifyYaml({ ...mapping, version: 1 })),
            ),
            await outcome(dir, stringifyYaml(mapping)),
          );
        });
      },
    ),
    { numRuns: 50 },
  );
});

// valid values for settings both versions read, so version 2 accepts most files
const settingsArb = fc.record({
  port: fc.integer({ min: 1, max: 65535 }),
  host: fc.constantFrom("127.0.0.1", "0.0.0.0", "localhost"),
  schedule: fc.boolean(),
  dashboard: fc.boolean(),
  "remote-only": fc.boolean(),
  "max-concurrent-runs": fc.integer({ min: 1, max: 500 }),
  "max-run-duration": fc.constantFrom("1h", "30m", "6h"),
  "auto-resume": fc.boolean(),
  "restart-on-heap-pressure": fc.boolean(),
  auth: fc.record({
    mode: fc.constantFrom("none", "token"),
    admins: fc.array(fc.constantFrom("alice", "bob"), { maxLength: 2 }),
  }, { requiredKeys: [] }),
}, { requiredKeys: [] });

Deno.test("mergeServeOptions property: any file version 2 accepts yields the same settings under version 1", async () => {
  await fc.assert(
    fc.asyncProperty(
      settingsArb,
      fc.option(
        fc.string({ minLength: 1 }).filter((key) => key !== "__proto__"),
      ),
      async (settings, strayKey) => {
        const mapping: Record<string, unknown> = strayKey === null
          ? { ...settings }
          : { ...settings, [strayKey]: 1 };
        await withConfigDir(async (dir) => {
          const v2 = await outcome(
            dir,
            stringifyYaml({ version: 2, ...mapping }),
          );
          if (v2.error !== undefined) return;
          const v1 = await outcome(dir, stringifyYaml(mapping));
          assertEquals(v1.error, undefined);
          const merge = (out: Outcome) =>
            mergeServeOptions(
              out.result as Parameters<typeof mergeServeOptions>[0],
              {},
              new Set(),
              () => undefined,
            );
          assertEquals(merge(v1), merge(v2));
        });
      },
    ),
    { numRuns: 100 },
  );
});
