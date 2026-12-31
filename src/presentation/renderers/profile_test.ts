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
import type { ProfileView } from "../../libswamp/profile/profiles.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  renderEffectiveSettings,
  renderProfile,
  renderProfileRemoved,
  renderProfiles,
  renderProfileSaved,
} from "./profile.ts";

await initializeLogging({});

function printed(render: () => void): string {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    render();
  } finally {
    console.log = log;
  }
  // deno-lint-ignore no-control-regex
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

const view: ProfileView = {
  name: "prod",
  active: true,
  settings: { server: "wss://prod.example", description: "live" },
  unknownKeys: [],
};

Deno.test("renderEffectiveSettings: a secret shows its source and never a value", () => {
  const settings = [
    { key: "server", value: "wss://prod.example", source: "--profile" },
    { key: "token", source: "variable", variable: "SWAMP_SERVER_TOKEN" },
  ] as const;
  const log = printed(() => renderEffectiveSettings("log", "prod", settings));
  assertStringIncludes(log, "(not shown)");
  assertStringIncludes(log, "from SWAMP_SERVER_TOKEN");
  assertEquals(
    JSON.parse(
      printed(() => renderEffectiveSettings("json", undefined, settings)),
    ),
    { profile: null, settings },
  );
});

Deno.test("renderProfileSaved: never suggests SWAMP_PROFILE for a profile that refuses it", () => {
  assertStringIncludes(
    printed(() => renderProfileSaved("log", view, "/p")),
    "export SWAMP_PROFILE=prod",
  );
  const guarded = { ...view, settings: { explicitOnly: true } };
  const log = printed(() => renderProfileSaved("log", guarded, "/p"));
  assertStringIncludes(log, "swamp --profile prod");
  assertEquals(log.includes("SWAMP_PROFILE"), false);
});

Deno.test("profile renderers: JSON is one document with the view's fields", () => {
  const json = (render: () => void) => JSON.parse(printed(render));
  assertEquals(json(() => renderProfiles("json", [view])), {
    profiles: [view],
  });
  assertEquals(json(() => renderProfile("json", view)), view);
  assertEquals(json(() => renderProfileSaved("json", view, "/p")), {
    ...view,
    path: "/p",
  });
  assertEquals(json(() => renderProfileRemoved("json", "prod")), {
    name: "prod",
    removed: true,
  });
});

Deno.test("renderProfiles: shows an invalid profile's problem beside the others", () => {
  const bad = { ...view, name: "bad", active: false, problem: "why" };
  const log = printed(() => renderProfiles("log", [view, bad]));
  assertStringIncludes(log, "prod (active)");
  assertStringIncludes(log, "why");
});
