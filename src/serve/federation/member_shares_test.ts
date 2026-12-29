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

import { assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import type { ModelDefinition } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  type ShareDeclaration,
  ShareDigest,
  ShareName,
} from "../../domain/serve/share_name.ts";
import { collectOnThisNode, NodeLocalShares } from "./member_shares.ts";

const TYPE = "@swamp/instance-sbom";
const SHARE = "@swamp/instance-sbom/sbom";
const OTHER = "@swamp/instance-sbom/lite";
const INSTANCE = "6f0c1f4e-8a4b-4c55-9a3c-2f4b7f5e0a11";
const encoder = new TextEncoder();

function declaration(
  name = SHARE,
  overrides: Partial<ShareDeclaration> = {},
): ShareDeclaration {
  return {
    name: ShareName.parse(name),
    collect: { type: TYPE, method: "collect", resource: "sbom" },
    maxBytes: 1024,
    ...overrides,
  };
}

function declared(...declarations: ShareDeclaration[]) {
  return () =>
    Promise.resolve(new Map(declarations.map((d) => [d.name.value, d])));
}

Deno.test("NodeLocalShares: sends nothing until the first collection, then each share's latest document", async () => {
  let text = '{"v":1}';
  const shares = new NodeLocalShares({
    names: [SHARE],
    declared: declared(declaration()),
    collector: () => Promise.resolve(encoder.encode(text)),
  });
  assertEquals(await shares.collect(), undefined);
  await shares.collectNow();
  const first = (await shares.collect())!.get(SHARE)!;
  assertEquals(first.digest, await ShareDigest.of(encoder.encode('{"v":1}')));
  text = '{"v":2}';
  await shares.collectNow();
  const second = (await shares.collect())!.get(SHARE)!;
  assertEquals(new TextDecoder().decode(second.bytes), '{"v":2}');
});

Deno.test("NodeLocalShares: a failing collector keeps the last document; a missing, oversized or undeclared one is dropped", async () => {
  let mode: "ok" | "throw" | "missing" | "big" = "ok";
  const shares = new NodeLocalShares({
    names: [SHARE, OTHER, "@acme/undeclared/x"],
    declared: declared(declaration(), declaration(OTHER)),
    collector: (d) => {
      if (d.name.value === OTHER) return Promise.resolve(encoder.encode("{}"));
      switch (mode) {
        case "throw":
          return Promise.reject(new Error("collector broke"));
        case "missing":
          return Promise.resolve(undefined);
        case "big":
          return Promise.resolve(new Uint8Array(1025));
        default:
          return Promise.resolve(encoder.encode('{"ok":true}'));
      }
    },
  });
  await shares.collectNow();
  assertEquals([...(await shares.collect())!.keys()].sort(), [OTHER, SHARE]);
  mode = "throw";
  await shares.collectNow();
  assertEquals(
    new TextDecoder().decode((await shares.collect())!.get(SHARE)!.bytes),
    '{"ok":true}',
  );
  mode = "missing";
  await shares.collectNow();
  assertEquals([...(await shares.collect())!.keys()], [OTHER]);
  mode = "ok";
  await shares.collectNow();
  mode = "big";
  await shares.collectNow();
  assertEquals([...(await shares.collect())!.keys()], [OTHER]);
});

Deno.test("NodeLocalShares: an unreadable declaration list leaves the shares as they were", async () => {
  let fail = false;
  const shares = new NodeLocalShares({
    names: [SHARE],
    declared: () =>
      fail
        ? Promise.reject(new Error("lockfile unreadable"))
        : declared(declaration())(),
    collector: () => Promise.resolve(encoder.encode("{}")),
  });
  fail = true;
  await shares.collectNow();
  assertEquals(await shares.collect(), undefined);
  fail = false;
  await shares.collectNow();
  fail = true;
  await shares.collectNow();
  assertEquals([...(await shares.collect())!.keys()], [SHARE]);
});

Deno.test("NodeLocalShares: start collects at once and again each interval; stop aborts a run in progress", async () => {
  let calls = 0;
  let aborted = false;
  const shares = new NodeLocalShares({
    names: [SHARE],
    declared: declared(declaration()),
    intervalMs: 5,
    collector: (_d, signal) => {
      calls++;
      if (calls < 3) return Promise.resolve(encoder.encode(`{"n":${calls}}`));
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("stopped"));
        });
      });
    },
  });
  shares.start();
  await waitFor(() => calls >= 3, "a third collection");
  await shares.stop();
  assertEquals(aborted, true);
  assertEquals(
    new TextDecoder().decode((await shares.collect())!.get(SHARE)!.bytes),
    '{"n":2}',
  );
});

function sbomModel(): ModelDefinition {
  return {
    type: ModelType.create(TYPE),
    version: "2026.12.18.1",
    globalArguments: z.object({}),
    resources: {
      sbom: {
        schema: z.object({}).passthrough(),
        lifetime: "infinite",
        garbageCollection: 1,
      },
    },
    methods: {
      collect: {
        description: "collect",
        arguments: z.object({}),
        execute: async (_args, context) => {
          await context.writeResource!("sbom", "first", { draft: true });
          await context.writeResource!("sbom", "sbom", {
            instanceId: context.serve?.instanceId,
          });
          return {};
        },
      },
    },
  };
}

Deno.test("collectOnThisNode: the document is the method's last write of the declared resource, as JSON", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "collect-on-node-" });
  try {
    const model = sbomModel();
    const collector = collectOnThisNode({
      repoDir,
      instanceId: INSTANCE,
      lookupModel: () => Promise.resolve(model),
    });
    const signal = new AbortController().signal;
    const bytes = await collector(declaration(), signal);
    assertEquals(
      new TextDecoder().decode(bytes),
      JSON.stringify({ instanceId: INSTANCE }),
    );
    assertEquals(
      await collector(
        declaration(SHARE, {
          collect: { type: TYPE, method: "collect", resource: "other" },
        }),
        signal,
      ),
      undefined,
    );
    assertEquals([...Deno.readDirSync(repoDir)], []);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
});

Deno.test("collectOnThisNode: a share whose last run outlived its timeout is not collected again until that run ends", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "collect-on-node-" });
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => release = resolve);
    let calls = 0;
    const base = sbomModel();
    const model: ModelDefinition = {
      ...base,
      methods: {
        collect: {
          description: "collect, ignoring its signal",
          arguments: z.object({}),
          execute: async (_args, context) => {
            calls++;
            if (calls === 1) await held;
            await context.writeResource!("sbom", "sbom", { calls });
            return {};
          },
        },
      },
    };
    const collector = collectOnThisNode({
      repoDir,
      instanceId: INSTANCE,
      lookupModel: () => Promise.resolve(model),
      timeoutMs: 20,
    });
    const signal = new AbortController().signal;
    await assertRejects(
      () => collector(declaration(), signal),
      Error,
      "did not finish",
    );
    await assertRejects(
      () => collector(declaration(), signal),
      Error,
      "still running",
    );
    assertEquals(calls, 1);
    release();
    await waitFor(async () => {
      try {
        return (await collector(declaration(), signal)) !== undefined;
      } catch {
        return false;
      }
    }, "a collection once the held run ends");
    assertEquals(calls, 2);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
});
