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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { walk } from "@std/fs";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { EventSourceTypeInfo } from "../src/domain/event_sources/event_source_type_registry.ts";
import { eventSourceKindAdapter } from "../src/domain/extensions/event_source_kind_adapter.ts";
import type { DenoRuntime } from "../src/domain/runtime/deno_runtime.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  DISPATCH_SECRETS_PATH,
  WORKER_QUERY_PATH,
} from "../src/domain/remote/protocol.ts";
import { eventSourceTypeRegistry } from "../src/domain/event_sources/event_source_type_registry.ts";
import { captureLogs } from "./remote_secrets_baseline_harness.ts";
import { warmSharedEsbuild } from "./test_helpers.ts";
import {
  type SourceRig,
  startRun,
  withSourceRig,
} from "./worker_event_source_harness.ts";

const SLOW = { timeoutMs: 20_000 };
const VAULT_CANARY = "zq-vault-canary-81c2";
const ENV_CANARY = "zq-env-canary-5d0f";
const FILE_CANARY = "zq-file-canary-a977";
const CANARIES = [VAULT_CANARY, ENV_CANARY, FILE_CANARY];

const vault = {
  get: () => Promise.resolve(VAULT_CANARY),
  getVaultNames: () => ["ops"],
};

async function filesWith(dir: string, texts: string[]): Promise<string[]> {
  const found: string[] = [];
  for await (const { path, isFile } of walk(dir)) {
    if (!isFile) continue;
    const text = new TextDecoder().decode(await Deno.readFile(path));
    if (texts.some((canary) => text.includes(canary))) found.push(path);
  }
  return found;
}

Deno.test("event source on a worker: its config's secrets reach the source and appear in no frame, log, error or file", async () => {
  const shown: string[] = [];
  const frames: string[] = [];
  let onDisk: string[] = [];
  let secretFile = "";
  const logs = await captureLogs(() =>
    withSourceRig(async (rig) => {
      secretFile = join(rig.dir, "password");
      await Deno.writeTextFile(secretFile, FILE_CANARY);
      const references = [
        "@vault=ops:broker",
        "@env=ZQ_BROKER",
        `@file=${secretFile}`,
      ];
      const built = (mode: string, password: string) =>
        withMockedEnv(
          { ZQ_BROKER: ENV_CANARY },
          () => rig.built({ mode, password }, { vault, name: mode }),
        );
      for (const password of references) {
        for (const mode of ["throws", "rejects"]) {
          const source = await built(mode, password);
          const error = await assertRejects(() => startRun(source).ended);
          shown.push(String(error), source.shownError(error));
        }
        rig.upstream.queue.publish({ total: 1 });
        const run = startRun(await built("prints", password));
        await waitFor(() => run.emitted.length === 1, "an event", SLOW);
        run.abort();
        await run.ended;
      }
      frames.push(...rig.frames);
      onDisk = await filesWith(rig.dir, CANARIES);
    })
  );
  // the source did read them: each error shows where one was
  assertEquals(shown.length, 12);
  for (const text of shown) assert(text.includes("***"), text);
  assert(logs.some(({ text }) => text.includes("printed ***")));
  for (const canary of CANARIES) {
    for (const text of [...shown, ...frames]) {
      assert(!text.includes(canary), text.slice(0, 500));
    }
    assertEquals(logs.filter(({ text }) => text.includes(canary)), []);
  }
  assertEquals(onDisk, [secretFile]);
});

