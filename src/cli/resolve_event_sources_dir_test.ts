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
import { resolveEventSourcesDir } from "./resolve_event_sources_dir.ts";
import type { RepoMarkerData } from "../infrastructure/persistence/repo_marker_repository.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";

Deno.test("resolveEventSourcesDir returns default when no config", () => {
  withMockedEnv({ SWAMP_EVENT_SOURCES_DIR: undefined }, () => {
    assertEquals(resolveEventSourcesDir(null), "extensions/eventSources");
  });
});

Deno.test("resolveEventSourcesDir uses marker eventSourcesDir when set", () => {
  withMockedEnv({ SWAMP_EVENT_SOURCES_DIR: undefined }, () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2026-01-01T00:00:00Z",
      eventSourcesDir: "custom/eventSources",
    };
    assertEquals(resolveEventSourcesDir(marker), "custom/eventSources");
  });
});

Deno.test("resolveEventSourcesDir prefers env var over marker", () => {
  withMockedEnv({ SWAMP_EVENT_SOURCES_DIR: "env/eventSources" }, () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2026-01-01T00:00:00Z",
      eventSourcesDir: "custom/eventSources",
    };
    assertEquals(resolveEventSourcesDir(marker), "env/eventSources");
  });
});
