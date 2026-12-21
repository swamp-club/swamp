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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  hostedDashboardRedirect,
  hostRootDashboardOff,
} from "../src/serve/hosted_dashboard_route.ts";
import {
  createWorkspaceRouter,
  type WorkspaceRoute,
} from "../src/serve/host/workspace_router.ts";

const ROOT_PAGE = "<!doctype html><title>root dashboard</title>";

/** a host's router before a root and a hosted workspace, answering as serve.ts does */
async function withHost(
  rootDashboard: boolean,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const servers: Deno.HttpServer<Deno.NetAddr>[] = [];
  const shutdown = new AbortController();
  try {
    const root = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (req) => {
        if (!rootDashboard) {
          return hostRootDashboardOff(req) ??
            new Response("Not found", { status: 404 });
        }
        return new URL(req.url).pathname.startsWith("/dashboard/")
          ? new Response(ROOT_PAGE, {
            headers: { "content-type": "text/html" },
          })
          : new Response("Not found", { status: 404 });
      },
    );
    const team = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (req) =>
        hostedDashboardRedirect(req, {
          hostAddress: "https://host.example",
          name: "team",
        }) ?? new Response("Not found", { status: 404 }),
    );
    servers.push(root, team);
    const workspaces: Record<string, WorkspaceRoute> = {
      team: { kind: "running", port: team.addr.port },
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
    await run(`http://127.0.0.1:${front.addr.port}`);
  } finally {
    shutdown.abort();
    for (const server of servers) await server.shutdown();
  }
}

Deno.test("serve host dashboard: a hosted workspace's dashboard sends the browser to the root's page on the same origin", async () => {
  await withHost(true, async (base) => {
    const requested = `${base}/w/team/dashboard/workflows?x=1`;
    const reply = await fetch(requested, { redirect: "manual" });
    assertEquals(reply.status, 302);
    await reply.body?.cancel();
    const location = reply.headers.get("location");
    assertEquals(location, "/dashboard/w/team/workflows?x=1");
    const target = new URL(location!, requested);
    assertEquals(target.origin, base);

    const page = await fetch(target);
    assertEquals(page.status, 200);
    assertEquals(await page.text(), ROOT_PAGE);
  });
});

Deno.test("serve host dashboard: a hosted workspace's apps page goes to the root's apps page", async () => {
  await withHost(true, async (base) => {
    const reply = await fetch(`${base}/w/team/apps`, { redirect: "manual" });
    assertEquals(reply.status, 302);
    await reply.body?.cancel();
    assertEquals(reply.headers.get("location"), "/apps/w/team");
  });
});

Deno.test("serve host dashboard: a root with its dashboard off says which setting serves the page", async () => {
  await withHost(false, async (base) => {
    const reply = await fetch(`${base}/w/team/dashboard`);
    assert(reply.redirected);
    assertEquals(new URL(reply.url).pathname, "/dashboard/w/team");
    assertEquals(reply.status, 404);
    assertStringIncludes(await reply.text(), "dashboard: true");
  });
});
