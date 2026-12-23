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
import fc from "fast-check";
import { HostedRepoFacts } from "../../domain/serve/hosted_repo_facts.ts";
import { HOSTED_WORKSPACE_REFUSALS } from "../../domain/serve/workspace_refusal.ts";
import {
  type HostedWorkspaceFacts,
  type HostedWorkspaceStatus,
  readHostedWorkspaceFacts,
  readHostedWorkspaceRepo,
  writeHostedWorkspaceFacts,
} from "./hosted_workspace_status_file.ts";

const STATUS: HostedWorkspaceStatus = {
  state: "ready",
  wanted: "active",
  restarts: 0,
  reason: null,
  updatedAt: "2026-11-17T10:00:00.000Z",
};
const AUTH_MODES = ["none", "token", "oauth"] as const;

const arbTime = fc.date({
  min: new Date(0),
  max: new Date("9999-12-31T23:59:59.999Z"),
  noInvalidDate: true,
}).map((date) => date.toISOString());
const arbFacts: fc.Arbitrary<HostedWorkspaceFacts> = fc.record({
  authMode: fc.constantFrom(null, ...AUTH_MODES),
  upSince: fc.option(arbTime),
  lastExit: fc.option(fc.record({
    code: fc.option(fc.integer({ min: 0, max: 255 })),
    at: arbTime,
  })),
  refusal: fc.constantFrom(null, ...HOSTED_WORKSPACE_REFUSALS),
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("hosted workspace facts: what is written is what is read back", async () => {
  await withTempDir(async (dir) => {
    await fc.assert(
      fc.asyncProperty(arbFacts, async (facts) => {
        await writeHostedWorkspaceFacts(dir, "edge", STATUS.updatedAt, facts);
        assertEquals(
          await readHostedWorkspaceFacts(dir, "edge", STATUS),
          facts,
        );
      }),
    );
  });
});

Deno.test("hosted workspace facts: whatever the file holds, a read gives null or only known words, whole codes and ISO times", async () => {
  const isIso = (value: string | null) =>
    value === null || new Date(value).toISOString() === value;
  const anything = fc.oneof(fc.string(), fc.jsonValue());
  // mostly the right shape, so a wrong value is reached and not only a wrong file
  const arbFile = fc.oneof(
    fc.string(),
    fc.record({
      updatedAt: fc.constant(STATUS.updatedAt),
      authMode: fc.oneof(fc.constantFrom(...AUTH_MODES), anything),
      upSince: fc.oneof(arbTime, fc.constant(null), anything),
      lastExit: fc.oneof(
        fc.constant(null),
        fc.record({
          code: fc.oneof(fc.integer(), anything),
          at: fc.oneof(arbTime, anything),
        }),
      ),
      refusal: fc.oneof(
        fc.constantFrom(null, ...HOSTED_WORKSPACE_REFUSALS),
        anything,
      ),
    }).map((file) => JSON.stringify(file)),
  );
  await withTempDir(async (dir) => {
    const path = join(dir, "edge.facts.yaml");
    await fc.assert(
      fc.asyncProperty(arbFile, async (text) => {
        await Deno.writeTextFile(path, text);
        const facts = await readHostedWorkspaceFacts(dir, "edge", STATUS);
        if (facts === null) return;
        const { authMode, upSince, lastExit, refusal } = facts;
        assert(authMode === null || AUTH_MODES.includes(authMode));
        assert(refusal === null || HOSTED_WORKSPACE_REFUSALS.includes(refusal));
        assert(isIso(upSince));
        if (lastExit === null) return;
        assert(lastExit.code === null || Number.isSafeInteger(lastExit.code));
        assert(isIso(lastExit.at));
      }),
    );
  });
});

Deno.test("hosted workspace repo: whatever the file holds, a read gives null or facts within their limits and an ISO time", async () => {
  const anything = fc.oneof(fc.string(), fc.jsonValue());
  const arbFile = fc.oneof(
    fc.string(),
    fc.record({
      folder: fc.oneof(fc.constant("/repo"), anything),
      reportedAt: fc.oneof(arbTime, anything),
      repo: fc.oneof(
        fc.record({
          deploymentMode: fc.oneof(fc.constant("local"), anything),
          datastoreKind: fc.constant("filesystem"),
          datastoreFormat: fc.constant("v3"),
          vaultKinds: fc.oneof(fc.array(fc.string()), anything),
          extensions: fc.oneof(fc.constant([]), anything),
          extensionsTotal: fc.oneof(fc.nat(), anything),
        }),
        anything,
      ),
    }).map((file) => JSON.stringify(file)),
  );
  await withTempDir(async (dir) => {
    const path = join(dir, "edge.repo.yaml");
    await fc.assert(
      fc.asyncProperty(arbFile, async (text) => {
        await Deno.writeTextFile(path, text);
        const read = await readHostedWorkspaceRepo(dir, "edge", "/repo");
        if (read === null) return;
        assert(HostedRepoFacts.parse(read.facts.toJSON()) !== null);
        assertEquals(new Date(read.reportedAt).toISOString(), read.reportedAt);
      }),
    );
  });
});
