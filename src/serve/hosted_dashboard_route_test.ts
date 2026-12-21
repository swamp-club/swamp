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
  hostedPageUrl,
  hostRootDashboardOff,
  hostRootDashboardWarning,
  rootDashboardOffResponder,
} from "./hosted_dashboard_route.ts";

const ADDRESS = { hostAddress: "https://host.example", name: "infra" };

function locationOf(
  path: string,
  address = ADDRESS,
  method = "GET",
): string | null {
  const response = hostedDashboardRedirect(
    new Request(`http://127.0.0.1:4100${path}`, { method }),
    address,
  );
  if (response === null) return null;
  assertEquals(response.status, 302);
  return response.headers.get("location");
}

Deno.test("hostedDashboardRedirect: sends dashboard pages to the root's workspace page", () => {
  assertEquals(locationOf("/dashboard"), "/dashboard/w/infra");
  assertEquals(locationOf("/dashboard/"), "/dashboard/w/infra/");
  assertEquals(
    locationOf("/dashboard/workflows?tab=runs"),
    "/dashboard/w/infra/workflows?tab=runs",
  );
});

Deno.test("hostedDashboardRedirect: sends apps pages to the root's workspace apps page", () => {
  assertEquals(locationOf("/apps"), "/apps/w/infra");
  assertEquals(locationOf("/apps/@acme/cost"), "/apps/w/infra/@acme/cost");
});

Deno.test("hostedDashboardRedirect: answers HEAD as GET", () => {
  assertEquals(
    locationOf("/dashboard/runs", ADDRESS, "HEAD"),
    "/dashboard/w/infra/runs",
  );
});

Deno.test("hostedDashboardRedirect: every Location is a same-origin path", () => {
  for (
    const path of [
      "/dashboard//evil.example",
      "/dashboard/%2F%2Fevil.example",
      "/dashboard/\\evil.example",
      "/apps//evil.example/x",
    ]
  ) {
    const location = locationOf(path);
    assert(location !== null, path);
    assert(location.startsWith("/") && !location.startsWith("//"), location);
    const resolved = new URL(location, "https://reached.example/w/infra/x");
    assertEquals(resolved.origin, "https://reached.example", path);
  }
});

Deno.test("hostedDashboardRedirect: keeps the path the host's address is under", () => {
  const address = { hostAddress: "https://edge.example/swamp", name: "infra" };
  assertEquals(
    locationOf("/dashboard/runs", address),
    "/swamp/dashboard/w/infra/runs",
  );
  assertEquals(
    locationOf("/dashboard", {
      ...address,
      hostAddress: "https://edge.example/",
    }),
    "/dashboard/w/infra",
  );
  assertEquals(
    locationOf("/dashboard", {
      ...address,
      hostAddress: "https://edge.example//x",
    }),
    "/x/dashboard/w/infra",
  );
});

Deno.test("hostedDashboardRedirect: encodes the workspace name", () => {
  assertEquals(
    locationOf("/dashboard", { ...ADDRESS, name: "a b" }),
    "/dashboard/w/a%20b",
  );
});

Deno.test("hostedDashboardRedirect: refuses methods other than GET and HEAD", () => {
  const response = hostedDashboardRedirect(
    new Request("http://127.0.0.1:4100/dashboard", { method: "POST" }),
    ADDRESS,
  );
  assertEquals(response?.status, 405);
});

Deno.test("hostedDashboardRedirect: leaves every other path alone", () => {
  for (
    const path of [
      "/dashboard-theme",
      "/dashboardx",
      "/appsx",
      "/app-files/token/index.html",
      "/app-platform/1/react.js",
      "/api/v1/health",
      "/auth/info",
    ]
  ) {
    assertEquals(locationOf(path), null, path);
  }
});

Deno.test("hostRootDashboardOff: explains the setting without naming a file path", async () => {
  const response = hostRootDashboardOff(
    new Request("http://127.0.0.1:4000/dashboard/w/infra/"),
  );
  assert(response !== null);
  assertEquals(response.status, 404);
  assertStringIncludes(
    response.headers.get("content-type") ?? "",
    "text/plain",
  );
  const body = await response.text();
  assertStringIncludes(body, "dashboard: true");
  assert(!body.includes(".swamp/"), body);
});

Deno.test("hostRootDashboardOff: answers the apps pages and nothing else", async () => {
  const apps = hostRootDashboardOff(new Request("http://h/apps/w/infra"));
  assertEquals(apps?.status, 404);
  await apps?.body?.cancel();
  assertEquals(hostRootDashboardOff(new Request("http://h/auth/info")), null);
  assertEquals(
    hostRootDashboardOff(new Request("http://h/dashboard-theme")),
    null,
  );
  const post = hostRootDashboardOff(
    new Request("http://h/dashboard", { method: "POST" }),
  );
  assertEquals(post?.status, 405);
  await post?.body?.cancel();
});

Deno.test("hostRootDashboardWarning: names the config path and the page address", () => {
  const warning = hostRootDashboardWarning("/srv/host-root/.swamp/serve.yaml");
  assertStringIncludes(warning, "/srv/host-root/.swamp/serve.yaml");
  assertStringIncludes(warning, "/dashboard/w/<name>/");
  assertStringIncludes(warning, "dashboard: true");
});

Deno.test("rootDashboardOffResponder: warns once, on the first refused page", async () => {
  let warnings = 0;
  const responder = rootDashboardOffResponder(() => warnings++);
  assertEquals(responder.respond(new Request("http://h/auth/info")), null);
  const post = responder.respond(
    new Request("http://h/dashboard", { method: "POST" }),
  );
  assertEquals(post?.status, 405);
  await post?.body?.cancel();
  assertEquals(warnings, 0);
  for (const path of ["/dashboard/w/infra/", "/apps/w/infra"]) {
    const refused = responder.respond(new Request(`http://h${path}`));
    assertEquals(refused?.status, 404);
    await refused?.body?.cancel();
  }
  assertEquals(warnings, 1);
});

Deno.test("rootDashboardOffResponder: warns again after rearm", async () => {
  let warnings = 0;
  const responder = rootDashboardOffResponder(() => warnings++);
  await responder.respond(new Request("http://h/dashboard"))?.body?.cancel();
  responder.rearm();
  await responder.respond(new Request("http://h/dashboard"))?.body?.cancel();
  assertEquals(warnings, 2);
});

Deno.test("hostedDashboardRedirect: on the workspace's own port, names the host's page instead of looping", async () => {
  for (
    const [path, page] of [
      ["/dashboard/w/infra", "https://host.example/dashboard/w/infra/"],
      ["/dashboard/w/infra/runs", "https://host.example/dashboard/w/infra/"],
      ["/apps/w/infra", "https://host.example/apps/w/infra/"],
    ]
  ) {
    const response = hostedDashboardRedirect(
      new Request(`http://127.0.0.1:4100${path}`),
      ADDRESS,
    );
    assertEquals(response?.status, 404, path);
    assertEquals(response?.headers.get("location"), null, path);
    assertStringIncludes(await response!.text(), page);
  }
});

Deno.test("hostedPageUrl: the root's page for a workspace, under the host's path", () => {
  assertEquals(
    hostedPageUrl(ADDRESS),
    "https://host.example/dashboard/w/infra/",
  );
  assertEquals(
    hostedPageUrl({ hostAddress: "https://edge.example/swamp/", name: "a b" }),
    "https://edge.example/swamp/dashboard/w/a%20b/",
  );
  assertEquals(
    hostedPageUrl(ADDRESS, "/apps"),
    "https://host.example/apps/w/infra/",
  );
});
