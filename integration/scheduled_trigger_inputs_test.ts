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
import { exists, walk } from "@std/fs";
import { consumeStream, withDefaults } from "../src/libswamp/stream.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import type { WorkflowRunEvent } from "../src/libswamp/workflows/run.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { YamlWorkflowRepository } from "../src/infrastructure/persistence/yaml_workflow_repository.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { executeWorkflowWithLocks } from "../src/serve/deps.ts";
import type { WorkflowTriggerSource } from "../src/domain/telemetry/mod.ts";
import type { TelemetryEntry } from "../src/domain/telemetry/telemetry_entry.ts";
import type { TelemetryRepository } from "../src/domain/telemetry/repositories.ts";
import { TelemetryService } from "../src/domain/telemetry/telemetry_service.ts";
import {
  clearActiveTelemetryService,
  setActiveTelemetryService,
} from "../src/cli/telemetry_integration.ts";

import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

const requiredInputSchema = {
  type: "object" as const,
  properties: { projectId: { type: "string" as const } },
  required: ["projectId"],
};

function shellWorkflow(
  name: string,
  trigger: { schedule?: string; inputs?: Record<string, unknown> } | undefined,
): Workflow {
  return Workflow.create({
    name,
    trigger,
    inputs: requiredInputSchema,
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "echo",
            task: StepTask.directExecution(
              "command/shell",
              `${name}-shell`,
              "execute",
              { run: "echo trigger-inputs-ok" },
            ),
          }),
        ],
      }),
    ],
  });
}

function markerWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    trigger: { schedule: "0 3 1 1 *", inputs: { marker: "from-trigger" } },
    inputs: {
      type: "object" as const,
      properties: {
        marker: { type: "string" as const, default: "from-schema" },
      },
    },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "echo",
            task: StepTask.directExecution(
              "command/shell",
              `${name}-shell`,
              "execute",
              { run: "echo marker" },
            ),
          }),
        ],
      }),
    ],
  });
}

function completedInputs(
  events: WorkflowRunEvent[],
): Record<string, unknown> | undefined {
  const last = events.at(-1);
  assertEquals(
    last?.kind,
    "completed",
    `run did not complete: ${JSON.stringify(events)}`,
  );
  return last?.kind === "completed" ? last.run.inputs : undefined;
}

async function runViaLocks(
  repoDir: string,
  workflowName: string,
  options?: {
    triggerSource?: WorkflowTriggerSource;
    inputs?: Record<string, unknown>;
  },
): Promise<WorkflowRunEvent[]> {
  const {
    repoDir: resolvedRepoDir,
    repoContext,
    datastoreConfig,
    syncService,
  } = await requireInitializedRepoUnlocked({ repoDir, outputMode: "log" });

  const events: WorkflowRunEvent[] = [];
  await executeWorkflowWithLocks(
    resolvedRepoDir,
    repoContext,
    datastoreConfig,
    { workflowIdOrName: workflowName, inputs: options?.inputs },
    new AbortController().signal,
    (event) => events.push(event),
    syncService,
    undefined,
    { syncGate: undefined, triggerSource: options?.triggerSource },
  );
  return events;
}

class RecordingRepository implements TelemetryRepository {
  saved: TelemetryEntry[] = [];
  save(entry: TelemetryEntry): Promise<void> {
    this.saved.push(entry);
    return Promise.resolve();
  }
  findByDate(): Promise<TelemetryEntry[]> {
    return Promise.resolve([]);
  }
  findByDateRange(): Promise<TelemetryEntry[]> {
    return Promise.resolve([]);
  }
  deleteOlderThan(): Promise<number> {
    return Promise.resolve(0);
  }
  deleteAllOlderThan(): Promise<number> {
    return Promise.resolve(0);
  }
  findUnflushed(): Promise<TelemetryEntry[]> {
    return Promise.resolve([]);
  }
  markFlushed(): Promise<boolean> {
    return Promise.resolve(true);
  }
  quarantine(): Promise<void> {
    return Promise.resolve();
  }
  deleteQuarantinedOlderThan(): Promise<number> {
    return Promise.resolve(0);
  }
}

async function withTelemetry(
  fn: (repo: RecordingRepository) => Promise<void>,
): Promise<void> {
  const repo = new RecordingRepository();
  setActiveTelemetryService(new TelemetryService(repo, "test"));
  try {
    await fn(repo);
  } finally {
    clearActiveTelemetryService();
  }
}

