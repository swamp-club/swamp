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
import { join } from "@std/path";
import type { AppApproval } from "../src/domain/apps/app_approval.ts";
import { capabilityKey } from "../src/domain/apps/app_descriptor.ts";
import {
  APP_LAUNCH_TTL_MS,
  appApprovalStamp,
  mintAppLaunchToken,
} from "../src/domain/apps/app_launch.ts";
import { serveAppPaths } from "../src/serve/app_assets.ts";
import { EphemeralAppLaunchKey } from "../src/serve/app_launch_key.ts";
import {
  createWorkspaceRouter,
  type WorkspaceRoute,
} from "../src/serve/host/workspace_router.ts";

const descriptor = {
  name: "@acme/cost",
  title: "Cost",
  entry: "dist/index.html",
  bridge: 1 as const,
  platform: 1,
  capabilities: ["runs:read" as const],
  run: [],
  methods: [],
  files: [],
};

interface Fixture {
  readonly base: string;
  readonly launchId: string;
}

/** a host's router before a root and two hosted workspaces, one not offering apps */
async function withHostedApp(
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const servers: Deno.HttpServer<Deno.NetAddr>[] = [];
  const shutdown = new AbortController();
  try {
    await Deno.mkdir(join(dir, "app", "dist", "assets"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "app", "dist", "index.html"),
      '<!doctype html><script type="module" src="./assets/main.js"></script>',
    );
    await Deno.writeTextFile(
      join(dir, "app", "dist", "assets", "main.js"),
      'import "/app-platform/1/react.js";',
    );
    const platformDistDir = join(dir, "platform");
    await Deno.mkdir(join(platformDistDir, "1"), { recursive: true });
    await Deno.writeTextFile(
      join(platformDistDir, "1", "react.js"),
      "export {}",
    );

    const launchKey = new EphemeralAppLaunchKey();
    const approval: AppApproval = {
      name: descriptor.name,
      capabilityKey: capabilityKey(descriptor, "local"),
      approvedBy: "user:a",
      approvedAt: "2026-11-04T00:00:00.000Z",
    };
    const launchId = await mintAppLaunchToken(await launchKey.signing(), {
      name: descriptor.name,
      expiresAt: Date.now() + APP_LAUNCH_TTL_MS,
      approvalStamp: await appApprovalStamp(approval),
    });
    // as serve.ts answers: app paths when offered, else its final 404
    const serve = (offered: boolean) =>
      Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen() {} },
        async (req) =>
          await serveAppPaths(req, {
            launchKey,
            catalog: {
              list: () =>
                Promise.resolve({
                  apps: [{
                    descriptor,
                    root: join(dir, "app"),
                    origin: "local",
                    built: true,
                  }],
                  problems: [],
                }),
            },
            approvals: {
              get: () => Promise.resolve(approval),
              save: () => Promise.resolve(),
              delete: () => Promise.resolve(true),
            },
            trustProxy: true,
            offered,
            platformDistDir,
          }) ?? new Response("Not found", { status: 404 }),
      );
    const root = serve(true);
    const team = serve(true);
    const off = serve(false);
    servers.push(root, team, off);
    const workspaces: Record<string, WorkspaceRoute> = {
      team: { kind: "running", port: team.addr.port },
      off: { kind: "running", port: off.addr.port },
    };
    const router = createWorkspaceRouter({
      directory: {
        workspace: (name) => workspaces[name],
        root: () => ({ kind: "running", port: root.addr.port }),
      },
      protocol: "http",
      trustProxy: false,
      sessionCookieName: (name) => `session-${name}`,
      signal: shutdown.signal,
    });
    const front = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (req, info) => router.handle(req, info),
    );
    servers.push(front);
    await run({ base: `127.0.0.1:${front.addr.port}`, launchId });
  } finally {
    shutdown.abort();
    for (const server of servers) await server.shutdown();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function sourcesOf(policy: string, directive: string): string[] {
  const entry = policy.split(";").map((part) => part.trim()).find((part) =>
    part.startsWith(`${directive} `)
  );
  return entry === undefined ? [] : entry.split(" ").slice(1);
}

/** a CSP host-source with a path ending in `/` allows every URL under it */
function allows(sources: readonly string[], url: string): boolean {
  const target = url.replace(/^https?:\/\//, "");
  return sources.some((source) =>
    source.endsWith("/") && target.startsWith(source)
  );
}

Deno.test("serve host apps: a hosted workspace's app loads its document, an asset and the platform under its own policy", async () => {
  await withHostedApp(async ({ base, launchId }) => {
    const frame = `http://${base}/w/team/app-files/${launchId}/`;
    const document = await fetch(`${frame}index.html`);
    assertEquals(document.status, 200);
    assertEquals(
      document.headers.get("content-type"),
      "text/html; charset=utf-8",
    );
    const policy = document.headers.get("content-security-policy") ?? "";
    await document.body?.cancel();
    const scripts = sourcesOf(policy, "script-src");
    assertEquals(scripts, [
      `${base}/w/team/app-files/${launchId}/`,
      `${base}/app-platform/`,
    ]);

    const assetUrl = new URL("./assets/main.js", `${frame}index.html`).href;
    assert(allows(scripts, assetUrl), assetUrl);
    const asset = await fetch(assetUrl);
    assertEquals(asset.status, 200);
    assertEquals(await asset.text(), 'import "/app-platform/1/react.js";');

    const platformUrl = new URL("/app-platform/1/react.js", assetUrl).href;
    assert(allows(scripts, platformUrl), platformUrl);
    const platform = await fetch(platformUrl);
    assertEquals(platform.status, 200);
    assertEquals(await platform.text(), "export {}");
  });
});

Deno.test("serve host apps: a workspace serve that does not offer apps answers a bare 404", async () => {
  await withHostedApp(async ({ base, launchId }) => {
    const reply = await fetch(
      `http://${base}/w/off/app-files/${launchId}/index.html`,
    );
    assertEquals(reply.status, 404);
    assertEquals(reply.headers.get("content-security-policy"), null);
    assertEquals(await reply.text(), "Not found");
  });
});
