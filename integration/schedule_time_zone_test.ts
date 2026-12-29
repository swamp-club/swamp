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
import { waitFor } from "@swamp-club/swamp-testing";
import { parse as parseYaml } from "@std/yaml";
import { collect } from "../src/libswamp/testing.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { createRepoInitDeps, repoInit } from "../src/libswamp/repo/init.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import type { WorkflowRepository } from "../src/domain/workflows/repositories.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { FileSystemControlPlaneStore } from "../src/infrastructure/persistence/fs_control_plane_store.ts";
import { ControlPlaneScheduleStateRepository } from "../src/infrastructure/persistence/control_plane_schedule_state_repository.ts";
import { ScheduledExecutionService } from "../src/libswamp/workflows/scheduled_execution.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

interface Fixture {
  repoDir: string;
  workflowRepo: WorkflowRepository;
  states: ControlPlaneScheduleStateRepository;
  service: (now?: number) => ScheduledExecutionService;
}

function dailyWorkflow(timezone?: string, id?: string): Workflow {
  return Workflow.create({
    ...(id ? { id } : {}),
    name: "daily-report",
    trigger: { schedule: "0 7 * * *", ...(timezone ? { timezone } : {}) },
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "noop",
        task: StepTask.model("echo", "run", {}),
      })],
    })],
  });
}

// the hour and minute the instant shows in the zone, whatever the test host's
function wallClock(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(instant);
}

async function withZoneRepo(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-schedule-zone-" });
  const services: ScheduledExecutionService[] = [];
  try {
    const version = "20260101.120000.0";
    const initEvents = await collect(
      repoInit(createLibSwampContext(), createRepoInitDeps(version), {
        path: repoDir,
        force: false,
        version,
        tools: [],
      }),
    );
    assertEquals(initEvents.some((event) => event.kind === "error"), false);
    const { workflowRepo } = createRepositoryContext({ repoDir });
    const states = new ControlPlaneScheduleStateRepository(
      new FileSystemControlPlaneStore(repoDir),
    );
    const service = (now?: number): ScheduledExecutionService => {
      const created = new ScheduledExecutionService({
        workflowRepo,
        repoDir,
        executeWorkflow: () => Promise.resolve(),
        scheduleState: states,
        ...(now !== undefined ? { now: () => now } : {}),
      });
      services.push(created);
      return created;
    };
    await fn({ repoDir, workflowRepo, states, service });
  } finally {
    for (const service of services) await service.stop();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

Deno.test("schedule time zone: a workflow file's trigger.timezone reaches the scheduler", async () => {
  await withZoneRepo(async ({ workflowRepo, service }) => {
    const workflow = dailyWorkflow("Pacific/Auckland");
    await workflowRepo.save(workflow);
    const file = parseYaml(
      await Deno.readTextFile(workflowRepo.getPath(workflow.id)),
    ) as { trigger?: { timezone?: string } };
    assertEquals(file.trigger?.timezone, "Pacific/Auckland");

    const scheduled = service();
    await scheduled.start();

    const [entry] = scheduled.listSchedules();
    assertEquals(entry.timezone, "Pacific/Auckland");
    assertEquals(wallClock(entry.nextRun!, "Pacific/Auckland"), "07:00");
  });
});

Deno.test("schedule time zone: a serve.yaml schedule without a zone is read in the host zone", async () => {
  await withZoneRepo(async ({ workflowRepo, service }) => {
    await workflowRepo.save(dailyWorkflow("Pacific/Auckland"));
    const scheduled = service();
    await scheduled.start();

    await scheduled.updateTriggerOverrides(
      new Map([["daily-report", { schedule: "0 8 * * *" }]]),
    );

    const [entry] = scheduled.listSchedules();
    assertEquals(entry.cronExpression, "0 8 * * *");
    assertEquals(entry.timezone, undefined);
    const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assertEquals(wallClock(entry.nextRun!, hostZone), "08:00");
  });
});

Deno.test("schedule time zone: editing only the zone restarts the watermark without a missed fire", async () => {
  await withZoneRepo(async ({ workflowRepo, states, service }) => {
    const workflow = dailyWorkflow("Asia/Tokyo");
    await workflowRepo.save(workflow);
    await states.save({
      workflowId: workflow.id,
      workflowName: workflow.name,
      lastEvaluatedFireTime: "2026-10-01T22:00:00.000Z",
      cronExpression: "0 7 * * *",
      timezone: "Asia/Tokyo",
    });
    const now = Date.parse("2026-10-20T12:00:00.000Z");
    const scheduled = service(now);
    await scheduled.start();
    assertEquals(
      (await states.get(workflow.id))?.lastEvaluatedFireTime,
      "2026-10-01T22:00:00.000Z",
    );

    await workflowRepo.save(dailyWorkflow("Europe/Berlin", workflow.id));
    await scheduled.rescanWorkflows();

    await waitFor(
      async () => (await states.get(workflow.id))?.timezone === "Europe/Berlin",
      "the state measured in the new zone",
    );
    const state = await states.get(workflow.id);
    assertEquals(state?.lastEvaluatedFireTime, new Date(now).toISOString());
    assertEquals(state?.cronExpression, "0 7 * * *");
    assertEquals(state?.lastMissed, undefined);
  });
});