async function withRepo(
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({
    prefix: "swamp-trigger-inputs-",
  });
  try {
    await consumeStream(
      repoInit(
        createLibSwampContext({}),
        createRepoInitDeps("20260101.120000.0"),
        {
          path: repoDir,
          force: false,
          version: "20260101.120000.0",
          // No tool scaffolding: the default ["claude"] would install bundled
          // skills into the real ~/.claude/skills.
          tools: [],
        },
      ),
      withDefaults({
        error: (event) => {
          throw new Error(String(event.error?.message ?? "repo init failed"));
        },
      }),
    );
    await fn(repoDir);
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
}

Deno.test({
  name:
    "scheduled run: a required input supplied only via trigger.inputs resolves and the run completes",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = shellWorkflow("scheduled-with-trigger-inputs", {
        schedule: "0 3 * * *",
        inputs: { projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e" },
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "schedule",
      });
      const kinds = events.map((e) => e.kind);

      assertEquals(
        kinds.some((k) => k === "error"),
        false,
        `unexpected error event: ${JSON.stringify(events)}`,
      );
      assertEquals(kinds.at(-1), "completed");
    });
  },
});

Deno.test({
  name:
    "scheduled run: a required input with no trigger.inputs still fails validation with a clear error",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = shellWorkflow("scheduled-missing-input", {
        schedule: "0 3 * * *",
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "schedule",
      });
      const errorEvent = events.find(
        (e): e is Extract<WorkflowRunEvent, { kind: "error" }> =>
          e.kind === "error",
      );

      assertEquals(errorEvent?.error.code, "input_validation_failed");
    });
  },
});

Deno.test({
  name:
    "scheduled run: records a parent invocation plus child method invocations",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // driven through executeWorkflowWithLocks because the sink, the deps
    // factory and the run generator must all agree, which no unit test spans
    await withRepo(async (repoDir) => {
      const workflow = shellWorkflow("scheduled-telemetry", {
        schedule: "0 3 * * *",
        inputs: { projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e" },
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      await withTelemetry(async (repo) => {
        const events = await runViaLocks(repoDir, workflow.name, {
          triggerSource: "schedule",
        });
        assertEquals(events.at(-1)?.kind, "completed");

        const parents = repo.saved.filter((e) => !e.parentInvocationId);
        const children = repo.saved.filter((e) => e.parentInvocationId);

        assertEquals(parents.length, 1);
        assertEquals(parents[0].invocation.command, "workflow");
        assertEquals(parents[0].invocation.subcommand, "run");
        assertEquals(parents[0].result.status, "success");

        for (const entry of repo.saved) {
          assertEquals(entry.triggerSource, "schedule");
        }
        assertEquals(children.length > 0, true);
        for (const child of children) {
          assertEquals(child.parentInvocationId, parents[0].id);
          assertEquals(child.workflowContext?.workflowName, workflow.name);
        }
      });
    });
  },
});

Deno.test({
  name: "scheduled run: records nothing when no trigger source is supplied",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // Library and test callers pass no trigger source, and the interactive
    // CLI has its own binding — neither may start emitting from here.
    await withRepo(async (repoDir) => {
      const workflow = shellWorkflow("untriggered-telemetry", {
        schedule: "0 3 * * *",
        inputs: { projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e" },
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      await withTelemetry(async (repo) => {
        const events = await runViaLocks(repoDir, workflow.name, {
          inputs: { projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e" },
        });
        assertEquals(events.at(-1)?.kind, "completed");
        assertEquals(repo.saved.length, 0);
      });
    });
  },
});

Deno.test({
  name: "scheduled run: a failed run records an error parent invocation",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // Only successes credit downstream, so a failing scheduled run must be
    // recorded as an error rather than silently omitted.
    await withRepo(async (repoDir) => {
      const workflow = shellWorkflow("failing-telemetry", {
        schedule: "0 3 * * *",
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      await withTelemetry(async (repo) => {
        await runViaLocks(repoDir, workflow.name, {
          triggerSource: "schedule",
        });

        const parents = repo.saved.filter((e) => !e.parentInvocationId);
        assertEquals(parents.length, 1);
        assertEquals(parents[0].result.status, "error");
        assertEquals(parents[0].triggerSource, "schedule");
      });
    });
  },
});

Deno.test({
  name:
    "api run: a manual run with no inputs gets schema defaults, not trigger.inputs",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = markerWorkflow("api-run-schema-default");
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "api",
      });

      assertEquals(completedInputs(events), { marker: "from-schema" });
    });
  },
});

Deno.test({
  name: "api run: a caller input wins over the schema default",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = markerWorkflow("api-run-caller-input");
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "api",
        inputs: { marker: "from-caller" },
      });

      assertEquals(completedInputs(events), { marker: "from-caller" });
    });
  },
});

Deno.test({
  name: "scheduled run: trigger.inputs win over the schema default",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = markerWorkflow("scheduled-run-trigger-input");
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "schedule",
      });

      assertEquals(completedInputs(events), { marker: "from-trigger" });
    });
  },
});

