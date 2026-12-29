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
/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppEntry, AppListReply } from "../apps/app_types.ts";
import { AppRow, launchableNames } from "./ManageApps.tsx";

const APP: AppEntry = {
  name: "@acme/cost",
  title: "Cost",
  state: "enabled",
  origin: "local",
  built: true,
  dev: false,
  capabilities: [],
  run: [],
  files: [],
  methods: [],
  capabilityKey: "k",
  platform: "1.4",
};

function render(
  app: AppEntry,
  canManage = true,
  launchable = false,
): string {
  return renderToStaticMarkup(
    <AppRow
      app={app}
      launchable={launchable}
      canManage={canManage}
      busy={false}
      onApprove={() => {}}
      onRevoke={() => {}}
    />,
  );
}

Deno.test("AppRow: names the app platform the app was built for", () => {
  assertStringIncludes(render(APP), "app platform 1.4");
});

Deno.test("AppRow: says why an app cannot open on this server", () => {
  const html = render({
    ...APP,
    platformProblem: "It needs app platform 1.4, and this swamp has 1.0.",
  });
  assertStringIncludes(html, "cannot open on this server");
  assertStringIncludes(html, "and this swamp has 1.0.");
  assert(!render(APP).includes("cannot open"));
});

Deno.test("AppRow: offers no Enable for an app this server cannot open", () => {
  const pending = { ...APP, state: "pending" as const };
  assertStringIncludes(render(pending), ">Enable<");
  assert(
    !render({ ...pending, platformProblem: "Upgrade swamp." }).includes(
      ">Enable<",
    ),
  );
});

Deno.test("AppRow: notes an app.yaml that claims too old a platform, without the cannot-open warning", () => {
  const html = render({
    ...APP,
    declaredPlatformProblem:
      "It asks for federation:read, added in app platform 1.6, but app.yaml declares platform 1.",
  });
  assertStringIncludes(html, "added in app platform 1.6");
  assert(!html.includes("cannot open"));
});

Deno.test("AppRow: a reviewer who cannot manage sees the app without Enable or Disable", () => {
  const pending = render({ ...APP, state: "pending" }, false);
  assertStringIncludes(pending, "@acme/cost");
  assert(!pending.includes(">Enable<"));
  assert(!render(APP, false).includes(">Disable<"));
});

Deno.test("AppRow: warns before enabling an app that can record", () => {
  const pending = { ...APP, state: "pending" as const };
  assertStringIncludes(
    render({ ...pending, capabilities: ["microphone"] }),
    "record audio whenever it is open",
  );
  assert(!render(pending).includes("record audio"));
});

Deno.test("AppRow: warns before enabling an app that can copy", () => {
  const pending = { ...APP, state: "pending" as const };
  assertStringIncludes(
    render({ ...pending, capabilities: ["clipboard:write"] }),
    "what it copies may differ from what it shows",
  );
  assert(!render(pending).includes("clipboard"));
});

Deno.test("AppRow: warns before enabling an app that can offer downloads", () => {
  const pending = { ...APP, state: "pending" as const };
  assertStringIncludes(
    render({ ...pending, capabilities: ["downloads:write"] }),
    "it chooses their names and contents",
  );
  assert(!render(pending).includes("offer files"));
});

Deno.test("AppRow: shows files: patterns and warns before enabling an app that reads files", () => {
  const pending = {
    ...APP,
    state: "pending" as const,
    capabilities: ["files:read"],
    files: ["theme/**"],
  };
  const html = render(pending);
  assertStringIncludes(html, "files: theme/**");
  assertStringIncludes(html, "check no secret");
  assert(
    !render({ ...APP, state: "pending" as const }).includes("check no secret"),
  );
});

Deno.test("AppRow: links a launchable app's title to its page in a new tab", () => {
  const html = render(APP, true, true);
  assertStringIncludes(html, 'href="/apps/@acme/cost"');
  assertStringIncludes(html, 'target="_blank"');
  assertStringIncludes(html, 'rel="noopener"');
  assert(!html.includes("noreferrer"));
  assertStringIncludes(html, ">Disable<");
});

Deno.test("AppRow: leaves the title unlinked for an app the viewer cannot launch", () => {
  assert(!render(APP).includes("<a "));
});

Deno.test("AppRow: a reviewer who cannot manage gets the link without Enable or Disable", () => {
  const html = render(APP, false, true);
  assertStringIncludes(html, 'href="/apps/@acme/cost"');
  assert(!html.includes(">Disable<"));
  assert(!html.includes(">Enable<"));
});

function reply(
  apps: AppEntry[],
  openable?: string[],
): AppListReply {
  return {
    data: { apps, problems: [] },
    canManage: openable === undefined,
    canReview: true,
    ...(openable === undefined ? {} : { openable }),
  };
}

Deno.test("launchableNames: only enabled, built apps this server can open", () => {
  const names = launchableNames(reply([
    APP,
    { ...APP, name: "@acme/pending", state: "pending" },
    { ...APP, name: "@acme/changed", state: "changed" },
    { ...APP, name: "@acme/unbuilt", built: false },
    { ...APP, name: "@acme/old", platformProblem: "Upgrade swamp." },
  ]));
  assertEquals([...names], ["@acme/cost"]);
});

Deno.test("launchableNames: a reviewer who cannot manage launches only openable apps", () => {
  const apps = [APP, { ...APP, name: "@acme/also" }];
  assertEquals([...launchableNames(reply(apps, ["@acme/also"]))], [
    "@acme/also",
  ]);
  assertEquals([...launchableNames(reply(apps, []))], []);
});