Deno.test("event source on a worker: a run's credential opens its own bundle and config only, and no other opens its config", async () => {
  await withSourceRig(async (rig) => {
    const base = rig.orchestrator.serverUrl.replace("ws:", "http:");
    const status = async (
      credential: string,
      method: string,
      path: string,
    ) => {
      const response = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${credential}` },
      });
      await response.body?.cancel();
      return response.status;
    };
    rig.orchestrator.bundles.register("other", { js: "export {}" });
    const run = startRun(await rig.built());
    const params = await started(rig);
    const { credential, bundleFingerprint } = params;
    assertEquals(
      await status(credential, "GET", `/bundle/${bundleFingerprint}`),
      200,
    );
    assertEquals(await status(credential, "POST", "/data/source-config"), 200);
    for (
      const [method, path] of [
        ["GET", "/bundle/other"],
        ["GET", "/data/source-config"],
        ["POST", WORKER_QUERY_PATH],
        ["POST", DISPATCH_SECRETS_PATH],
        ["POST", "/data/resource"],
        ["GET", "/data/t/m/d/1"],
      ]
    ) {
      assertEquals(await status(credential, method, path), 403, path);
    }
    const { sessions } = rig.orchestrator.gateway;
    const dispatch = sessions.issueForDispatch("it-worker", "d-1");
    assertEquals(
      await status(dispatch.credential, "POST", "/data/source-config"),
      404,
    );
    sessions.revokeDispatch("it-worker", "d-1");
    run.abort();
    await run.ended;
    assertEquals(await status(credential, "POST", "/data/source-config"), 401);
  });
});

async function started(rig: SourceRig) {
  const params = () =>
    rig.frames.map((frame) => JSON.parse(frame))
      .find((frame) => frame.method === "worker.source.run")?.params;
  await waitFor(() => params() !== undefined, "started", SLOW);
  return params();
}

Deno.test("event source on a worker: it sees the worker's environment, without swamp's credentials", async () => {
  await withMockedEnv({
    ZQ_PLAIN: "seen",
    SWAMP_WORKER_TOKEN: "zq",
    SWAMP_API_KEY: "zq",
    SWAMP_SERVE_EXTRA_HEADERS: "x-proxy: zq",
  }, () =>
    withSourceRig(async (rig) => {
      const run = startRun(await rig.built({ mode: "env" }));
      await run.ended;
      const env = run.emitted[0].body as Record<string, string>;
      assertEquals(env.ZQ_PLAIN, "seen");
      assertEquals(Object.values(env).filter((v) => v.includes("zq")), []);
      const names = Object.keys(env).filter((name) =>
        name.startsWith("SWAMP_")
      );
      assert(!names.includes("SWAMP_API_KEY"), names.join());
    }));
});

Deno.test("event source on a worker: a real extension ships as a bundle with its files, and its schema applies there", async () => {
  await warmSharedEsbuild();
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-worker-source-ext-" }),
  );
  const denoRuntime: DenoRuntime = {
    ensureDeno: () => Promise.resolve(Deno.execPath()),
    getDenoEnv: () => Deno.env.toObject(),
  };
  const type = `@acme/typed-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await Deno.writeTextFile(
      join(root, "manifest.yaml"),
      [
        "manifestVersion: 1",
        `name: "${type}"`,
        'version: "2026.12.29.1"',
        "eventSources: [source.ts]",
        "additionalFiles: [topics.txt]",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(join(root, "topics.txt"), "orders");
    const absolutePath = join(root, "source.ts");
    await Deno.writeTextFile(
      absolutePath,
      `import { z } from "npm:zod@4";
export const eventSource = {
  type: "${type}",
  name: "Typed",
  description: "Uses its schema",
  configSchema: z.object({
    retries: z.string().transform(Number),
    password: z.string().meta({ sensitive: true }),
  }),
  create: (config: { retries: number; password: string }) => ({
    run: () => {
      throw new Error(typeof config.retries + " " + config.password);
    },
  }),
};
`,
    );
    const create = () => Promise.reject(new Error("created in serve"));
    const { z } = await import("zod");
    eventSourceKindAdapter.register(
      type,
      {
        type,
        name: "Typed",
        description: "Uses its schema",
        configSchema: z.object({
          retries: z.string().transform(Number),
          password: z.string().meta({ sensitive: true }),
        }),
        create,
      },
      {},
      {
        absolutePath,
        denoPath: Deno.execPath(),
        denoRuntime,
        repoDir: root,
        origin: { kind: "pulled", extensionName: type },
      },
    );
    const info: EventSourceTypeInfo = eventSourceTypeRegistry.get(type)!;
    await withSourceRig(async (rig) => {
      const { buildEventSource } = await import(
        "../src/serve/event_sources/event_source_builder.ts"
      );
      const build = await buildEventSource({
        name: "typed",
        type,
        config: { retries: "3", password: "zq-typed-in-canary" },
        signal: { workflow: "w", key: "k", payload: {} },
      }, {
        resolveType: () => Promise.resolve(info !== undefined),
        trustedCollectives: () => ["acme"],
        openVault: () => Promise.resolve(undefined),
        placement: {
          worker: "it-worker",
          channel: () => rig.orchestrator.gateway.sourceChannel("it-worker"),
          runs: rig.orchestrator.sourceRuns,
          bundles: rig.orchestrator.bundles,
          unconfirmed: () => {},
          started: () => () => {},
        },
      });
      assert(build.kind === "built", JSON.stringify(build));
      await assertRejects(
        () => startRun(build.built).ended,
        Error,
        "on worker 'it-worker': number ***",
      );
      assert(rig.frames.every((f) => !f.includes("zq-typed-in-canary")));
      const { bundleFingerprint } = await started(rig);
      const shipped = join(
        rig.worker.cacheDir,
        "bundles",
        bundleFingerprint,
        "files",
        "topics.txt",
      );
      assertEquals(await Deno.readTextFile(shipped), "orders");
    });
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
    await Deno.remove(root, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});
