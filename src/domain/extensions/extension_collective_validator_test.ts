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
import type { ExtensionContentMetadata } from "./extension_content.ts";
import {
  collectiveMismatchesForTypes,
  validateContentCollectives,
} from "./extension_collective_validator.ts";

function makeMetadata(
  overrides: Partial<ExtensionContentMetadata> = {},
): ExtensionContentMetadata {
  return {
    models: [],
    extensions: [],
    workflows: [],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    auditSinks: [],
    eventSources: [],
    skills: [],
    ...overrides,
  };
}

Deno.test("validateContentCollectives — all content matches collective — valid", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      models: [{
        fileName: "echo.ts",
        type: "@stack72/echo",
        version: "2026.03.01.1",
        globalArguments: [],
        methods: [],
        resources: [],
        files: [],
      }],
      vaults: [{
        fileName: "vault.ts",
        type: "@stack72/my-vault",
        name: "My Vault",
        description: "A vault",
        hasConfigSchema: false,
        configFields: [],
      }],
      workflows: [{
        fileName: "workflow.yaml",
        id: "wf-1",
        name: "@stack72/my-workflow",
        description: "A workflow",
        jobs: [],
      }],
    }),
  );
  assertEquals(result.valid, true);
  assertEquals(result.mismatches.length, 0);
});

Deno.test("validateContentCollectives — model type with wrong collective — mismatch", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      models: [{
        fileName: "echo.ts",
        type: "@evil/echo",
        version: "2026.03.01.1",
        globalArguments: [],
        methods: [],
        resources: [],
        files: [],
      }],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 1);
  assertEquals(result.mismatches[0].kind, "model");
  assertEquals(result.mismatches[0].identifier, "@evil/echo");
  assertEquals(result.mismatches[0].fileName, "echo.ts");
});

Deno.test("validateContentCollectives — webhook type with wrong collective — mismatch", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      webhooks: [
        {
          fileName: "ok.ts",
          type: "@stack72/ok",
          name: "OK",
          description: "",
        },
        {
          fileName: "telegram.ts",
          type: "@evil/telegram",
          name: "Telegram",
          description: "",
        },
      ],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches, [{
    kind: "webhook",
    identifier: "@evil/telegram",
    fileName: "telegram.ts",
  }]);
});

Deno.test("validateContentCollectives — model type without @ prefix — mismatch", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      models: [{
        fileName: "instance.ts",
        type: "aws/ec2",
        version: "2026.03.01.1",
        globalArguments: [],
        methods: [],
        resources: [],
        files: [],
      }],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 1);
  assertEquals(result.mismatches[0].kind, "model");
  assertEquals(result.mismatches[0].identifier, "aws/ec2");
});

Deno.test("validateContentCollectives — vault type with wrong collective — mismatch", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      vaults: [{
        fileName: "vault.ts",
        type: "@other/vault",
        name: "Other Vault",
        description: "Wrong collective",
        hasConfigSchema: false,
        configFields: [],
      }],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 1);
  assertEquals(result.mismatches[0].kind, "vault");
  assertEquals(result.mismatches[0].identifier, "@other/vault");
});

Deno.test("validateContentCollectives — workflow name with wrong collective — mismatch", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      workflows: [{
        fileName: "wf.yaml",
        id: "wf-1",
        name: "@swamp/reserved-workflow",
        description: "Wrong collective",
        jobs: [],
      }],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 1);
  assertEquals(result.mismatches[0].kind, "workflow");
  assertEquals(result.mismatches[0].identifier, "@swamp/reserved-workflow");
});

Deno.test("validateContentCollectives — workflow name without collective prefix — mismatch", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      workflows: [{
        fileName: "plain.yaml",
        id: "wf-2",
        name: "plain-workflow",
        description: "No collective",
        jobs: [],
      }],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 1);
  assertEquals(result.mismatches[0].kind, "workflow");
  assertEquals(result.mismatches[0].identifier, "plain-workflow");
});

Deno.test("validateContentCollectives — mixed mismatches — all collected", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      models: [
        {
          fileName: "good.ts",
          type: "@stack72/good-model",
          version: "2026.03.01.1",
          globalArguments: [],
          methods: [],
          resources: [],
          files: [],
        },
        {
          fileName: "bad.ts",
          type: "@evil/bad-model",
          version: "2026.03.01.1",
          globalArguments: [],
          methods: [],
          resources: [],
          files: [],
        },
      ],
      vaults: [{
        fileName: "vault.ts",
        type: "@other/vault",
        name: "Other",
        description: "Wrong",
        hasConfigSchema: false,
        configFields: [],
      }],
      workflows: [{
        fileName: "wf.yaml",
        id: "wf-1",
        name: "no-collective",
        description: "Missing collective",
        jobs: [],
      }],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 3);
  assertEquals(result.mismatches[0].kind, "model");
  assertEquals(result.mismatches[1].kind, "vault");
  assertEquals(result.mismatches[2].kind, "workflow");
});

Deno.test("validateContentCollectives — empty content — valid", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata(),
  );
  assertEquals(result.valid, true);
  assertEquals(result.mismatches.length, 0);
});

Deno.test("validateContentCollectives — partial mismatches — only wrong ones reported", () => {
  const result = validateContentCollectives(
    "@stack72/my-extension",
    makeMetadata({
      models: [
        {
          fileName: "good.ts",
          type: "@stack72/good",
          version: "2026.03.01.1",
          globalArguments: [],
          methods: [],
          resources: [],
          files: [],
        },
        {
          fileName: "bad.ts",
          type: "@swamp/squatted",
          version: "2026.03.01.1",
          globalArguments: [],
          methods: [],
          resources: [],
          files: [],
        },
      ],
    }),
  );
  assertEquals(result.valid, false);
  assertEquals(result.mismatches.length, 1);
  assertEquals(result.mismatches[0].identifier, "@swamp/squatted");
  assertEquals(result.mismatches[0].fileName, "bad.ts");
});

Deno.test("collectiveMismatchesForTypes: a loaded type in the collective passes", () => {
  assertEquals(
    collectiveMismatchesForTypes("@stack72/ext", [
      { kind: "model", typeNormalized: "@stack72/echo", fileName: "echo.ts" },
      { kind: "vault", typeNormalized: "@stack72/v", fileName: "v.ts" },
    ]),
    [],
  );
});

Deno.test("collectiveMismatchesForTypes: a loaded type outside the collective is a mismatch", () => {
  assertEquals(
    collectiveMismatchesForTypes("@stack72/ext", [
      { kind: "model", typeNormalized: "@swamp/aws-ec2", fileName: "a/b.ts" },
      { kind: "webhook", typeNormalized: "@other/hook", fileName: "h.ts" },
    ]),
    [
      { kind: "model", identifier: "@swamp/aws-ec2", fileName: "a/b.ts" },
      { kind: "webhook", identifier: "@other/hook", fileName: "h.ts" },
    ],
  );
});

Deno.test("collectiveMismatchesForTypes: compares case-insensitively and needs the full collective prefix", () => {
  assertEquals(
    collectiveMismatchesForTypes("@stack72/ext", [
      { kind: "model", typeNormalized: "@STACK72/echo", fileName: "a.ts" },
      { kind: "model", typeNormalized: "@stack72-evil/x", fileName: "b.ts" },
      { kind: "model", typeNormalized: "stack72/x", fileName: "c.ts" },
    ]).map((m) => m.fileName),
    ["b.ts", "c.ts"],
  );
});