Deno.test({
  name: "untriggered run: a run with no trigger source gets schema defaults",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = markerWorkflow("untriggered-run-schema-default");
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name);

      assertEquals(completedInputs(events), { marker: "from-schema" });
    });
  },
});

Deno.test({
  name:
    "api run: a required input supplied only via trigger.inputs fails validation",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = shellWorkflow("api-run-required-by-trigger", {
        schedule: "0 3 * * *",
        inputs: { projectId: "a6b254a2-0b57-4d0f-bf8b-fef767ab119e" },
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "api",
      });
      const errorEvent = events.find(
        (e): e is Extract<WorkflowRunEvent, { kind: "error" }> =>
          e.kind === "error",
      );

      assertEquals(errorEvent?.error.code, "input_validation_failed");
      assertEquals(events.some((e) => e.kind === "completed"), false);
    });
  },
});

function clockWorkflow(
  name: string,
  triggerInputs: Record<string, unknown>,
): Workflow {
  const properties: Record<string, { type: "string" }> = {};
  for (const key of Object.keys(triggerInputs)) {
    properties[key] = { type: "string" };
  }
  return Workflow.create({
    name,
    trigger: { schedule: "0 3 * * *", inputs: triggerInputs },
    inputs: { type: "object" as const, properties },
    jobs: [
      Job.create({
        name: "main",
        steps: [
          Step.create({
            name: "echo",
            task: StepTask.directExecution(
              "command/shell",
              `${name}-shell`,
              "execute",
              { run: "echo SINCE=${{ inputs.since }}" },
            ),
          }),
        ],
      }),
    ],
  });
}

async function shellStdouts(repoDir: string): Promise<string[]> {
  const out: string[] = [];
  const root = join(repoDir, ".swamp", "data", "command", "shell");
  if (!await exists(root)) return out;
  for await (const entry of walk(root, { includeDirs: false })) {
    if (!entry.path.endsWith("raw")) continue;
    try {
      const parsed = JSON.parse(await Deno.readTextFile(entry.path)) as {
        stdout?: string;
      };
      if (parsed.stdout !== undefined) out.push(parsed.stdout.trim());
    } catch {
      // not a result file
    }
  }
  return out;
}

const threeDaysBefore = (ms: number) =>
  new Date(ms - 72 * 3_600_000).toISOString().slice(0, 10);

Deno.test({
  name:
    "scheduled run: a clock read in trigger.inputs resolves at each fire, and the step receives the date",
  sanitizeOps: false,
  sanitizeResources: false,
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = clockWorkflow("scheduled-clock", {
        since: "${{ (now() - duration('72h')).format('%Y-%m-%d') }}",
        stamp: "${{ now() }}",
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      for (let fire = 0; fire < 2; fire++) {
        const before = Date.now();
        const events = await runViaLocks(repoDir, workflow.name, {
          triggerSource: "schedule",
        });
        const after = Date.now();
        const inputs = completedInputs(events)!;
        const since = inputs.since as string;
        assert(
          [threeDaysBefore(before), threeDaysBefore(after)].includes(since),
          `since ${since} is not three days before the fire`,
        );
        const stamp = Date.parse(inputs.stamp as string);
        assert(
          stamp >= before && stamp <= after,
          `${inputs.stamp} not in fire`,
        );
        assert(
          (await shellStdouts(repoDir)).includes(`SINCE=${since}`),
          `the step did not receive ${since}`,
        );
      }
    });
  },
});

Deno.test({
  name:
    "scheduled run: trigger.inputs that do not read the clock still reach the run as written",
  sanitizeOps: false,
  sanitizeResources: false,
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withRepo(async (repoDir) => {
      const literals = {
        home: "${{ env.HOME }}",
        title: "${{ webhook.body.title }}",
        secret: "${{ vault.get('v', 'k') }}",
        plain: "static",
      };
      const workflow = clockWorkflow("scheduled-literals", {
        ...literals,
        since: "fixed-${{ now().format('%Y') }}",
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const before = Date.now();
      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "schedule",
      });
      const after = Date.now();
      const inputs = completedInputs(events)!;
      const { since, ...rest } = inputs;
      assertEquals(rest, literals);
      assert(
        [before, after].map((ms) => `fixed-${new Date(ms).getUTCFullYear()}`)
          .includes(since as string),
        String(since),
      );
    });
  },
});

Deno.test({
  name:
    "api run: a clock read in trigger.inputs is not applied to a manual run",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(async (repoDir) => {
      const workflow = clockWorkflow("api-clock", {
        since: "${{ now().format('%F') }}",
      });
      await new YamlWorkflowRepository(repoDir).save(workflow);

      const events = await runViaLocks(repoDir, workflow.name, {
        triggerSource: "api",
        inputs: { since: "from-caller" },
      });
      assertEquals(completedInputs(events), { since: "from-caller" });
    });
  },
});
