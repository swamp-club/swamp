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

import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { readInstalledExtensionDigest } from "../src/infrastructure/persistence/installed_extension_digest_reader.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { PromotionItem } from "../src/domain/promotion/promotion_item.ts";
import {
  buildExtensionArchive,
  registryHandler,
} from "./extension_registry_fixture.ts";
import { createServeCtx, sendRequest } from "./serve_request_harness.ts";
import { linkSharedSwampDenoCache, warmSharedEsbuild } from "./test_helpers.ts";
import { type Promote, withPromote } from "./workspace_promote_fixture.ts";

await initializeLogging({});

const REGISTRY = "https://registry.test";
const ARCHIVE_HOST = "https://archives.test";
const V1 = "2026.01.01.1";
const V2 = "2026.02.01.1";
// past the pull's own bundle and probe-host startup timeouts, so a failing pull reports its own error
const PULL_TIMEOUT_MS = 240_000;

async function write(path: string, content: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, content);
}

/** pinned in the workspace's lockfile, with files that match it */
async function pulledHere(
  p: Promote,
  pins: readonly [string, string][],
): Promise<void> {
  const lockfile: Record<string, unknown> = {};
  for (const [name, version] of pins) {
    const pulled = join(p.dir, ".swamp/pulled-extensions", name);
    await write(
      join(pulled, "manifest.yaml"),
      stringifyYaml({
        manifestVersion: 1,
        name,
        version,
        models: ["m.ts"],
      }),
    );
    await write(
      join(pulled, "models/m.ts"),
      `export const model = { type: "${name}/m", version: "${version}", methods: {} };\n`,
    );
    lockfile[name] = {
      version,
      pulledAt: "2026-01-02T00:00:00.000Z",
      files: [
        `.swamp/pulled-extensions/${name}/manifest.yaml`,
        `.swamp/pulled-extensions/${name}/models/m.ts`,
      ],
      filesChecksum: await readInstalledExtensionDigest(pulled),
    };
  }
  await write(
    join(p.dir, "extensions/models/upstream_extensions.json"),
    JSON.stringify(lockfile),
  );
}

async function registry(names: readonly string[]) {
  const handlers = await Promise.all(names.map(async (name) =>
    registryHandler({
      name,
      archives: new Map([
        [V1, await buildExtensionArchive(name, V1)],
        [V2, await buildExtensionArchive(name, V2)],
      ]),
      latest: { version: V2 },
      registry: REGISTRY,
      archiveHost: ARCHIVE_HOST,
    })
  ));
  return (request: Request): Response => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const index = names.findIndex((name) =>
      path.includes(name) || path.includes(encodeURIComponent(name))
    );
    if (index < 0) {
      throw new Error(`unexpected network request: ${request.url}`);
    }
    return handlers[index](request);
  };
}

async function listed(p: Promote): Promise<Record<string, string>> {
  const frames = await sendRequest(createServeCtx(p.repo), {
    type: "extension.list",
    id: crypto.randomUUID(),
  });
  const reply = frames.find(({ type }) => type === "extension.list");
  const { extensions } = reply?.payload?.data as {
    extensions: { name: string; version: string }[];
  };
  return Object.fromEntries(
    extensions.map(({ name, version }) => [name, version]),
  );
}

Deno.test({
  name:
    "workspace promote: a new extension and an upgraded one go through the serve's own pull, with force for the upgrade, then a reload",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const scope = `@t${crypto.randomUUID().slice(0, 8)}`;
    const fresh = `${scope}/fresh`;
    const upgraded = `${scope}/upgraded`;
    await warmSharedEsbuild();
    await withPromote(async (p) => {
      const home = join(dirname(p.config), "home");
      await Deno.mkdir(home, { recursive: true });
      await linkSharedSwampDenoCache(home);
      await withMockedEnv(
        { SWAMP_CLUB_URL: REGISTRY },
        async () =>
          await withMockedFetch(
            await registry([fresh, upgraded]),
            async () => {
              const ctx = createServeCtx(p.repo);
              const pulled = await sendRequest(
                ctx,
                {
                  type: "extension.pull",
                  id: crypto.randomUUID(),
                  payload: { extensionName: `${upgraded}@${V1}` },
                },
                undefined,
                { timeoutMs: PULL_TIMEOUT_MS },
              );
              assertEquals(
                pulled.find(({ type }) => type === "error")?.error,
                undefined,
              );
              assertEquals(await listed(p), { [upgraded]: V1 });

              await pulledHere(p, [[fresh, V2], [upgraded, V2]]);
              await using host = p.host();
              const outcome = await p.promote(host, {
                record: { sent: [PromotionItem.extension(upgraded, V1)] },
              });
              const { data, error } = outcome;
              assert(data && !data.dryRun, error?.message);
              assertEquals(data.stopped, null);
              assertEquals(data.sent.map(({ key }) => key), [
                `extension:${fresh}`,
                `extension:${upgraded}`,
              ]);
              assertEquals(
                host.requests.filter((type) =>
                  type === "extension.pull" || type === "serve.reload"
                ),
                ["extension.pull", "extension.pull", "serve.reload"],
              );
              assertEquals(await listed(p), { [fresh]: V2, [upgraded]: V2 });

              const from = host.requests.length;
              const again = await p.promote(host);
              assert(again.data && !again.data.dryRun);
              assertEquals(again.data.sent, []);
              assertEquals(
                host.requests.slice(from).includes("extension.pull"),
                false,
              );
            },
          ),
      );
    });
  },
});

Deno.test({
  name:
    "workspace promote: a reload a stopped promote owed is sent by the next one even with nothing else to send, and then recorded",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const fresh = `@t${crypto.randomUUID().slice(0, 8)}/fresh`;
    await withPromote(async (p) => {
      const home = join(dirname(p.config), "home");
      await Deno.mkdir(home, { recursive: true });
      await linkSharedSwampDenoCache(home);
      await withMockedEnv(
        { SWAMP_CLUB_URL: REGISTRY },
        async () =>
          await withMockedFetch(await registry([fresh]), async () => {
            await pulledHere(p, [[fresh, V2]]);
            let drop = true;
            await using host = p.host({
              drop: ({ type }) =>
                drop && type === "serve.reload" ? "before" : undefined,
            });
            const first = await p.promote(host, { record: {} });
            assert(first.data && !first.data.dryRun, first.error?.message);
            assertEquals(first.data.stopped?.step, "reload");
            assertEquals(await listed(p), { [fresh]: V2 });
            drop = false;

            const reloads = (from: number) =>
              host.requests.slice(from).filter((type) =>
                type === "extension.pull" || type === "serve.reload"
              );
            const from = host.requests.length;
            const owed = await p.promote(host);
            assert(owed.data && !owed.data.dryRun, owed.error?.message);
            assertEquals(owed.data.reloadRefused, null);
            assertEquals(owed.failed, false);
            assertEquals(reloads(from), ["serve.reload"]);

            const later = host.requests.length;
            const settled = await p.promote(host);
            assert(settled.data && !settled.data.dryRun);
            assertEquals(reloads(later), []);
          }),
      );
    });
  },
});
