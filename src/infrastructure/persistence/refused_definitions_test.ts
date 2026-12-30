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
import { join } from "@std/path";
import { ProcessRuntime } from "../runtime/process_runtime.ts";
import {
  isRefusedLeftover,
  namespaceOfCachePath,
  refusedDefinitionsOf,
  runRefusalOf,
  setRefusedDefinitions,
} from "./refused_definitions.ts";

const NONE = { ids: new Set<string>(), withoutData: new Set<string>() };

Deno.test("refused definitions: one namespace's refresh leaves another's as they were (swamp-club#6615)", () => {
  const repoDir = join("/none", "two-namespaces");
  const ids = new Set(["refused"]);
  try {
    setRefusedDefinitions(repoDir, "infra", { ids, withoutData: ids });
    setRefusedDefinitions(repoDir, "apps", NONE);
    assertEquals(refusedDefinitionsOf(repoDir, "infra")?.ids, ids);
    assertEquals(refusedDefinitionsOf(repoDir, "apps"), undefined);
    assertEquals(runRefusalOf(repoDir, "infra", "refused") !== undefined, true);
    assertEquals(runRefusalOf(repoDir, "apps", "refused"), undefined);
    const leftover = (...dirs: string[]) =>
      isRefusedLeftover(
        repoDir,
        join(repoDir, ".swamp", ...dirs, "auto-definitions", "t", "job.yaml"),
        "refused",
      );
    assertEquals(leftover("infra"), true);
    assertEquals(leftover("apps"), false);
    assertEquals(leftover(), false);
  } finally {
    setRefusedDefinitions(repoDir, "infra", NONE);
    setRefusedDefinitions(repoDir, "apps", NONE);
  }
  assertEquals(refusedDefinitionsOf(repoDir, "infra"), undefined);
});

Deno.test("refused definitions: a path in .swamp/ tells whose records it holds", () => {
  const repoDir = join("/none", "paths");
  const of = (...parts: string[]) =>
    namespaceOfCachePath(repoDir, join(repoDir, ...parts));
  assertEquals(of(".swamp", "auto-definitions"), "");
  assertEquals(of(".swamp", "outputs", "t"), "");
  assertEquals(of(".swamp", "infra", "auto-definitions"), "infra");
  assertEquals(of("models", "t"), undefined);
});

Deno.test("refused definitions: another process of the same checkout keeps its own (swamp-club#6615)", () => {
  const repoDir = join("/none", "two-processes");
  const ids = new Set(["refused"]);
  const [one, other] = [new ProcessRuntime("one"), new ProcessRuntime("other")];
  one.run(() => setRefusedDefinitions(repoDir, "", { ids, withoutData: ids }));
  const seen = () => refusedDefinitionsOf(repoDir, "")?.ids;
  assertEquals(other.run(seen), undefined);
  other.run(() => setRefusedDefinitions(repoDir, "", NONE));
  assertEquals(one.run(seen), ids);
});
