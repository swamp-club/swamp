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
import {
  checkRepoMarkerKeys,
  formatRepoMarkerKeyFinding,
  MAX_KEY_FINDINGS_PER_BLOCK,
  RepoMarkerSchema,
} from "./repo_marker_schema.ts";

const base = {
  swampVersion: "20261217.100911.0",
  initializedAt: "2026-12-17T10:00:00.000Z",
};

Deno.test("checkRepoMarkerKeys: a file of known keys has no findings", () => {
  assertEquals(
    checkRepoMarkerKeys({
      ...base,
      serverAddress: "https://serve.example.com",
      tool: "claude",
      garbageCollection: { retention: "7d" },
      datastore: {
        type: "@swamp/s3-datastore",
        format: 3,
        managedConfig: true,
        config: { bucket: "b", anything: { nested: true } },
      },
    }),
    [],
  );
});

Deno.test("checkRepoMarkerKeys: serverAddress under datastore belongs at the top level", () => {
  const findings = checkRepoMarkerKeys({
    ...base,
    datastore: {
      type: "@swamp/s3-datastore",
      serverAddress: "https://serve.example.com",
    },
  });

  assertEquals(findings, [
    { kind: "misplaced", block: "datastore", key: "serverAddress" },
  ]);
  assertEquals(
    formatRepoMarkerKeyFinding(findings[0]),
    'ignoring "datastore.serverAddress": it belongs at the top level of .swamp.yaml, not under datastore',
  );
});

Deno.test("checkRepoMarkerKeys: a datastore key at the top level belongs under datastore", () => {
  const findings = checkRepoMarkerKeys({ ...base, managedConfig: true });

  assertEquals(findings, [
    { kind: "misplaced", block: "top", key: "managedConfig" },
  ]);
  assertEquals(
    formatRepoMarkerKeyFinding(findings[0]),
    'ignoring "managedConfig": it belongs under datastore',
  );
});

Deno.test("checkRepoMarkerKeys: an unknown top-level key is reported", () => {
  const findings = checkRepoMarkerKeys({ ...base, serverAdress: "typo" });

  assertEquals(findings, [{
    kind: "unknown",
    block: "top",
    key: "serverAdress",
  }]);
  assertEquals(
    formatRepoMarkerKeyFinding(findings[0]),
    'ignoring unknown key "serverAdress"',
  );
});

Deno.test("checkRepoMarkerKeys: an unknown key on an extension datastore points at datastore.config", () => {
  const findings = checkRepoMarkerKeys({
    ...base,
    datastore: { type: "@swamp/s3-datastore", bucketName: "b" },
  });

  assertEquals(findings, [{ kind: "provider_setting", key: "bucketName" }]);
  assertStringIncludes(
    formatRepoMarkerKeyFinding(findings[0]),
    "go under datastore.config",
  );
});

Deno.test("checkRepoMarkerKeys: an unknown key on a filesystem datastore is plain unknown", () => {
  assertEquals(
    checkRepoMarkerKeys({
      ...base,
      datastore: { type: "filesystem", pth: "/data" },
    }),
    [{ kind: "unknown", block: "datastore", key: "pth" }],
  );
});

Deno.test("checkRepoMarkerKeys: removed driver fields are left to their own refusal", () => {
  assertEquals(
    checkRepoMarkerKeys({ ...base, defaultDriver: "docker" }),
    [],
  );
});

Deno.test("checkRepoMarkerKeys: no mapping means no findings", () => {
  assertEquals(checkRepoMarkerKeys(null), []);
  assertEquals(checkRepoMarkerKeys("text"), []);
  assertEquals(checkRepoMarkerKeys(["a"]), []);
  assertEquals(checkRepoMarkerKeys({ ...base, datastore: "filesystem" }), []);
  assertEquals(checkRepoMarkerKeys({ ...base, datastore: null }), []);
});

Deno.test("checkRepoMarkerKeys: findings are capped per block and the rest counted", () => {
  const extra = MAX_KEY_FINDINGS_PER_BLOCK + 5;
  const raw: Record<string, unknown> = { ...base };
  const datastore: Record<string, unknown> = { type: "filesystem" };
  for (let i = 0; i < extra; i++) {
    raw[`stray${i}`] = i;
    datastore[`stray${i}`] = i;
  }
  raw.datastore = datastore;

  const findings = checkRepoMarkerKeys(raw);

  assertEquals(findings.length, 2 * (MAX_KEY_FINDINGS_PER_BLOCK + 1));
  assertEquals(findings[MAX_KEY_FINDINGS_PER_BLOCK], {
    kind: "more",
    block: "top",
    count: 5,
  });
  assertEquals(
    formatRepoMarkerKeyFinding(findings[findings.length - 1]),
    "ignoring 5 more unknown keys under datastore",
  );
});

Deno.test("formatRepoMarkerKeyFinding: escapes control characters, C1 controls and bidi overrides in a key", () => {
  const message = formatRepoMarkerKeyFinding({
    kind: "unknown",
    block: "top",
    key: "a\u001b[31mb\nc\u009bd\u202ee",
  });

  assertEquals(
    message,
    'ignoring unknown key "a\\u001b[31mb\\nc\\u009bd\\u202ee"',
  );
});

Deno.test("formatRepoMarkerKeyFinding: one more key is singular", () => {
  assertEquals(
    formatRepoMarkerKeyFinding({ kind: "more", block: "top", count: 1 }),
    "ignoring 1 more unknown key at the top level",
  );
});

Deno.test("RepoMarkerSchema: accepts a member checkout and refuses a misplaced serverAddress", () => {
  const member = {
    ...base,
    serverAddress: "https://serve.example.com",
    datastore: {
      type: "@swamp/s3-datastore",
      format: 3,
      managedConfig: true,
      config: { bucket: "b", prefix: "p", region: "eu-central-1" },
    },
  };
  assertEquals(RepoMarkerSchema.safeParse(member).success, true);

  const misplaced = {
    ...base,
    datastore: { ...member.datastore, serverAddress: member.serverAddress },
  };
  assertEquals(RepoMarkerSchema.safeParse(misplaced).success, false);
});

Deno.test("RepoMarkerSchema: accepts an expression where swamp resolves one", () => {
  assertEquals(
    RepoMarkerSchema.safeParse({
      ...base,
      datastore: {
        type: "@swamp/s3-datastore",
        managedConfig: "${{ env.MANAGED }}",
        hydrationStrategy: "${{ env.HYDRATION }}",
      },
    }).success,
    true,
  );
});

Deno.test("RepoMarkerSchema: extensionInstallPolicy accepts off and trusted only", () => {
  for (const mode of ["off", "trusted"]) {
    assertEquals(
      RepoMarkerSchema.safeParse({ ...base, extensionInstallPolicy: mode })
        .success,
      true,
    );
  }
  assertEquals(
    RepoMarkerSchema.safeParse({
      ...base,
      extensionInstallPolicy: "trusted-or-verified",
    }).success,
    false,
  );
  assertEquals(
    checkRepoMarkerKeys({ ...base, extensionInstallPolicy: "trusted" }),
    [],
  );
});
