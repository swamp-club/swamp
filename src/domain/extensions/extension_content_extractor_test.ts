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
import { stringify as stringifyYaml } from "@std/yaml";
import {
  extractContentMetadata,
  extractDatastoreFromSource,
  extractVaultFromSource,
  readMethodListing,
} from "./extension_content_extractor.ts";

Deno.test("extractContentMetadata returns empty for no inputs", async () => {
  const result = await extractContentMetadata([], "/tmp/models", []);
  assertEquals(result, {
    models: [],
    extensions: [],
    workflows: [],
    vaults: [],
    datastores: [],
    reports: [],
    webhooks: [],
    auditSinks: [],
    skills: [],
  });
});

Deno.test("extractContentMetadata extracts model type from ModelType.create", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "instance.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { ModelType } from "../../model_type.ts";',
        'const MY_TYPE = ModelType.create("aws/ec2-instance");',
        "export const model = {",
        "  type: MY_TYPE,",
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    start: {",
        '      description: "Start the EC2 instance",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].type, "aws/ec2-instance");
    assertEquals(result.models[0].version, "2026.03.01.1");
    assertEquals(result.models[0].fileName, "instance.ts");
    assertEquals(result.models[0].globalArguments, []);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts version from model export, not earlier literals", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "card.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'const SCHEMA_TEMPLATE = { version: "1.0.0", fields: [] };',
        "",
        "export const model = {",
        '  type: "@test/card",',
        '  version: "2026.05.26.1",',
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].version, "2026.05.26.1");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts model type from string literal", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "echo.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "@test/echo",',
        '  version: "2026.02.27.1",',
        "  methods: {",
        "    run: {",
        '      description: "Run echo",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].type, "@test/echo");
    assertEquals(result.models[0].version, "2026.02.27.1");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts methods with descriptions", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "ec2.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "aws/ec2",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    start: {",
        '      description: "Start the instance",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "    stop: {",
        '      description: "Stop the instance",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models[0].methods.length, 2);
    assertEquals(result.models[0].methods[0].name, "start");
    assertEquals(
      result.models[0].methods[0].description,
      "Start the instance",
    );
    assertEquals(result.models[0].methods[1].name, "stop");
    assertEquals(result.models[0].methods[1].description, "Stop the instance");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts method arguments from inline z.object", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "shell.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "command/shell",',
        '  version: "2026.02.09.1",',
        "  methods: {",
        "    execute: {",
        '      description: "Execute a shell command",',
        "      arguments: z.object({",
        '        run: z.string().min(1).describe("The command to execute"),',
        '        workingDir: z.string().optional().describe("Working directory"),',
        "      }),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    const method = result.models[0].methods[0];
    assertEquals(method.arguments.length, 2);
    assertEquals(method.arguments[0].name, "run");
    assertEquals(method.arguments[0].type, "string");
    assertEquals(method.arguments[0].description, "The command to execute");
    assertEquals(method.arguments[0].required, true);
    assertEquals(method.arguments[1].name, "workingDir");
    assertEquals(method.arguments[1].type, "string");
    assertEquals(method.arguments[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts method arguments from named schema", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "const InputSchema = z.object({",
        '  name: z.string().describe("Resource name"),',
        '  count: z.number().optional().describe("Instance count"),',
        "});",
        "export const model = {",
        '  type: "test/named-args",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    create: {",
        '      description: "Create resource",',
        "      arguments: InputSchema,",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    const method = result.models[0].methods[0];
    assertEquals(method.arguments.length, 2);
    assertEquals(method.arguments[0].name, "name");
    assertEquals(method.arguments[0].type, "string");
    assertEquals(method.arguments[0].required, true);
    assertEquals(method.arguments[1].name, "count");
    assertEquals(method.arguments[1].type, "number");
    assertEquals(method.arguments[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts resources", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/resources",',
        '  version: "2026.03.01.1",',
        "  resources: {",
        '    "result": {',
        '      description: "Execution result",',
        "      schema: z.object({}),",
        '      lifetime: "infinite",',
        "      garbageCollection: 10,",
        "    },",
        "  },",
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models[0].resources.length, 1);
    assertEquals(result.models[0].resources[0].key, "result");
    assertEquals(
      result.models[0].resources[0].description,
      "Execution result",
    );
    assertEquals(result.models[0].resources[0].lifetime, "infinite");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts files", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/files",',
        '  version: "2026.03.01.1",',
        "  files: {",
        '    "log": {',
        '      description: "Command output log",',
        '      contentType: "text/plain",',
        '      lifetime: "infinite",',
        "      garbageCollection: 10,",
        "    },",
        "  },",
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models[0].files.length, 1);
    assertEquals(result.models[0].files[0].key, "log");
    assertEquals(result.models[0].files[0].description, "Command output log");
    assertEquals(result.models[0].files[0].contentType, "text/plain");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips model without type", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "helper.ts");
    await Deno.writeTextFile(
      modelFile,
      "export const helper = () => 42;\n",
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata parses workflow YAML", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const wfFile = join(tmpDir, "workflow.yaml");
    await Deno.writeTextFile(
      wfFile,
      stringifyYaml({
        id: "abc-123",
        name: "test-workflow",
        description: "A test workflow",
        version: 1,
        jobs: [{
          name: "main-job",
          description: "The main job",
          steps: [{
            name: "step-one",
            description: "First step",
            task: {
              type: "model_method",
              modelIdOrName: "my-model",
              methodName: "execute",
            },
          }],
        }],
      }),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [{ sourcePath: wfFile, archiveName: "workflow.yaml" }],
    );
    assertEquals(result.workflows.length, 1);
    assertEquals(result.workflows[0].fileName, "workflow.yaml");
    assertEquals(result.workflows[0].id, "abc-123");
    assertEquals(result.workflows[0].name, "test-workflow");
    assertEquals(result.workflows[0].description, "A test workflow");
    assertEquals(result.workflows[0].jobs.length, 1);
    assertEquals(result.workflows[0].jobs[0].name, "main-job");
    assertEquals(result.workflows[0].jobs[0].description, "The main job");
    assertEquals(result.workflows[0].jobs[0].steps.length, 1);
    assertEquals(result.workflows[0].jobs[0].steps[0].name, "step-one");
    assertEquals(result.workflows[0].jobs[0].steps[0].taskType, "model_method");
    assertEquals(
      result.workflows[0].jobs[0].steps[0].modelIdOrName,
      "my-model",
    );
    assertEquals(result.workflows[0].jobs[0].steps[0].methodName, "execute");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata parses workflow with multiple jobs and steps", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const wfFile = join(tmpDir, "multi.yaml");
    await Deno.writeTextFile(
      wfFile,
      stringifyYaml({
        id: "multi-123",
        name: "multi-workflow",
        description: "Multi-job workflow",
        version: 1,
        jobs: [
          {
            name: "setup",
            description: "Setup phase",
            steps: [
              {
                name: "init",
                description: "Initialize",
                task: {
                  type: "model_method",
                  modelIdOrName: "setup-model",
                  methodName: "init",
                },
              },
            ],
          },
          {
            name: "deploy",
            description: "Deploy phase",
            steps: [
              {
                name: "build",
                description: "Build artifacts",
                task: {
                  type: "model_method",
                  modelIdOrName: "build-model",
                  methodName: "build",
                },
              },
              {
                name: "push",
                description: "Push to registry",
                task: {
                  type: "model_method",
                  modelIdOrName: "push-model",
                  methodName: "push",
                },
              },
            ],
          },
        ],
      }),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [{ sourcePath: wfFile, archiveName: "multi.yaml" }],
    );
    assertEquals(result.workflows[0].fileName, "multi.yaml");
    assertEquals(result.workflows[0].jobs.length, 2);
    assertEquals(result.workflows[0].jobs[0].steps.length, 1);
    assertEquals(result.workflows[0].jobs[1].steps.length, 2);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips unparseable files gracefully", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const goodModel = join(modelsDir, "good.ts");
    await Deno.writeTextFile(
      goodModel,
      [
        "export const model = {",
        '  type: "test/good",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const badModel = join(modelsDir, "nonexistent.ts");

    const goodWf = join(tmpDir, "good.yaml");
    await Deno.writeTextFile(
      goodWf,
      stringifyYaml({
        id: "wf-1",
        name: "good-workflow",
        version: 1,
        jobs: [{
          name: "main",
          steps: [{
            name: "run",
            task: {
              type: "model_method",
              modelIdOrName: "m",
              methodName: "r",
            },
          }],
        }],
      }),
    );

    const badWf = join(tmpDir, "nonexistent.yaml");

    const result = await extractContentMetadata(
      [goodModel, badModel],
      modelsDir,
      [
        { sourcePath: goodWf, archiveName: "good.yaml" },
        { sourcePath: badWf, archiveName: "bad.yaml" },
      ],
    );

    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].type, "test/good");
    assertEquals(result.workflows.length, 1);
    assertEquals(result.workflows[0].fileName, "good.yaml");
    assertEquals(result.workflows[0].name, "good-workflow");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata preserves relative path for nested models", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    const subDir = join(modelsDir, "aws", "ec2");
    await Deno.mkdir(subDir, { recursive: true });

    const modelFile = join(subDir, "instance.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        "export const model = {",
        '  type: "aws/ec2-instance",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    start: {",
        '      description: "Start",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    // Forward slashes on every OS: the registry receives this verbatim.
    assertEquals(result.models[0].fileName, "aws/ec2/instance.ts");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata handles nested parens in zod types like z.record", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/nested-parens",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    run: {",
        '      description: "Run it",',
        "      arguments: z.object({",
        '        name: z.string().describe("The name"),',
        '        env: z.record(z.string(), z.string()).optional().describe("Environment vars"),',
        "      }),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    const method = result.models[0].methods[0];
    assertEquals(method.arguments.length, 2);
    assertEquals(method.arguments[0].name, "name");
    assertEquals(method.arguments[0].required, true);
    assertEquals(method.arguments[1].name, "env");
    assertEquals(method.arguments[1].type, "record");
    assertEquals(method.arguments[1].description, "Environment vars");
    assertEquals(method.arguments[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips workflow YAML without name", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const wfFile = join(tmpDir, "bad-wf.yaml");
    await Deno.writeTextFile(
      wfFile,
      stringifyYaml({
        id: "no-name",
        version: 1,
        jobs: [],
      }),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [{ sourcePath: wfFile, archiveName: "bad-wf.yaml" }],
    );
    assertEquals(result.workflows.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts globalArguments from inline z.object", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/global-args",',
        '  version: "2026.03.01.1",',
        "  globalArguments: z.object({",
        '    region: z.string().describe("AWS region"),',
        '    profile: z.string().optional().describe("AWS profile"),',
        "  }),",
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models[0].globalArguments.length, 2);
    assertEquals(result.models[0].globalArguments[0].name, "region");
    assertEquals(result.models[0].globalArguments[0].type, "string");
    assertEquals(result.models[0].globalArguments[0].required, true);
    assertEquals(result.models[0].globalArguments[1].name, "profile");
    assertEquals(result.models[0].globalArguments[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata marks a global argument sensitive only when its schema does", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/sensitive-args",',
        '  version: "2026.03.01.1",',
        "  globalArguments: z.object({",
        '    url: z.string().describe("Base URL"),',
        "    token: z.string().min(1).meta({ sensitive: true })",
        '      .describe("Identity token"),',
        '    note: z.string().describe("sensitive: true is just text here"),',
        "    flag: z.string().meta({ sensitive: false }),",
        "  }),",
        "  methods: {},",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    const args = result.models[0].globalArguments;
    assertEquals(args.map((a) => [a.name, a.sensitive]), [
      ["url", undefined],
      ["token", true],
      ["note", undefined],
      ["flag", undefined],
    ]);
    assertEquals("sensitive" in args[0], false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts globalArguments from named schema reference", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "const GlobalArgs = z.object({",
        '  accountId: z.string().describe("AWS account ID"),',
        "});",
        "export const model = {",
        '  type: "test/named-global",',
        '  version: "2026.03.01.1",',
        "  globalArguments: GlobalArgs,",
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models[0].globalArguments.length, 1);
    assertEquals(result.models[0].globalArguments[0].name, "accountId");
    assertEquals(result.models[0].globalArguments[0].type, "string");
    assertEquals(
      result.models[0].globalArguments[0].description,
      "AWS account ID",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts vault type, name, and description", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "hashicorp.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod";',
        "export const vault = {",
        '  type: "@hashicorp/vault",',
        '  name: "HashiCorp Vault",',
        '  description: "KV v2 secrets engine via HTTP API.",',
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(result.vaults.length, 1);
    assertEquals(result.vaults[0].type, "@hashicorp/vault");
    assertEquals(result.vaults[0].name, "HashiCorp Vault");
    assertEquals(
      result.vaults[0].description,
      "KV v2 secrets engine via HTTP API.",
    );
    assertEquals(result.vaults[0].hasConfigSchema, false);
    assertEquals(result.vaults[0].configFields, []);
    assertEquals(result.vaults[0].fileName, "hashicorp.ts");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts vault configSchema fields", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "custom.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod";',
        "export const vault = {",
        '  type: "@myorg/custom",',
        '  name: "Custom Vault",',
        '  description: "A custom vault provider.",',
        "  configSchema: z.object({",
        '    address: z.string().url().describe("Server address"),',
        '    token_env: z.string().optional().describe("Token env var"),',
        "  }),",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(result.vaults[0].hasConfigSchema, true);
    assertEquals(result.vaults[0].configFields.length, 2);
    assertEquals(result.vaults[0].configFields[0].name, "address");
    assertEquals(result.vaults[0].configFields[0].type, "string");
    assertEquals(result.vaults[0].configFields[0].required, true);
    assertEquals(result.vaults[0].configFields[1].name, "token_env");
    assertEquals(result.vaults[0].configFields[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts vault configSchema descriptions with chained validators", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "onepassword.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod@4.3.6";',
        "export const vault = {",
        '  type: "@swampadmin/1password",',
        '  name: "1Password",',
        "  description:",
        '    "1Password vault provider. Uses the 1Password CLI (op) for secret operations.",',
        "  configSchema: z.object({",
        "    op_vault: z.string()",
        '      .min(1, "Vault name is required")',
        "      .describe(\"The 1Password vault to use, e.g. 'Private' or 'Shared'\"),",
        "    op_account: z.string()",
        "      .optional()",
        '      .describe("Account shorthand, UUID, or sign-in address"),',
        "  }),",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(result.vaults.length, 1);
    assertEquals(result.vaults[0].configFields.length, 2);

    const opVault = result.vaults[0].configFields.find(
      (f) => f.name === "op_vault",
    )!;
    assertEquals(opVault.type, "string");
    assertEquals(opVault.required, true);
    assertEquals(
      opVault.description,
      "The 1Password vault to use, e.g. 'Private' or 'Shared'",
    );

    const opAccount = result.vaults[0].configFields.find(
      (f) => f.name === "op_account",
    )!;
    assertEquals(opAccount.type, "string");
    assertEquals(opAccount.required, false);
    assertEquals(
      opAccount.description,
      "Account shorthand, UUID, or sign-in address",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts vault configSchema from shorthand syntax", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "shorthand.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod";',
        "const configSchema = z.object({",
        '  address: z.string().describe("Server address"),',
        '  token: z.string().optional().describe("Auth token"),',
        "});",
        "export const vault = {",
        '  type: "@myorg/shorthand",',
        '  name: "Shorthand Vault",',
        '  description: "Uses shorthand configSchema.",',
        "  configSchema,",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(result.vaults[0].hasConfigSchema, true);
    assertEquals(result.vaults[0].configFields.length, 2);
    assertEquals(result.vaults[0].configFields[0].name, "address");
    assertEquals(result.vaults[0].configFields[0].type, "string");
    assertEquals(result.vaults[0].configFields[0].required, true);
    assertEquals(result.vaults[0].configFields[1].name, "token");
    assertEquals(result.vaults[0].configFields[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips vault file without vault export", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "helper.ts");
    await Deno.writeTextFile(
      vaultFile,
      "export const helper = () => 42;\n",
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(result.vaults.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips vault without type", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "bad.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        "export const vault = {",
        '  name: "Bad Vault",',
        '  description: "Missing type field.",',
        "  createProvider(name: string) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(result.vaults.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts webhook type, name, and description", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const webhooksDir = join(tmpDir, "webhooks");
    await Deno.mkdir(webhooksDir, { recursive: true });

    const webhookFile = join(webhooksDir, "telegram.ts");
    await Deno.writeTextFile(
      webhookFile,
      [
        "export const webhook = {",
        '  type: "@myorg/telegram",',
        '  name: "Telegram",',
        '  description: "Telegram bot updates.",',
        "  createHandler(config: Record<string, unknown>) {",
        '    return { signatureHeader: "x", requiredHeaders: [], verify: () => true };',
        "  },",
        "};",
      ].join("\n"),
    );
    const notWebhook = join(webhooksDir, "other.ts");
    await Deno.writeTextFile(
      notWebhook,
      'export const webhook = { type: "@myorg/other" };',
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [],
      "",
      [],
      "",
      [webhookFile, notWebhook],
      webhooksDir,
    );
    assertEquals(result.webhooks, [{
      fileName: "telegram.ts",
      type: "@myorg/telegram",
      name: "Telegram",
      description: "Telegram bot updates.",
    }]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts webhook with a type annotation", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const webhooksDir = join(tmpDir, "webhooks");
    await Deno.mkdir(webhooksDir, { recursive: true });

    const webhookFile = join(webhooksDir, "typed.ts");
    await Deno.writeTextFile(
      webhookFile,
      [
        'import type { WebhookExport } from "@swamp-club/swamp-testing";',
        "export const webhook: WebhookExport = {",
        '  type: "@otherorg/typed",',
        '  createHandler: () => ({ signatureHeader: "x", requiredHeaders: [], verify: () => true }),',
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [],
      "",
      [],
      "",
      [webhookFile],
      webhooksDir,
    );
    assertEquals(result.webhooks, [{
      fileName: "typed.ts",
      type: "@otherorg/typed",
      name: "",
      description: "",
    }]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts audit sink type, name, and description", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const auditSinksDir = join(tmpDir, "auditSinks");
    await Deno.mkdir(auditSinksDir, { recursive: true });

    const auditSinkFile = join(auditSinksDir, "kafka.ts");
    await Deno.writeTextFile(
      auditSinkFile,
      [
        "export const auditSink = {",
        '  type: "@myorg/kafka",',
        '  name: "Kafka",',
        '  description: "Kafka topic.",',
        "  createSink(config: Record<string, unknown>) {",
        "    return { write: () => {} };",
        "  },",
        "};",
      ].join("\n"),
    );
    const notAuditSink = join(auditSinksDir, "other.ts");
    await Deno.writeTextFile(
      notAuditSink,
      'export const auditSink = { type: "@myorg/other" };',
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [],
      "",
      [],
      "",
      [],
      "",
      [auditSinkFile, notAuditSink],
      auditSinksDir,
    );
    assertEquals(result.auditSinks, [{
      fileName: "kafka.ts",
      type: "@myorg/kafka",
      name: "Kafka",
      description: "Kafka topic.",
    }]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts event source type, name, and description", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const eventSourcesDir = join(tmpDir, "eventSources");
    await Deno.mkdir(eventSourcesDir, { recursive: true });

    const eventSourceFile = join(eventSourcesDir, "kafka.ts");
    await Deno.writeTextFile(
      eventSourceFile,
      [
        "export const eventSource = {",
        '  type: "@myorg/kafka",',
        '  name: "Kafka",',
        '  description: "Kafka topic.",',
        "  create(config: Record<string, unknown>) {",
        "    return { run: () => Promise.resolve() };",
        "  },",
        "};",
      ].join("\n"),
    );
    const notEventSource = join(eventSourcesDir, "other.ts");
    await Deno.writeTextFile(
      notEventSource,
      'const create = () => {};\nexport const eventSource = { type: "@myorg/other" };',
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [],
      "",
      [],
      "",
      [],
      "",
      [],
      "",
      [eventSourceFile, notEventSource],
      eventSourcesDir,
    );
    assertEquals(result.eventSources, [{
      fileName: "kafka.ts",
      type: "@myorg/kafka",
      name: "Kafka",
      description: "Kafka topic.",
    }]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts an event source whose create is a trailing shorthand", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, "queue.ts");
    await Deno.writeTextFile(
      file,
      "const create = () => ({ run: () => Promise.resolve() });\n" +
        'export const eventSource = { type: "@myorg/queue", name: "Queue", description: "", create };\n',
    );
    const result = await extractContentMetadata(
      [],
      dir,
      [],
      [],
      "",
      [],
      "",
      [],
      "",
      [],
      "",
      [],
      "",
      [file],
      dir,
    );
    assertEquals(result.eventSources?.map((s) => s.type), ["@myorg/queue"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("extractContentMetadata lists no event sources when there are none", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const result = await extractContentMetadata([], tmpDir, []);
    assertEquals("eventSources" in result, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts audit sink with a type annotation", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const auditSinksDir = join(tmpDir, "auditSinks");
    await Deno.mkdir(auditSinksDir, { recursive: true });

    const auditSinkFile = join(auditSinksDir, "typed.ts");
    await Deno.writeTextFile(
      auditSinkFile,
      [
        'import type { AuditSinkExport } from "@swamp-club/swamp-testing";',
        "export const auditSink: AuditSinkExport = {",
        '  type: "@otherorg/typed",',
        "  createSink: () => ({ write: () => {} }),",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [],
      "",
      [],
      "",
      [],
      "",
      [auditSinkFile],
      auditSinksDir,
    );
    assertEquals(result.auditSinks, [{
      fileName: "typed.ts",
      type: "@otherorg/typed",
      name: "",
      description: "",
    }]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts datastore type, name, and description", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const datastoresDir = join(tmpDir, "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });

    const datastoreFile = join(datastoresDir, "postgres.ts");
    await Deno.writeTextFile(
      datastoreFile,
      [
        'import { z } from "npm:zod";',
        "export const datastore = {",
        '  type: "@myorg/postgres",',
        '  name: "PostgreSQL",',
        '  description: "PostgreSQL datastore provider.",',
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { query: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [datastoreFile],
      datastoresDir,
    );
    assertEquals(result.datastores.length, 1);
    assertEquals(result.datastores[0].type, "@myorg/postgres");
    assertEquals(result.datastores[0].name, "PostgreSQL");
    assertEquals(
      result.datastores[0].description,
      "PostgreSQL datastore provider.",
    );
    assertEquals(result.datastores[0].hasConfigSchema, false);
    assertEquals(result.datastores[0].configFields, []);
    assertEquals(result.datastores[0].fileName, "postgres.ts");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts datastore configSchema fields", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const datastoresDir = join(tmpDir, "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });

    const datastoreFile = join(datastoresDir, "custom.ts");
    await Deno.writeTextFile(
      datastoreFile,
      [
        'import { z } from "npm:zod";',
        "export const datastore = {",
        '  type: "@myorg/custom-store",',
        '  name: "Custom Store",',
        '  description: "A custom datastore provider.",',
        "  configSchema: z.object({",
        '    host: z.string().describe("Database host"),',
        '    port: z.number().optional().describe("Database port"),',
        "  }),",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { query: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [datastoreFile],
      datastoresDir,
    );
    assertEquals(result.datastores[0].hasConfigSchema, true);
    assertEquals(result.datastores[0].configFields.length, 2);
    assertEquals(result.datastores[0].configFields[0].name, "host");
    assertEquals(result.datastores[0].configFields[0].type, "string");
    assertEquals(result.datastores[0].configFields[0].required, true);
    assertEquals(result.datastores[0].configFields[1].name, "port");
    assertEquals(result.datastores[0].configFields[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata extracts datastore configSchema from shorthand syntax", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const datastoresDir = join(tmpDir, "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });

    const datastoreFile = join(datastoresDir, "shorthand.ts");
    await Deno.writeTextFile(
      datastoreFile,
      [
        'import { z } from "npm:zod";',
        "const configSchema = z.object({",
        '  connectionString: z.string().describe("Connection string"),',
        '  poolSize: z.number().optional().describe("Connection pool size"),',
        "});",
        "export const datastore = {",
        '  type: "@myorg/shorthand-store",',
        '  name: "Shorthand Store",',
        '  description: "Uses shorthand configSchema.",',
        "  configSchema,",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { query: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [datastoreFile],
      datastoresDir,
    );
    assertEquals(result.datastores[0].hasConfigSchema, true);
    assertEquals(result.datastores[0].configFields.length, 2);
    assertEquals(result.datastores[0].configFields[0].name, "connectionString");
    assertEquals(result.datastores[0].configFields[0].type, "string");
    assertEquals(result.datastores[0].configFields[0].required, true);
    assertEquals(result.datastores[0].configFields[1].name, "poolSize");
    assertEquals(result.datastores[0].configFields[1].required, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips datastore file without datastore export", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const datastoresDir = join(tmpDir, "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });

    const datastoreFile = join(datastoresDir, "helper.ts");
    await Deno.writeTextFile(
      datastoreFile,
      "export const helper = () => 42;\n",
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [datastoreFile],
      datastoresDir,
    );
    assertEquals(result.datastores.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata skips datastore without type", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const datastoresDir = join(tmpDir, "datastores");
    await Deno.mkdir(datastoresDir, { recursive: true });

    const datastoreFile = join(datastoresDir, "bad.ts");
    await Deno.writeTextFile(
      datastoreFile,
      [
        "export const datastore = {",
        '  name: "Bad Store",',
        '  description: "Missing type field.",',
        "  createProvider(name: string) {",
        "    return { query: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [],
      "",
      [datastoreFile],
      datastoresDir,
    );
    assertEquals(result.datastores.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: extracts methods from shorthand property", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "mymodel.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "const methods = {",
        "  list: {",
        '    description: "List resources",',
        "    arguments: z.object({}),",
        "    execute: async () => ({ dataHandles: [] }),",
        "  },",
        "  create: {",
        '    description: "Create a resource",',
        "    arguments: z.object({}),",
        "    execute: async () => ({ dataHandles: [] }),",
        "  },",
        "};",
        "export const model = {",
        '  type: "@test/mymodel",',
        '  version: "2026.03.26.1",',
        "  methods,",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].methods.length, 2);
    assertEquals(result.models[0].methods[0].name, "list");
    assertEquals(result.models[0].methods[0].description, "List resources");
    assertEquals(result.models[0].methods[1].name, "create");
    assertEquals(
      result.models[0].methods[1].description,
      "Create a resource",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: extracts methods from variable reference", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "refmodel.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "const myMethods = {",
        "  sync: {",
        '    description: "Sync data",',
        "    arguments: z.object({}),",
        "    execute: async () => ({ dataHandles: [] }),",
        "  },",
        "};",
        "export const model = {",
        '  type: "@test/refmodel",',
        '  version: "2026.03.26.1",',
        "  methods: myMethods,",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].methods.length, 1);
    assertEquals(result.models[0].methods[0].name, "sync");
    assertEquals(result.models[0].methods[0].description, "Sync data");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: ignores type: inside string literal before model export", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "organizer.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "",
        "// A const string that contains type: before the model export",
        'const PROMPT = "For Anime (type: \\"anime\\"):\\n" +',
        '  "List episodes by season.";',
        "",
        "export const model = {",
        '  type: "@keeb/mms/organizer",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    organize: {",
        '      description: "Organize media",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].type, "@keeb/mms/organizer");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: extracts extension with inline methods array", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const extFile = join(modelsDir, "grafana_ext.ts");
    await Deno.writeTextFile(
      extFile,
      [
        'import { z } from "npm:zod@4";',
        "export const extension = {",
        '  type: "@keeb/grafana/instance",',
        "  methods: [",
        "    {",
        "      queryLogs: {",
        '        description: "Query Grafana Loki logs",',
        "        arguments: z.object({",
        '          query: z.string().describe("LogQL query"),',
        "        }),",
        "        execute: async () => ({ dataHandles: [] }),",
        "      },",
        "    },",
        "  ],",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([extFile], modelsDir, []);
    assertEquals(result.models.length, 0);
    assertEquals(result.extensions.length, 1);
    assertEquals(result.extensions[0].extendsType, "@keeb/grafana/instance");
    assertEquals(result.extensions[0].fileName, "grafana_ext.ts");
    assertEquals(result.extensions[0].methods.length, 1);
    assertEquals(result.extensions[0].methods[0].name, "queryLogs");
    assertEquals(
      result.extensions[0].methods[0].description,
      "Query Grafana Loki logs",
    );
    assertEquals(result.extensions[0].methods[0].arguments.length, 1);
    assertEquals(result.extensions[0].methods[0].arguments[0].name, "query");
    assertEquals(result.extensions[0].methods[0].arguments[0].type, "string");
    assertEquals(result.extensions[0].methods[0].arguments[0].required, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: extracts extension with multiple methods", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const extFile = join(modelsDir, "multi_ext.ts");
    await Deno.writeTextFile(
      extFile,
      [
        'import { z } from "npm:zod@4";',
        "export const extension = {",
        '  type: "@other/service",',
        "  methods: [",
        "    {",
        "      methodA: {",
        '        description: "First method",',
        "        arguments: z.object({}),",
        "        execute: async () => ({ dataHandles: [] }),",
        "      },",
        "    },",
        "    {",
        "      methodB: {",
        '        description: "Second method",',
        "        arguments: z.object({}),",
        "        execute: async () => ({ dataHandles: [] }),",
        "      },",
        "    },",
        "  ],",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([extFile], modelsDir, []);
    assertEquals(result.extensions.length, 1);
    assertEquals(result.extensions[0].extendsType, "@other/service");
    assertEquals(result.extensions[0].methods.length, 2);
    assertEquals(result.extensions[0].methods[0].name, "methodA");
    assertEquals(result.extensions[0].methods[1].name, "methodB");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: skips extension without type", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const extFile = join(modelsDir, "bad_ext.ts");
    await Deno.writeTextFile(
      extFile,
      [
        'import { z } from "npm:zod@4";',
        "export const extension = {",
        "  methods: [",
        "    {",
        "      run: {",
        '        description: "Run",',
        "        arguments: z.object({}),",
        "        execute: async () => ({ dataHandles: [] }),",
        "      },",
        "    },",
        "  ],",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([extFile], modelsDir, []);
    assertEquals(result.extensions.length, 0);
    assertEquals(result.models.length, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: extracts both models and extensions from same file list", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "instance.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        "export const model = {",
        '  type: "@test/instance",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({}),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const extFile = join(modelsDir, "ext.ts");
    await Deno.writeTextFile(
      extFile,
      [
        'import { z } from "npm:zod@4";',
        "export const extension = {",
        '  type: "@test/instance",',
        "  methods: [",
        "    {",
        "      extra: {",
        '        description: "Extra method",',
        "        arguments: z.object({}),",
        "        execute: async () => ({ dataHandles: [] }),",
        "      },",
        "    },",
        "  ],",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [modelFile, extFile],
      modelsDir,
      [],
    );
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].type, "@test/instance");
    assertEquals(result.extensions.length, 1);
    assertEquals(result.extensions[0].extendsType, "@test/instance");
    assertEquals(result.extensions[0].methods[0].name, "extra");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: ignores type: inside template literal in method", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "organizer2.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "",
        "export const model = {",
        '  type: "@keeb/mms/organizer",',
        '  version: "2026.03.01.1",',
        "  methods: {",
        "    organize: {",
        '      description: "Organize media",',
        "      arguments: z.object({}),",
        "      execute: async () => {",
        "        const prompt = `",
        '**For Anime (type: "anime"):**',
        "List episodes by season.`,",
        "        return { dataHandles: [] };",
        "      },",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    assertEquals(result.models.length, 1);
    assertEquals(result.models[0].type, "@keeb/mms/organizer");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

async function extractFromSource(lines: string[]) {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const file = join(modelsDir, "model.ts");
    await Deno.writeTextFile(file, lines.join("\n"));
    return await extractContentMetadata([file], modelsDir, []);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
}

function methodNames(result: Awaited<ReturnType<typeof extractFromSource>>) {
  return result.models[0].methods.map((m) => m.name);
}

Deno.test("extractContentMetadata: lists methods with double- and single-quoted keys", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/quoted",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    list: {",
    '      description: "List items",',
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    '    "list-subscriptions": {',
    '      description: "List subscriptions",',
    "      arguments: z.object({",
    '        source: z.string().describe("Source id"),',
    "      }),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "    'force-run': {",
    "      description: 'Force a run',",
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  const methods = result.models[0].methods;
  assertEquals(methodNames(result), [
    "list",
    "list-subscriptions",
    "force-run",
  ]);
  assertEquals(methods[1].description, "List subscriptions");
  assertEquals(methods[1].arguments.map((a) => a.name), ["source"]);
  assertEquals(methods[2].description, "Force a run");
});

Deno.test("extractContentMetadata: does not list objects nested inside a method", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/nested",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    create: {",
    "      checks: {",
    '        "duplicate-check": {',
    '          description: "Reject duplicates",',
    "          execute: () => Promise.resolve({ pass: true }),",
    "        },",
    "      },",
    '      description: "Create an audience",',
    "      arguments: z.object({}),",
    "      execute: () => {",
    "        const result = { inner: { description: 'not a method' } };",
    "        return Promise.resolve(result);",
    "      },",
    "    },",
    "    update: {",
    '      description: "Update an audience",',
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  assertEquals(methodNames(result), ["create", "update"]);
  assertEquals(result.models[0].methods[0].description, "Create an audience");
});

Deno.test("extractContentMetadata: lists a method whose description is not a string literal", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    'const DESCRIPTION = "Synced";',
    "export const model = {",
    '  type: "@test/nonliteral",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    sync: {",
    "      description: DESCRIPTION,",
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  assertEquals(methodNames(result), ["sync"]);
  assertEquals(result.models[0].methods[0].description, "");
});

Deno.test("extractContentMetadata: keeps the first literal of a concatenated description", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/concat",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    login: {",
    "      description:",
    '        "Log into a registry. " +',
    '        "The password is never logged.",',
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "    push: {",
    "      description: `Push an image`,",
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  const methods = result.models[0].methods;
  assertEquals(methods[0].description, "Log into a registry. ");
  assertEquals(methods[1].description, "Push an image");
});

Deno.test("extractContentMetadata: skips computed keys and comments, and lists shorthand and factory-call keys by name", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    'const KEY = "computed";',
    "const shared = {};",
    "const helper = {};",
    "export const model = {",
    '  type: "@test/skips",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    ...shared,",
    "    [KEY]: {",
    '      description: "Computed",',
    "      execute: () => Promise.resolve({}),",
    "    },",
    "    helper,",
    "    made: makeMethod(spec, {",
    '      checks: { description: "inside a call" },',
    "    }),",
    '    // old: { description: "commented out" },',
    '    /* older: { description: "block comment" }, */',
    "    run: {",
    '      description: "Run it",',
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  assertEquals(methodNames(result), ["helper", "made", "run"]);
});

Deno.test("extractContentMetadata: regex literals and apostrophes in method bodies do not drop later methods", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/bodies",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    quote: {",
    '      description: "Escape quotes",',
    "      arguments: z.object({}),",
    "      execute: (args: { s: string }) => {",
    "        // don't let an apostrophe confuse the walker",
    '        const escaped = args.s.replace(/[\'"`]/g, "\\\\$&");',
    "        return Promise.resolve({ escaped });",
    "      },",
    "    },",
    '    "after-quote": {',
    '      description: "Runs after",',
    "      arguments: z.object({}),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  assertEquals(methodNames(result), ["quote", "after-quote"]);
});

Deno.test("extractContentMetadata: a method named as a suffix of another gets its own arguments", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/suffix",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    "    direct_predict: {",
    '      description: "direct predict",',
    "      arguments: z.object({",
    "        inputs: z.any().optional(),",
    "      }),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "    predict: {",
    '      description: "predict",',
    "      arguments: z.object({",
    "        instances: z.any().optional(),",
    "      }),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  const methods = result.models[0].methods;
  assertEquals(methods[0].arguments.map((a) => a.name), ["inputs"]);
  assertEquals(methods[1].arguments.map((a) => a.name), ["instances"]);
});

Deno.test("extractContentMetadata: lists quoted keys in a variable-referenced methods object", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "const segmentMethods = {",
    '  "list-rules": {',
    '    description: "List rules",',
    "    arguments: z.object({}),",
    "    execute: () => Promise.resolve({ dataHandles: [] }),",
    "  },",
    "  get: {",
    '    description: "Get one",',
    "    arguments: z.object({}),",
    "    execute: () => Promise.resolve({ dataHandles: [] }),",
    "  },",
    "};",
    "export const model = {",
    '  type: "@test/varref",',
    '  version: "2026.10.01.1",',
    "  methods: segmentMethods,",
    "};",
  ]);

  assertEquals(methodNames(result), ["list-rules", "get"]);
});

Deno.test("extractContentMetadata: extension methods array lists quoted keys and skips nested objects", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const extension = {",
    '  type: "@test/target",',
    "  methods: [",
    "    {",
    '      "query-logs": {',
    '        description: "Query logs",',
    "        arguments: z.object({}),",
    "        checks: {",
    '          "rate-limit": { description: "Rate limit check" },',
    "        },",
    "        execute: () => Promise.resolve({ dataHandles: [] }),",
    "      },",
    "    },",
    "    {",
    "      tail: {",
    '        description: "Tail logs",',
    "        arguments: z.object({}),",
    "        execute: () => Promise.resolve({ dataHandles: [] }),",
    "      },",
    "    },",
    "  ],",
    "};",
  ]);

  assertEquals(
    result.extensions[0].methods.map((m) => m.name),
    ["query-logs", "tail"],
  );
  assertEquals(result.extensions[0].methods[0].description, "Query logs");
});

Deno.test("extractContentMetadata: extracts quoted argument and globalArgument keys", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/quotedargs",',
    '  version: "2026.10.01.1",',
    "  globalArguments: z.object({",
    "    'api-url': z.string().describe(\"API URL\"),",
    "  }),",
    "  methods: {",
    "    run: {",
    '      description: "Run",',
    "      arguments: z.object({",
    '        "dry-run": z.boolean().optional(),',
    "        target: z.string(),",
    "      }),",
    "      execute: () => Promise.resolve({ dataHandles: [] }),",
    "    },",
    "  },",
    "};",
  ]);

  const model = result.models[0];
  assertEquals(model.globalArguments.map((a) => a.name), ["api-url"]);
  assertEquals(model.methods[0].arguments, [
    { name: "dry-run", type: "boolean", description: "", required: false },
    { name: "target", type: "string", description: "", required: true },
  ]);
});

Deno.test("extractContentMetadata: lists every method of a container-image shaped model", async () => {
  const body = Array.from(
    { length: 40 },
    (_, i) => `        const step${i} = { stage: ${i}, flags: ["--x"] };`,
  );
  const method = (key: string, description: string) => [
    `    ${key}: {`,
    `      description: "${description}",`,
    "      arguments: z.object({}),",
    "      execute: () => {",
    ...body,
    "        return Promise.resolve({ dataHandles: [] });",
    "      },",
    "    },",
  ];
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/container-image",',
    '  version: "2026.10.01.1",',
    "  methods: {",
    ...method("validate", "Validate"),
    ...method("build", "Build"),
    ...method("run", "Run"),
    ...method("login", "Login"),
    ...method("push", "Push"),
    ...method('"multi-platform-build"', "Multi-platform build"),
    "  },",
    "};",
  ]);

  assertEquals(methodNames(result), [
    "validate",
    "build",
    "run",
    "login",
    "push",
    "multi-platform-build",
  ]);
});

function modelWithFirstMethodBody(body: string): string[] {
  return [
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/braces",',
    '  version: "2026.10.02.1",',
    "  methods: {",
    "    first: {",
    '      description: "First",',
    "      arguments: z.object({ a: z.string() }),",
    "      execute: async (args) => {",
    `        ${body}`,
    "      },",
    "    },",
    "    second: {",
    '      description: "Second",',
    "      arguments: z.object({ b: z.string() }),",
    "    },",
    '    third: { description: "Third" },',
    "  },",
    "  resources: {",
    '    out: { description: "Output", lifetime: "persistent" },',
    "  },",
    "};",
  ];
}

const UNPAIRED_BRACE_BODIES: Record<string, string> = {
  "an open brace in a double-quoted string": 'log("{");',
  "a close brace in a single-quoted string": "log('}');",
  "a brace in a template literal": "log(`}${args.a}{`);",
  "a nested template in a template expression": "log(`a${`}`}b`);",
  "an object inside a template expression":
    "log(`${JSON.stringify({ x: 1 })}}`);",
  "a brace in a line comment": "// closes the block }",
  "a brace in a block comment": "/* { */",
  "a brace in a regex literal": "const re = /\\{/;",
  "a brace in a regex character class": "args.a.replace(/[{]/g, '');",
  "a quote in a regex literal": "args.a.replace(/'/g, '');",
  "a regex after return": "if (args.a) return /\\{/.test(args.a);",
  "a regex after typeof and case":
    "switch (typeof args.a) { case /\\}/.source: break; }",
  "a regex after an if header": "if (args.a) /\\{/.test(args.a);",
  "a regex after a for await header":
    "for await (const x of args.a) /\\{/.test(x);",
  "division after a call":
    "const r = Math.max(args.a.length, 1) / 2; const o = { r };",
  "division after an if-like call":
    "const r = notif(args.a) / 2 / 4; const o = { r };",
  "division by a property named like a keyword":
    "const r = args.return / 2; const o = { r };",
  "division beside braces":
    "const half = (args.a.length) / 2; const o = { half };",
  "an unterminated quote": 'const s = "oops\n;',
  "division after a postfix increment":
    "let i = 0; const r = i++ / 2; if (r) { log(r / 3); }",
  "division after a postfix decrement":
    "let n = 9; const r = n-- / 2; const o = { r: r / 4 };",
  "a regex after a binary plus following a postfix increment":
    "let i = 0; const s = i++ + /{/.source;",
};

for (const [label, body] of Object.entries(UNPAIRED_BRACE_BODIES)) {
  Deno.test(`extractContentMetadata: lists every method despite ${label}`, async () => {
    const result = await extractFromSource(modelWithFirstMethodBody(body));

    assertEquals(
      result.models[0].methods.map((m) => [
        m.name,
        m.arguments.map((a) => a.name),
      ]),
      [["first", ["a"]], ["second", ["b"]], ["third", []]],
    );
    assertEquals(result.models[0].resources.map((r) => r.key), ["out"]);
  });
}

Deno.test("extractContentMetadata: a brace in an expression-bodied entry value does not swallow later entries", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/arrows",',
    '  version: "2026.10.02.1",',
    "  methods: {",
    '    helper: makeMethod(/[{]/, "}"),',
    "    clean: {",
    '      execute: (a: string) => a.replace(/[{]/g, ""),',
    '      description: "Clean",',
    "      arguments: z.object({}),",
    "    },",
    "    after: {",
    '      description: "After",',
    "      arguments: z.object({}),",
    "    },",
    "  },",
    "};",
  ]);

  assertEquals(
    result.models[0].methods.map((m) => [m.name, m.description]),
    [["helper", ""], ["clean", "Clean"], ["after", "After"]],
  );
});

Deno.test("extractContentMetadata: lists every global argument when regex strings contain an escaped dollar-brace", async () => {
  const pattern = 'new RegExp("^(?:(?!\\\\$\\\\{[a-zA-Z]+:)[\\\\P{C}])+$")';
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "const GlobalArgsSchema = z.object({",
    `  name: z.string().regex(${pattern}).describe("Name"),`,
    `  goal: z.string().regex(${pattern}).optional().describe("Goal"),`,
    '  region: z.string().describe("Region"),',
    "});",
    "export const model = {",
    '  type: "@test/agent-goal",',
    '  version: "2026.10.02.1",',
    "  globalArguments: GlobalArgsSchema,",
    "  methods: {},",
    "};",
  ]);

  assertEquals(
    result.models[0].globalArguments.map((a) => [a.name, a.required]),
    [["name", true], ["goal", false], ["region", true]],
  );
});

Deno.test("extractContentMetadata: lists every global argument when a description has an extra closing brace", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const model = {",
    '  type: "@test/rateplans",',
    '  version: "2026.10.02.1",',
    "  globalArguments: z.object({",
    "    ranges: z.string().describe(",
    '      \'Ranges: ` { "start": 1, "end": 100 }, } ` then fees apply\',',
    "    ),",
    '    currency: z.string().describe("Currency"),',
    '    fee: z.number().optional().describe("Fee"),',
    "  }),",
    "  methods: {},",
    "};",
  ]);

  assertEquals(
    result.models[0].globalArguments.map((a) => a.name),
    ["ranges", "currency", "fee"],
  );
});

Deno.test("extractContentMetadata: extension methods array survives a brace in a string", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "export const extension = {",
    '  type: "@test/target",',
    "  methods: [",
    "    {",
    "      first: {",
    '        description: "First",',
    "        arguments: z.object({}),",
    '        execute: () => { log("}"); return Promise.resolve({ dataHandles: [] }); },',
    "      },",
    "    },",
    "    {",
    "      second: {",
    '        description: "Second",',
    "        arguments: z.object({}),",
    "        execute: () => Promise.resolve({ dataHandles: [] }),",
    "      },",
    "    },",
    "  ],",
    "};",
  ]);

  assertEquals(
    result.extensions[0].methods.map((m) => m.name),
    ["first", "second"],
  );
});

Deno.test("extractContentMetadata: vault configSchema survives a brace in a description", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });
    const vaultFile = join(vaultsDir, "braces.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod";',
        "export const vault = {",
        '  type: "@myorg/braces",',
        '  name: "Braces Vault",',
        '  description: "A vault with braces in its docs.",',
        "  configSchema: z.object({",
        '    path: z.string().describe("Secret path, opens with {"),',
        '    token_env: z.string().optional().describe("Token env var"),',
        "  }),",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(
      result.vaults[0].configFields.map((f) => f.name),
      ["path", "token_env"],
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata: unclosed regex-like slashes on one long line finish without a model", async () => {
  const result = await extractFromSource([
    'export const model = { type: "@test/slashes", version: "2026.10.02.1", methods: { a: { b: (' +
    "/[".repeat(500_000) + "}}",
  ]);

  assertEquals(result.models, []);
});

Deno.test("extractContentMetadata: deeply nested template expressions read as unterminated", async () => {
  const result = await extractFromSource([
    "export const model = {",
    '  type: "@test/deep",',
    '  version: "2026.10.02.1",',
    "  methods: { a: { x: " + "`${".repeat(200_000) + " } },",
    "};",
  ]);

  assertEquals(result.models, []);
});

Deno.test("extractContentMetadata marks defaulted, caught, nullish, prefaulted and z.optional() config fields as optional (swamp-club#3003)", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });

    const vaultFile = join(vaultsDir, "defaults.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod";',
        "export const vault = {",
        '  type: "@myorg/defaults",',
        '  name: "Defaults Vault",',
        '  description: "A vault whose config has defaults.",',
        "  configSchema: z.object({",
        '    region: z.string().default("us-east-1").describe("Region"),',
        "    retries: z.number().catch(3),",
        '    label: z.string().nullish().describe("Label"),',
        "    mode: z.optional(z.string()),",
        '    scope: z.string().prefault("all"),',
        '    token: z.string().min(1).describe("API token"),',
        "  }),",
        "  createProvider(name: string, config: Record<string, unknown>) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(
      result.vaults[0].configFields.map((f) => [f.name, f.required]),
      [
        ["region", false],
        ["retries", false],
        ["label", false],
        ["mode", false],
        ["scope", false],
        ["token", true],
      ],
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata marks a defaulted method argument as optional (swamp-club#3003)", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });

    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/defaulted-args",',
        '  version: "2026.10.05.1",',
        "  methods: {",
        "    run: {",
        '      description: "Run",',
        "      arguments: z.object({",
        '        name: z.string().describe("Name"),',
        '        count: z.number().default(1).describe("Count"),',
        "      }),",
        "      execute: async () => ({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    const method = result.models[0].methods[0];
    assertEquals(
      method.arguments.map((a) => [a.name, a.required]),
      [["name", true], ["count", false]],
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

function vaultFields(fields: string) {
  const vault = extractVaultFromSource(
    `export const vault = {\n  type: "@test/v",\n${fields}\n  createProvider: () => ({}),\n};\n`,
    "/repo/vaults/v.ts",
    "/repo/vaults",
  );
  return vault && { name: vault.name, description: vault.description };
}

Deno.test("extractVaultFromSource: reads name and description only at the top level of the definition", () => {
  assertEquals(
    vaultFields(
      `  name: label,\n  defaults: { name: "nested", description: "nested" },`,
    ),
    { name: "", description: "" },
  );
});

Deno.test("extractVaultFromSource: keeps a quote of the other kind inside a string", () => {
  assertEquals(
    vaultFields(`  name: "Bob's Vault",\n  description: 'Says "hello"',`),
    { name: "Bob's Vault", description: 'Says "hello"' },
  );
});

Deno.test("extractVaultFromSource: joins concatenated literals and decodes escapes", () => {
  assertEquals(
    vaultFields(
      String.raw`  name: "Says \"hi\"",` +
        `\n  description: "Long " + // why it is split\n    'description' /* tail */,`,
    ),
    { name: 'Says "hi"', description: "Long description" },
  );
});

Deno.test("extractVaultFromSource: a value that is not a constant string is left empty", () => {
  assertEquals(
    vaultFields(
      '  name: `Vault for ${region}`,\n  description: "Prefix " + rest,',
    ),
    { name: "", description: "" },
  );
});

Deno.test("extractVaultFromSource: ignores comments and type-only suffixes after a string", () => {
  assertEquals(
    vaultFields(
      `  name: "Foo" as const, // display name\n  description: "Desc" satisfies string, // note`,
    ),
    { name: "Foo", description: "Desc" },
  );
});

Deno.test("extractVaultFromSource: a last entry with no trailing comma and a trailing comment is read", () => {
  const vault = extractVaultFromSource(
    `export const vault = {\n  type: "@test/v",\n  createProvider: () => ({}),\n  description: "Desc" // note\n};\n`,
    "/repo/vaults/v.ts",
    "/repo/vaults",
  );
  assertEquals(vault?.description, "Desc");
});

Deno.test("extractVaultFromSource: a repeated key takes its last entry", () => {
  assertEquals(
    vaultFields(
      `  name: "First",\n  name: "Last",\n  description: "Kept",\n  description: computed,`,
    ),
    { name: "Last", description: "" },
  );
});

Deno.test("extractVaultFromSource: a template's CRLF line ending reads as a line feed", () => {
  assertEquals(
    vaultFields(
      '  name: "Plain",\r\n  description: `line one\r\nline two`,',
    ),
    { name: "Plain", description: "line one\nline two" },
  );
});

Deno.test("extractDatastoreFromSource: reads a constant name and description at the top level", () => {
  const datastore = extractDatastoreFromSource(
    `export const datastore = {\n  type: "@test/d",\n  name: "Custom " + "Store",\n  description: label,\n  createProvider: () => ({ name: "provider", description: "nested" }),\n};\n`,
    "/repo/datastores/d.ts",
    "/repo/datastores",
  );
  assertEquals(
    datastore && { name: datastore.name, description: datastore.description },
    { name: "Custom Store", description: "" },
  );
});

Deno.test("extractContentMetadata: never reads a symlinked source, so its target's type cannot reach the collective check (swamp-club#3420)", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const target = join(tmpDir, "target.ts");
    await Deno.writeTextFile(
      target,
      'export const model = { type: "@other/secret-name", version: "2026.03.01.1" };\n',
    );
    const link = join(modelsDir, "linked.ts");
    await Deno.symlink(target, link, { type: "file" });

    const result = await extractContentMetadata(
      [link],
      modelsDir,
      [],
      [link],
      modelsDir,
      [link],
      modelsDir,
      [link],
      modelsDir,
      [link],
      modelsDir,
    );

    assertEquals(JSON.stringify(result).includes("secret-name"), false);
    assertEquals(result.models, []);
    assertEquals(result.extensions, []);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

async function extractGlobalArguments(fields: string[]) {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        'const DESC = "a constant";',
        "export const model = {",
        '  type: "test/descriptions",',
        '  version: "2026.10.23.1",',
        "  globalArguments: z.object({",
        ...fields.map((f) => `    ${f},`),
        "  }),",
        "  methods: {},",
        "};",
      ].join("\n"),
    );
    const result = await extractContentMetadata([modelFile], modelsDir, []);
    return result.models[0].globalArguments;
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
}

Deno.test("extractContentMetadata reads a global argument description set through .meta", async () => {
  const args = await extractGlobalArguments([
    'appId: z.number().int().positive().meta({ description: "Steam app id" })',
    "quoted: z.string().meta({ \"description\": 'Quoted key', sensitive: true })",
    'later: z.string().meta({ title: "T", description: `Later key` })',
  ]);
  assertEquals(args.map((a) => [a.name, a.description, a.sensitive]), [
    ["appId", "Steam app id", undefined],
    ["quoted", "Quoted key", true],
    ["later", "Later key", undefined],
  ]);
});

Deno.test("extractContentMetadata reads a template literal description without interpolation", async () => {
  const args = await extractGlobalArguments([
    "plain: z.string().describe(`Plain template`)",
    "interpolated: z.string().describe(`Region ${DESC}`)",
    "constant: z.string().describe(DESC)",
    "metaConstant: z.string().meta({ description: DESC })",
  ]);
  assertEquals(args.map((a) => [a.name, a.description]), [
    ["plain", "Plain template"],
    ["interpolated", ""],
    ["constant", ""],
    ["metaConstant", ""],
  ]);
});

Deno.test("extractContentMetadata keeps a quoted describe first, and otherwise takes the last call that sets a description", async () => {
  const args = await extractGlobalArguments([
    'metaThenDescribe: z.string().meta({ foreignTemplate: true }).describe("Alert body")',
    // a quoted describe anywhere in the chain is read the same way, so
    // published descriptions do not change
    'describeThenMeta: z.string().describe("First").meta({ description: "Second" })',
    'nested: z.string().pipe(z.string().describe("Inner")).meta({ description: "Outer" })',
    'metaThenTemplate: z.string().meta({ description: "Meta" }).describe(`Template`)',
    'templateThenMeta: z.string().describe(`Template`).meta({ description: "Meta" })',
    'metaThenPlainMeta: z.string().meta({ description: "Kept" }).meta({ title: "x" })',
    'nestedMeta: z.string().meta({ examples: [{ description: "Example" }] })',
  ]);
  assertEquals(args.map((a) => [a.name, a.description]), [
    ["metaThenDescribe", "Alert body"],
    ["describeThenMeta", "First"],
    ["nested", "Inner"],
    ["metaThenTemplate", "Template"],
    ["templateThenMeta", "Meta"],
    ["metaThenPlainMeta", "Kept"],
    ["nestedMeta", ""],
  ]);
});

Deno.test("extractContentMetadata reads a quoted describe string as it always has", async () => {
  const args = await extractGlobalArguments([
    'escaped: z.string().describe("Say \\"hi\\"")',
    "single: z.string().describe('It\\'s here')",
  ]);
  assertEquals(args.map((a) => [a.name, a.description]), [
    ["escaped", "Say \\"],
    ["single", "It\\"],
  ]);
});

Deno.test("extractContentMetadata keeps arguments whose zod type is namespaced", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const modelsDir = join(tmpDir, "models");
    await Deno.mkdir(modelsDir, { recursive: true });
    const modelFile = join(modelsDir, "model.ts");
    await Deno.writeTextFile(
      modelFile,
      [
        'import { z } from "npm:zod@4";',
        "export const model = {",
        '  type: "test/namespaced",',
        '  version: "2026.10.23.1",',
        "  globalArguments: z.object({",
        '    port: z.coerce.number().int().describe("Port"),',
        "  }),",
        "  methods: {",
        "    list: {",
        '      description: "List",',
        "      arguments: z.object({",
        "        since: z.iso.datetime().optional(),",
        '        day: z.iso.date().meta({ description: "Day" }),',
        "        after: z.string(),",
        "      }),",
        "      execute: () => Promise.resolve({ dataHandles: [] }),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata([modelFile], modelsDir, []);
    const model = result.models[0];
    assertEquals(
      model.globalArguments.map((a) => [a.name, a.type, a.description]),
      [["port", "coerce.number", "Port"]],
    );
    assertEquals(
      model.methods[0].arguments.map((
        a,
      ) => [a.name, a.type, a.description, a.required]),
      [
        ["since", "iso.datetime", "", false],
        ["day", "iso.date", "Day", true],
        ["after", "string", "", true],
      ],
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("extractContentMetadata reads vault configSchema descriptions set through .meta", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const vaultsDir = join(tmpDir, "vaults");
    await Deno.mkdir(vaultsDir, { recursive: true });
    const vaultFile = join(vaultsDir, "custom.ts");
    await Deno.writeTextFile(
      vaultFile,
      [
        'import { z } from "npm:zod";',
        "export const vault = {",
        '  type: "@myorg/custom",',
        '  name: "Custom Vault",',
        '  description: "A custom vault provider.",',
        "  configSchema: z.object({",
        '    address: z.string().url().meta({ description: "Server address" }),',
        "    expires: z.iso.datetime().optional(),",
        "  }),",
        "  createProvider(name: string) {",
        "    return { get: async () => '', put: async () => {}, list: async () => [], getName: () => name };",
        "  },",
        "};",
      ].join("\n"),
    );

    const result = await extractContentMetadata(
      [],
      tmpDir,
      [],
      [vaultFile],
      vaultsDir,
    );
    assertEquals(
      result.vaults[0].configFields.map((f) => [f.name, f.type, f.description]),
      [
        ["address", "string", "Server address"],
        ["expires", "iso.datetime", ""],
      ],
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

function modelSource(prelude: string[], methods: string[]): string[] {
  return [
    'import { z } from "npm:zod@4";',
    ...prelude,
    "export const model = {",
    '  type: "@test/references",',
    '  version: "2026.12.02.1",',
    "  methods: {",
    ...methods.map((line) => `    ${line}`),
    "  },",
    "};",
  ];
}

function listed(result: Awaited<ReturnType<typeof extractFromSource>>) {
  return result.models[0].methods.map((m) => [
    m.name,
    m.description,
    m.arguments.map((a) => a.name),
  ]);
}

Deno.test("extractContentMetadata: a method held in a same-file const is read from it", async () => {
  const result = await extractFromSource(modelSource([
    "const SHARED = {",
    '  description: "Shared",',
    "  arguments: z.object({ id: z.string() }),",
    "  execute: () => Promise.resolve({}),",
    "};",
  ], ["shared: SHARED,"]));

  assertEquals(listed(result), [["shared", "Shared", ["id"]]]);
});

Deno.test("extractContentMetadata: a member of a same-file const object is read from that member", async () => {
  const result = await extractFromSource(modelSource([
    "const GROUP = {",
    '  first: { description: "First", arguments: z.object({}) },',
    '  second: { description: "Second", arguments: z.object({ n: z.number() }) },',
    "};",
  ], ["alpha: GROUP.first,", "beta: GROUP.second,"]));

  assertEquals(listed(result), [
    ["alpha", "First", []],
    ["beta", "Second", ["n"]],
  ]);
});

Deno.test("extractContentMetadata: members of a const set by a same-file factory are read from its returned object", async () => {
  const result = await extractFromSource(modelSource([
    "function snapshotMethods(type: string) {",
    "  const start = async (vmid: number) => {",
    "    return { type, vmid };",
    "  };",
    "  return {",
    "    snapshot: {",
    '      description: "Snapshot a guest",',
    "      arguments: z.object({ name: z.string() }),",
    "      execute: async () => { await start(1); return {}; },",
    "    },",
    "    rollback: {",
    '      description: "Roll a guest back",',
    "      arguments: z.object({}),",
    "    },",
    "  };",
    "}",
    'const VM_SNAPSHOTS = snapshotMethods("qemu");',
  ], [
    'status: { description: "Status", arguments: z.object({}) },',
    "snapshotVm: VM_SNAPSHOTS.snapshot,",
    "rollbackVm: VM_SNAPSHOTS.rollback,",
  ]));

  assertEquals(listed(result), [
    ["status", "Status", []],
    ["snapshotVm", "Snapshot a guest", ["name"]],
    ["rollbackVm", "Roll a guest back", []],
  ]);
});

Deno.test("extractContentMetadata: an arrow factory's parenthesised object is read, called directly or through a const", async () => {
  const result = await extractFromSource(modelSource([
    "const make = (kind: string): Methods => ({",
    '  go: { description: "Go", arguments: z.object({}) },',
    "});",
    'const MADE = make("x");',
  ], ['direct: make("y").go,', "viaConst: MADE.go,"]));

  assertEquals(listed(result), [
    ["direct", "Go", []],
    ["viaConst", "Go", []],
  ]);
});

Deno.test("extractContentMetadata: a shorthand method property is read from the same-file const it names", async () => {
  const result = await extractFromSource(modelSource([
    'const snap = { description: "Snap", arguments: z.object({}) };',
  ], ["snap,"]));

  assertEquals(listed(result), [["snap", "Snap", []]]);
});

Deno.test("extractContentMetadata: spreads of a same-file const and of a factory call contribute their methods", async () => {
  const result = await extractFromSource(modelSource([
    "const extra = {",
    '  fromConst: { description: "From const", arguments: z.object({}) },',
    "};",
    "function more() {",
    "  return {",
    '    fromCall: { description: "From call", arguments: z.object({}) },',
    "  };",
    "}",
  ], ["...extra,", "...more(),"]));

  assertEquals(listed(result), [
    ["fromConst", "From const", []],
    ["fromCall", "From call", []],
  ]);
});

Deno.test("extractContentMetadata: an identifier containing a dollar sign resolves", async () => {
  const result = await extractFromSource(modelSource([
    'const $shared = { description: "Dollar", arguments: z.object({}) };',
  ], ["dollar: $shared,"]));

  assertEquals(listed(result), [["dollar", "Dollar", []]]);
});

Deno.test("extractContentMetadata: an imported method is listed by its key without description or arguments", async () => {
  const lines = modelSource([
    'import { sharedMethod } from "./_lib/shared.ts";',
  ], [
    "imported: sharedMethod,",
    'local: { description: "Local", arguments: z.object({}) },',
  ]);
  const result = await extractFromSource(lines);

  assertEquals(listed(result), [
    ["imported", "", []],
    ["local", "Local", []],
  ]);
  const listing = readMethodListing(lines.join("\n"));
  assertEquals(listing?.unreadKeys, ["imported"]);
  assertEquals(listing?.unreadSources, []);
});

Deno.test("extractContentMetadata: a spread push cannot resolve adds nothing and is reported", async () => {
  const lines = modelSource([
    'import { shared } from "./_lib/shared.ts";',
  ], [
    "...shared,",
    'run: { description: "Run", arguments: z.object({}) },',
  ]);
  const result = await extractFromSource(lines);

  assertEquals(methodNames(result), ["run"]);
  const listing = readMethodListing(lines.join("\n"));
  assertEquals(listing?.unreadKeys, []);
  assertEquals(listing?.unreadSources, ["...shared"]);
});

Deno.test("extractContentMetadata: a reference cycle ends unresolved", async () => {
  const lines = modelSource(["const A = B;", "const B = A;"], ["looped: A,"]);
  const result = await extractFromSource(lines);

  assertEquals(listed(result), [["looped", "", []]]);
  assertEquals(readMethodListing(lines.join("\n"))?.unreadKeys, ["looped"]);
});

Deno.test("extractContentMetadata: a factory with more than one return at its own depth is not read", async () => {
  const lines = modelSource([
    "function pick(flag: boolean) {",
    '  if (flag) return { go: { description: "A" } };',
    '  return { go: { description: "B" } };',
    "}",
  ], ["chosen: pick(true).go,"]);

  assertEquals(listed(await extractFromSource(lines)), [["chosen", "", []]]);
});

Deno.test("extractContentMetadata: a key repeated after a spread is listed once, at the spread's position, with the later definition", async () => {
  const result = await extractFromSource(modelSource([
    "const base = {",
    '  start: { description: "Start", arguments: z.object({}) },',
    '  status: { description: "Base status", arguments: z.object({}) },',
    "};",
  ], [
    "...base,",
    'status: { description: "Override", arguments: z.object({}) },',
    'run: { description: "Run", arguments: z.object({}) },',
  ]));

  assertEquals(listed(result), [
    ["start", "Start", []],
    ["status", "Override", []],
    ["run", "Run", []],
  ]);
});

Deno.test("extractContentMetadata: references inside a model extension's methods array are read the same way", async () => {
  const lines = [
    'import { z } from "npm:zod@4";',
    'import { remote } from "./_lib/remote.ts";',
    'const SHARED = { description: "Shared", arguments: z.object({}) };',
    "export const extension = {",
    '  type: "@test/base",',
    "  methods: [{",
    "    shared: SHARED,",
    "    remote,",
    "  }],",
    "};",
  ];
  const result = await extractFromSource(lines);

  assertEquals(
    result.extensions[0].methods.map((m) => [m.name, m.description]),
    [["shared", "Shared"], ["remote", ""]],
  );
  assertEquals(readMethodListing(lines.join("\n"))?.unreadKeys, ["remote"]);
});

Deno.test("readMethodListing: a file the catalog would not list as a model or extension has no listing", () => {
  assertEquals(
    readMethodListing("export const helper = { methods: { a: b } };"),
    null,
  );
});

Deno.test("extractContentMetadata: a stray methods object before a methods const reference does not replace it", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "const METHODS = {",
    "  stats: {",
    '    description: "Stats",',
    "    arguments: z.object({}),",
    "    execute: () => Promise.resolve({ methods: { total: count, ...rest } }),",
    "  },",
    "};",
    "export const model = {",
    '  type: "@test/stray",',
    '  version: "2026.12.02.1",',
    "  methods: METHODS,",
    "};",
  ]);

  assertEquals(listed(result), [["stats", "Stats", []]]);
});

Deno.test("extractContentMetadata: a trailing comment after a reference does not stop it resolving", async () => {
  const lines = modelSource([
    'const SHARED = { description: "Shared", arguments: z.object({}) };',
  ], ["first: SHARED /* shared */,", "last: SHARED // the last entry"]);

  assertEquals(listed(await extractFromSource(lines)), [
    ["first", "Shared", []],
    ["last", "Shared", []],
  ]);
  assertEquals(readMethodListing(lines.join("\n"))?.unreadKeys, []);
});

Deno.test("extractContentMetadata: a const that spreads itself is expanded once", async () => {
  const lines = modelSource([
    "const a = {",
    "  ...a, ...a, ...a, ...a, ...a, ...a, ...a, ...a, ...a, ...a,",
    '  run: { description: "Run", arguments: z.object({}) },',
    "};",
  ], ["...a,"]);

  assertEquals(listed(await extractFromSource(lines)), [["run", "Run", []]]);
});

Deno.test("readMethodListing: an imported methods value lists nothing and is reported, even after a stray methods object", () => {
  for (
    const stray of [
      [],
      ["function stats(n: number) { return { methods: { total: n } }; }"],
    ]
  ) {
    for (
      const [prelude, field] of [
        ['import { METHODS } from "./_lib/methods.ts";', "  methods: METHODS,"],
        ['import { methods } from "./_lib/methods.ts";', "  methods,"],
      ]
    ) {
      const listing = readMethodListing([
        prelude,
        ...stray,
        "export const model = {",
        '  type: "@test/imported",',
        '  version: "2026.12.02.1",',
        field,
        "};",
      ].join("\n"));
      assertEquals(listing, {
        methods: [],
        unreadKeys: [],
        unreadSources: [field.includes("METHODS") ? "METHODS" : "methods"],
        argumentGaps: [],
        overLimit: [],
      }, `${field} with ${stray.length} stray`);
    }
  }
});

Deno.test("extractContentMetadata: a methods value set by a same-file factory is read", async () => {
  const result = await extractFromSource([
    'import { z } from "npm:zod@4";',
    "function makeMethods() {",
    '  return { go: { description: "Go", arguments: z.object({}) } };',
    "}",
    "const METHODS = makeMethods();",
    "export const model = {",
    '  type: "@test/factory",',
    '  version: "2026.12.02.1",',
    "  methods: METHODS,",
    "};",
  ]);

  assertEquals(listed(result), [["go", "Go", []]]);
});

Deno.test("readMethodListing: methods spread in from a definition are read when same-file and reported when imported", () => {
  const model = (prelude: string) =>
    [
      prelude,
      "export const model = {",
      "  ...definition,",
      '  type: "@test/spread",',
      '  version: "2026.12.02.1",',
      "};",
    ].join("\n");

  assertEquals(
    readMethodListing(model(
      'const definition = { methods: { go: { description: "Go" } } };',
    ))?.methods.map((m) => [m.name, m.description]),
    [["go", "Go"]],
  );
  assertEquals(
    readMethodListing(model('import { definition } from "./_lib/def.ts";')),
    {
      methods: [],
      unreadKeys: [],
      unreadSources: ["...definition"],
      argumentGaps: [],
      overLimit: [],
    },
  );
});

Deno.test("readMethodListing: the model's own methods win over a later spread that cannot be read", () => {
  assertEquals(
    readMethodListing([
      'import { overrides } from "./_lib/o.ts";',
      "export const model = {",
      '  type: "@test/own",',
      '  version: "2026.12.02.1",',
      '  methods: { go: { description: "Go" } },',
      "  ...overrides,",
      "};",
    ].join("\n")),
    {
      methods: [{ name: "go", description: "Go", arguments: [] }],
      unreadKeys: [],
      unreadSources: [],
      argumentGaps: [],
      overLimit: [],
    },
  );
});

Deno.test("readMethodListing: a same-file wrapper whose result does not read as a method is reported", () => {
  const listing = readMethodListing(
    modelSource([
      "function withRetry(m: object) {",
      "  return { ...m, retries: 3 };",
      "}",
    ], ['run: withRetry({ description: "Run" }),']).join("\n"),
  );

  assertEquals(listing?.unreadKeys, ["run"]);
});

Deno.test("extractContentMetadata: a const spread many times at every level is expanded once", async () => {
  const levels = Array.from(
    { length: 7 },
    (_, i) => `const a${i + 1} = { ${Array(10).fill(`...a${i}`).join(", ")} };`,
  );
  const lines = modelSource([
    'const a0 = { run: { description: "Run", arguments: z.object({}) } };',
    ...levels,
  ], ["...a7,"]);

  assertEquals(listed(await extractFromSource(lines)), [["run", "Run", []]]);
});

Deno.test("readMethodListing: layered spreads in the export body are searched once and their unread sources reported", () => {
  const levels = Array.from(
    { length: 7 },
    (_, i) => `const a${i + 1} = { ${Array(10).fill(`...a${i}`).join(", ")} };`,
  );
  const listing = readMethodListing([
    'import { a0 } from "./_lib/common.ts";',
    ...levels,
    "export const model = {",
    '  type: "@test/layers",',
    '  version: "2026.12.02.1",',
    "  ...a7,",
    "};",
  ].join("\n"));

  assertEquals(listing, {
    methods: [],
    unreadKeys: [],
    unreadSources: ["...a0"],
    argumentGaps: [],
    overLimit: [],
  });
});

Deno.test("extractContentMetadata: a member brought in through a nested spread wins over an earlier key", async () => {
  const result = await extractFromSource(modelSource([
    'const C = { go: { description: "From C", arguments: z.object({}) } };',
    "const B = { ...C };",
    'const A = { go: { description: "From A" }, ...B };',
  ], ["go: A.go,"]));

  assertEquals(listed(result), [["go", "From C", []]]);
});

Deno.test("readMethodListing: a long spread is named in one shortened line", () => {
  const listing = readMethodListing(
    modelSource([
      'import { pick, alpha, beta } from "./_lib/pick.ts";',
    ], [
      "...pick(",
      "  alphaWithAVeryLongNameIndeed,",
      "  betaWithAnEvenLongerNameThanThat,",
      "),",
    ]).join("\n"),
  );

  assertEquals(listing?.unreadSources, [
    "...pick( alphaWithAVeryLongNameIndeed, betaWithAnEvenLonger…",
  ]);
});

Deno.test("extractContentMetadata: many block comments after a reference are read in linear time", async () => {
  const lines = modelSource([
    'const SHARED = { description: "Shared", arguments: z.object({}) };',
  ], [`run: SHARED ${"/**/ ".repeat(40)}as Method,`]);

  assertEquals(listed(await extractFromSource(lines)), [["run", "Shared", []]]);
});

Deno.test("extractContentMetadata: a slash banner after a reference is read in linear time", async () => {
  const lines = modelSource([
    'const SHARED = { description: "Shared", arguments: z.object({}) };',
  ], [
    `run: SHARED // ${"/".repeat(80)}`,
    `  ${"// \n  ".repeat(30)}as Method,`,
    "kept: SHARED // a note",
  ]);

  assertEquals(listed(await extractFromSource(lines)), [
    ["run", "Shared", []],
    ["kept", "Shared", []],
  ]);
});

Deno.test("readMethodListing: shorthand execute and arguments make a referenced object a method", () => {
  const listing = readMethodListing(
    modelSource([
      "const execute = () => Promise.resolve({});",
      "const RUN = { arguments, execute };",
    ], ["run: RUN,"]).join("\n"),
  );

  assertEquals(listing?.unreadKeys, []);
});

Deno.test("readMethodListing: methods read from a stray block still report the export's unread spread", () => {
  const listing = readMethodListing([
    'import { base } from "./_lib/base.ts";',
    'function stats() { return { methods: { total: { description: "T" } } }; }',
    "export const model = {",
    "  ...base,",
    '  type: "@test/stray-spread",',
    '  version: "2026.12.02.1",',
    "};",
  ].join("\n"));

  assertEquals(listing?.methods.map((m) => m.name), ["total"]);
  assertEquals(listing?.unreadSources, ["...base"]);
});

const SCHEMA_CONSTS = [
  'import { Name, Shared, Args } from "./shared.ts";',
  'const Loud = z.boolean().describe("Shout");',
  "const Quiet = Loud;",
  "const Base = z.object({ a: z.string(), b: z.number() });",
  "const FIELDS = { a: z.string(), b: z.number() };",
];

function listingOf(schema: string, consts: string[] = SCHEMA_CONSTS) {
  const listing = readMethodListing([
    ...consts,
    "export const model = {",
    '  type: "@test/args",',
    '  version: "2026.12.24.1",',
    `  methods: { run: { description: "Run", arguments: ${schema} } },`,
    "};",
  ].join("\n"));
  const [gap] = listing!.argumentGaps;
  return {
    // name:type, with ? for an optional argument and ! for a sensitive one
    args: listing!.methods[0].arguments.map((a) =>
      `${a.name}${a.required ? "" : "?"}:${a.type}${a.sensitive ? "!" : ""}`
    ),
    descriptions: listing!.methods[0].arguments.map((a) => a.description),
    gap: Object.fromEntries(
      Object.entries(gap ?? {}).filter(([k, v]) =>
        k !== "method" && v.length > 0
      ),
    ),
  };
}

Deno.test("readMethodListing: lists every top-level key of an arguments schema", () => {
  const cases: [string, string[]][] = [
    ["z.object({ name: z.string() })", ["name:string"]],
    ["z.object({ when: z.iso.datetime().optional() })", ["when?:iso.datetime"]],
    ["z.object({ name: Name, loud: z.boolean() })", ["name:", "loud:boolean"]],
    ["z.object({ who: Name.optional() })", ["who?:"]],
    ["z.object({ v: Loud.optional() })", ["v?:boolean"]],
    ["z.object({ v: Quiet })", ["v:boolean"]],
    ["z.object({ Loud, n: z.number() })", ["Loud:boolean", "n:number"]],
    ["z.object({ v: Base.shape.a })", ["v:"]],
    ["z.object({ v: Loud.unwrap() })", ["v:"]],
    [
      "z.object({ ...Base.shape, c: z.date() })",
      ["a:string", "b:number", "c:date"],
    ],
    ["z.object({ ...FIELDS })", ["a:string", "b:number"]],
    ["z.object(FIELDS)", ["a:string", "b:number"]],
    ["z.strictObject({ a: z.string() })", ["a:string"]],
    ["z.looseObject({ a: z.string() })", ["a:string"]],
    ["Base", ["a:string", "b:number"]],
    ["Base.extend({ c: z.date() })", ["a:string", "b:number", "c:date"]],
    [
      "z.object({ a: z.string() }).extend({ b: z.date() }).strict()",
      ["a:string", "b:date"],
    ],
    ["z.object({ a: z.string(), a: z.number() })", ["a:number"]],
    ["z.object({ 0: z.string(), 1: Loud })", ["0:string", "1:boolean"]],
    ["z.object({ wrap: wrapper({ inner: z.string() }) })", ["wrap:"]],
    ["z.object({ /* old: z.string(), */ a: z.string() })", ["a:string"]],
    [
      'z.object({ a: z.string().describe("x) y").optional(), b: z.date() })',
      ["a?:string", "b:date"],
    ],
  ];
  for (const [schema, expected] of cases) {
    assertEquals(listingOf(schema).args, expected, schema);
  }
});

Deno.test("readMethodListing: an argument keeps the description its schema or its own chain sets", () => {
  assertEquals(
    listingOf(
      'z.object({ a: Loud, b: Loud.describe("Mine"), c: Name.describe("Who") })',
    ).descriptions,
    ["Shout", "Mine", "Who"],
  );
  assertEquals(
    listingOf(
      'z.object({ a: Loud.optional().meta({ description: "Meta" }), b: Loud.describe(TEXT) })',
    ),
    {
      args: ["a?:boolean", "b:boolean"],
      descriptions: ["Meta", ""],
      gap: { undescribed: ["b"] },
    },
  );
});

Deno.test("readMethodListing: reports what it could not read of a method's arguments, and nothing else", () => {
  const cases: [string, Record<string, string[]>][] = [
    ["z.object({ a: z.string(), b: Loud, ...Base.shape })", {}],
    ["z.object({ a: Name, b: z.string() })", { untyped: ["a"] }],
    [
      'z.object({ a: z.string().describe(TEXT), b: z.string().describe("") })',
      { undescribed: ["a"] },
    ],
    [
      "z.object({ a: z.string().meta(META), b: z.string().meta({ id: 1 }) })",
      { undescribed: ["a"] },
    ],
    ["Args", { unread: ["Args"] }],
    ["z.object({ ...Shared.shape })", { unread: ["...Shared.shape"] }],
    ["Base.extend(Args)", { unread: [".extend(Args)"] }],
    ["z.object({ [KEY]: z.string() })", { unread: ["[KEY]"] }],
    ["Base.pick({ a: true })", { approximate: ["pick"] }],
    ["Base.partial().omit({ a: true })", { approximate: ["partial", "omit"] }],
  ];
  for (const [schema, expected] of cases) {
    assertEquals(listingOf(schema).gap, expected, schema);
  }
});

const WRAPPED_CONSTS = [
  ...SCHEMA_CONSTS,
  "const w = (schema) => schema;",
  "const Num = z.number();",
  'const Note = text("z.string()");',
  'const Settings = z.object({ a: z.string() }).describe("All").optional();',
  "const Held = w(Num).optional();",
  "const Bare = w(z.string());",
  "const Self = w(Self);",
  "const M1 = w(M2);",
  "const M2 = w(M1).optional();",
];

Deno.test("readMethodListing: a schema passed through a function is listed by its own type and the calls after it", () => {
  const cases: [string, string][] = [
    ["w(z.record(z.string(), z.unknown())).optional()", "v?:record"],
    ["w(z.string()).nullish()", "v?:string"],
    ['w(z.string()).default("x")', "v?:string"],
    ['w(z.string()).catch("x")', "v?:string"],
    ['w(z.string()).prefault("x")', "v?:string"],
    ["w(z.string())", "v:string"],
    ["w(z.string().optional())", "v?:string"],
    ["w(w(z.string())).optional()", "v?:string"],
    ["w(\n  z.string(),\n).optional()", "v?:string"],
    ["w(z.string() /* z.date(), */).optional()", "v?:string"],
    ["w(z.string(), Note).default({})", "v?:string"],
    ['w(z.string(), "use z.string()")', "v:string"],
    ["w(Num)", "v:number"],
    ["Held", "v?:number"],
    ["Bare.optional()", "v?:string"],
    ["w(z.object({ a: z.string().optional() }))", "v:object"],
    ["w(z.string()).refine((v) => S.optional().parse(v))", "v:string"],
    ["w(z.string()).optional().nonoptional()", "v:"],
    ["w(z.string().optional()).nonoptional()", "v:"],
    ["w(z.string()).nonoptional().optional()", "v?:"],
    ["w(z.object({ a: z.string() })).shape.a.optional()", "v?:"],
  ];
  for (const [schema, expected] of cases) {
    assertEquals(
      listingOf(`z.object({ v: ${schema} })`, WRAPPED_CONSTS).args,
      [expected],
      schema,
    );
  }
});

Deno.test("readMethodListing: a function that does not show which schema it returns gives no type", () => {
  const cases: [string, string][] = [
    ["w()", "v:"],
    ["w().optional()", "v?:"],
    ['w("text")', "v:"],
    ["w(Name)", "v:"],
    ["w(flag ? z.string() : z.number())", "v:"],
    ['fieldOf(Settings, "region")', "v:"],
    ["either(z.string().optional(), z.number())", "v:"],
    ["either(z.string(), Num)", "v:"],
    ["either(z.string(), [z.number()])", "v:"],
    ["either(z.string(), { other: z.number() })", "v:"],
    ["either(z.string(), w(Num))", "v:"],
    ["Self", "v:"],
    ["M1", "v:"],
  ];
  for (const [schema, expected] of cases) {
    assertEquals(
      listingOf(`z.object({ v: ${schema} })`, WRAPPED_CONSTS),
      { args: [expected], descriptions: [""], gap: { untyped: ["v"] } },
      schema,
    );
  }
});

Deno.test("readMethodListing: a description set after the function replaces the passed schema's", () => {
  const cases: [string, string, Record<string, string[]>][] = [
    ['w(z.string().describe("In"))', "In", {}],
    ['w(z.string().describe("In")).describe("Out")', "Out", {}],
    ['w(z.string()).optional().meta({ description: "Out" })', "Out", {}],
    ['w(z.string().describe("In")).meta({ id: 1 })', "In", {}],
    ['w(z.string().describe("In")).describe("")', "", {}],
    [
      'w(z.string().describe("In")).describe(HELP)',
      "",
      { undescribed: ["v"] },
    ],
    ['w(z.string().describe("In")).meta(META)', "", { undescribed: ["v"] }],
    ['w().describe("Out")', "Out", { untyped: ["v"] }],
  ];
  for (const [schema, description, gap] of cases) {
    const listing = listingOf(`z.object({ v: ${schema} })`, WRAPPED_CONSTS);
    assertEquals(listing.descriptions, [description], schema);
    assertEquals(listing.gap, gap, schema);
  }
});

Deno.test("readMethodListing: an object schema passed through a function is reported, not listed", () => {
  const cases: [string, string[]][] = [
    ["w(Base)", ["w(Base)"]],
    ["z.object({ ...w(Base).shape })", ["...w(Base).shape"]],
  ];
  for (const [schema, unread] of cases) {
    assertEquals(
      listingOf(schema, WRAPPED_CONSTS),
      { args: [], descriptions: [], gap: { unread } },
      schema,
    );
  }
});

Deno.test("readMethodListing: a chain of functions past the depth cap never changes how a shorter one reads", () => {
  const consts = [
    "const W0 = z.string();",
    ...Array.from({ length: 12 }, (_, i) => `const W${i + 1} = w(W${i});`),
  ];
  for (const fields of ["x: W12, y: W5", "y: W5, x: W12"]) {
    const { args } = listingOf(`z.object({ ${fields} })`, consts);
    assert(args.includes("y:string"), fields);
  }
  const longer = [
    ...consts,
    "const U0 = W5;",
    ...Array.from({ length: 7 }, (_, i) => `const U${i + 1} = w(U${i});`),
  ];
  assert(
    listingOf("z.object({ x: W12, u: U7, y: U2 })", longer).args
      .includes("y:string"),
  );
  assertEquals(
    listingOf("z.object({ y: either(z.string(), W12) })", consts).args,
    ["y:"],
  );
});

Deno.test("readMethodListing: functions given the same schemas many times over are read once each", () => {
  const consts = [
    "const F0 = z.string();",
    ...Array.from(
      { length: 12 },
      (_, i) => `const F${i + 1} = f(z.string()${`, F${i}`.repeat(20)});`,
    ),
  ];
  const content = [
    ...consts,
    'export const model = { type: "@test/fan", version: "2026.12.25.1",',
    `  methods: { run: { arguments: z.object({ ${
      Array.from({ length: 13 }, (_, i) => `a${i}: F${i}`).join(", ")
    } }) } } };`,
  ].join("\n");
  let lookups = 0;
  const listing = readMethodListing(content, {
    path: "m.ts",
    content,
    locate: () => {
      lookups++;
      return null;
    },
  });
  assertEquals(listing!.methods[0].arguments.length, 13);
  assert(lookups < 5_000, `${lookups} lookups`);
});

Deno.test("readMethodListing: a newly read secret-named argument has no type, no sensitive mark and no warning", () => {
  const secret = [
    ...SCHEMA_CONSTS,
    "const Token = z.string().meta({ sensitive: true });",
  ];
  assertEquals(
    listingOf("z.object({ apiToken: Token, pin: Token })", secret),
    { args: ["apiToken:", "pin:string"], descriptions: ["", ""], gap: {} },
  );
  assertEquals(
    listingOf(
      "z.strictObject({ apiToken: z.string().meta({ sensitive: true }) })",
    ).args,
    ["apiToken:"],
  );
});

Deno.test("readMethodListing: an inline argument keeps its type and sensitive mark", () => {
  assertEquals(
    listingOf(
      "z.object({ apiToken: z.string(), pin: z.string().meta({ sensitive: true }) })",
    ).args,
    ["apiToken:string", "pin:string!"],
  );
});

Deno.test("readMethodListing: a field nested in a wrapper call stays listed only when the secret check reads it", () => {
  assertEquals(
    listingOf(
      "z.object({ wrap: wrapper({ apiToken: z.string(), pin: z.string().meta({ sensitive: true }), size: z.number() }) })",
    ).args,
    ["wrap:", "apiToken:string", "pin:string!"],
  );
});

Deno.test("readMethodListing: newly read arguments never take a method past the registry's limit", () => {
  const inline = Array.from({ length: 29 }, (_, i) => `f${i}: z.string()`);
  const read = listingOf(
    `z.object({ x: Loud, y: Loud, ${inline.join(", ")} })`,
  );
  assertEquals(read.args.length, 30);
  assertEquals(read.gap, { overLimit: ["y"] });

  const over = Array.from({ length: 31 }, (_, i) => `f${i}: z.string()`);
  assertEquals(listingOf(`z.object({ ${over.join(", ")} })`).args.length, 31);
});

Deno.test("readMethodListing: schemas that refer to themselves or repeat a spread end", () => {
  const consts = [
    "const A = z.object({ ...B.shape, a: z.string() });",
    "const B = z.object({ ...A.shape, b: z.string() });",
    "const X = Y;",
    "const Y = X;",
    "const S0 = z.object({ s: z.string() });",
    ...Array.from(
      { length: 7 },
      (_, i) =>
        `const S${i + 1} = z.object({ ${
          `...S${i}.shape, `.repeat(20)
        }k${i}: X });`,
    ),
  ];
  assertEquals(listingOf("A", consts).args, ["a:string", "b:string"]);
  assertEquals(listingOf("X", consts).gap, { unread: ["X"] });
  assertEquals(listingOf("S7", consts).args.length, 8);
});

Deno.test("readMethodListing: reports unread global arguments without a method name", () => {
  const listing = readMethodListing([
    'import { Name } from "./shared.ts";',
    "export const model = {",
    '  type: "@test/globals",',
    '  version: "2026.12.24.1",',
    "  globalArguments: z.object({ region: z.string(), name: Name }),",
    "  methods: {},",
    "};",
  ].join("\n"));
  assertEquals(listing!.argumentGaps, [{
    untyped: ["name"],
    undescribed: [],
    unread: [],
    approximate: [],
    overLimit: [],
  }]);
});

Deno.test("extractVaultFromSource and extractDatastoreFromSource: list a config field read from a same-file const", () => {
  const source = (kind: string) =>
    [
      'const Region = z.string().describe("Region");',
      `export const ${kind} = {`,
      `  type: "@test/${kind}",`,
      "  configSchema: z.object({ region: Region.optional(), apiToken: Region }),",
      "  createProvider: () => {},",
      "};",
    ].join("\n");
  const expected = [
    { name: "region", type: "string", description: "Region", required: false },
    { name: "apiToken", type: "", description: "Region", required: true },
  ];
  assertEquals(
    extractVaultFromSource(source("vault"), "/v/a.ts", "/v")!.configFields,
    expected,
  );
  assertEquals(
    extractDatastoreFromSource(source("datastore"), "/d/a.ts", "/d")!
      .configFields,
    expected,
  );
});
