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
import { resolveAuditSinksDir } from "./resolve_audit_sinks_dir.ts";
import type { RepoMarkerData } from "../infrastructure/persistence/repo_marker_repository.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";

Deno.test("resolveAuditSinksDir returns default when no config", () => {
  withMockedEnv({ SWAMP_AUDIT_SINKS_DIR: undefined }, () => {
    assertEquals(resolveAuditSinksDir(null), "extensions/auditSinks");
  });
});

Deno.test("resolveAuditSinksDir uses marker auditSinksDir when set", () => {
  withMockedEnv({ SWAMP_AUDIT_SINKS_DIR: undefined }, () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2026-01-01T00:00:00Z",
      auditSinksDir: "custom/auditSinks",
    };
    assertEquals(resolveAuditSinksDir(marker), "custom/auditSinks");
  });
});

Deno.test("resolveAuditSinksDir prefers env var over marker", () => {
  withMockedEnv({ SWAMP_AUDIT_SINKS_DIR: "env/auditSinks" }, () => {
    const marker: RepoMarkerData = {
      swampVersion: "0.1.0",
      initializedAt: "2026-01-01T00:00:00Z",
      auditSinksDir: "custom/auditSinks",
    };
    assertEquals(resolveAuditSinksDir(marker), "env/auditSinks");
  });
});
