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
import { z } from "zod";
import { parseGrantFile } from "../../domain/access/grant_file.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import {
  checkEventSources,
  type EventSourceCheckDeps,
  grantFilesAllowSignal,
} from "./event_source_check.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";
import { sourceEntry } from "./event_source_test_helpers.ts";

const workflow = Workflow.create({
  name: "fulfil-order",
  jobs: [Job.create({
    name: "main",
    steps: [Step.create({
      name: "wait",
      task: StepTask.waitForSignal(
        60,
        { type: "object", properties: {} },
        "order-event",
      ),
    })],
  })],
});

async function check(
  overrides: Partial<EventSourceConfigEntry>,
  deps: Partial<EventSourceCheckDeps> = {},
  configSchema: z.ZodTypeAny = z.object({ topic: z.string() }),
) {
  const type = `@acme/checked-${crypto.randomUUID().slice(0, 8)}`;
  let created = 0;
  eventSourceTypeRegistry.register({
    type,
    name: "Checked",
    description: "Checked",
    configSchema,
    create: () => {
      created++;
      return { run: () => Promise.resolve() };
    },
    origin: { kind: "pulled", extensionName: type },
  });
  try {
    const result = await checkEventSources(
      [sourceEntry({ type, config: { topic: "orders" }, ...overrides })],
      {
        loadType: () => Promise.resolve(),
        trustedCollectives: () => Promise.resolve(["acme"]),
        openVault: () => Promise.reject(new Error("no vault is needed")),
        workflowRepo: {
          findByName: (name) =>
            Promise.resolve(name === workflow.name ? workflow : null),
          findById: () => Promise.resolve(null),
        },
        workflowsMayBeElsewhere: false,
        reservedLabelKeys: [],
        ...deps,
      },
    );
    assertEquals(created, 0, "a check never creates a source");
    const messages = (found: readonly { message: string }[]) =>
      found.map(({ message }) => message);
    return {
      errors: messages(result.errors),
      warnings: messages(result.warnings),
    };
  } finally {
    eventSourceTypeRegistry.invalidateType(type);
  }
}

Deno.test("checkEventSources: a source serve could run has no findings", async () => {
  assertEquals(await check({}), { errors: [], warnings: [] });
});

Deno.test("checkEventSources: a type no extension provides, or that does not load", async () => {
  const unknown = await check({ type: "@acme/absent" });
  assertEquals(unknown.errors.length, 1);
  assertStringIncludes(unknown.errors[0], "not provided by any installed");
  const broken = await check({}, {
    loadType: () => Promise.reject(new Error("bad export")),
  });
  assertStringIncludes(broken.errors[0], "could not be loaded: bad export");
});

Deno.test("checkEventSources: a config the schema refuses", async () => {
  const found = await check({ config: { topic: 3 } });
  assertEquals(found.errors.length, 1);
  assertStringIncludes(found.errors[0], "topic");
});

Deno.test("checkEventSources: an untrusted collective's schema is given nothing, and no reference is read for it", async () => {
  let opened = 0;
  let parsed = 0;
  const found = await check({ config: { topic: "@vault=main/topic" } }, {
    trustedCollectives: () => Promise.resolve([]),
    openVault: () => {
      opened++;
      return Promise.reject(new Error("no vault is needed"));
    },
  }, z.object({ topic: z.string() }).refine(() => ++parsed > 0));
  assertEquals(found.errors.length, 1);
  assertStringIncludes(found.errors[0], "swamp extension trust add acme");
  assertEquals([found.warnings, opened, parsed], [[], 0, 0]);
});

Deno.test("checkEventSources: a reference that cannot be read here is a warning, since serve's machine may have it", async () => {
  const found = await withMockedEnv(
    { EVENT_ABSENT: undefined },
    () => check({ config: { topic: "@env=EVENT_ABSENT" } }),
  );
  assertEquals(found.errors, []);
  assertStringIncludes(found.warnings[0], "was not checked");
});

Deno.test("checkEventSources: a missing workflow is an error, or a warning where workflows come from the datastore", async () => {
  const signal = { workflow: "absent", key: "order-event" };
  const missing = await check({ signal });
  assertStringIncludes(missing.errors[0], 'the name or id "absent"');
  const elsewhere = await check({ signal }, { workflowsMayBeElsewhere: true });
  assertEquals(elsewhere.errors, []);
  assertStringIncludes(elsewhere.warnings[0], "may be in the datastore");
});

Deno.test("checkEventSources: a key the workflow never takes", async () => {
  const found = await check({
    signal: { workflow: "fulfil-order", key: "other" },
  });
  assertStringIncludes(found.errors[0], 'declares the key "other" neither');
});

Deno.test("checkEventSources: a workflow no grant file opens to event sources is a warning, and none is due where no grant is needed", async () => {
  const refused = await check({}, { grantFilesAllow: () => false });
  assertEquals(refused.errors, []);
  assertEquals(refused.warnings.length, 1);
  assertStringIncludes(
    refused.warnings[0],
    'no grant file lets service:event-source signal workflow "fulfil-order"',
  );
  const allowed = await check({}, { grantFilesAllow: () => true });
  assertEquals(allowed, { errors: [], warnings: [] });
});

Deno.test("checkEventSources: placing a source by what any worker can say of itself is a warning", async () => {
  const warnings = async (
    placement: Partial<EventSourceConfigEntry>,
    reservedLabelKeys: string[] = ["tier"],
  ) => (await check(placement, { reservedLabelKeys })).warnings;
  assertEquals(await warnings({ target: "plant-7" }), []);
  assertEquals(await warnings({ labels: { site: "7", tier: "ot" } }), []);
  for (
    const placement of [
      { labels: { site: "7" } },
      { platform: "linux" },
      { labels: { site: "7" }, platform: "linux" },
    ]
  ) {
    const [warning, ...others] = await warnings(placement);
    assertEquals(others, []);
    assertStringIncludes(warning, "reserved-worker-labels");
  }
  assertEquals((await warnings({ labels: { tier: "ot" } }, [])).length, 1);
});

Deno.test("grantFilesAllowSignal: decides on the files' own grants, a deny and the explicit rule included", () => {
  const allows = (yaml: string, signalRequiresExplicitGrant = false) =>
    grantFilesAllowSignal({
      repo: new Map([["a.yaml", parseGrantFile("a.yaml", yaml)]]),
    }, { signalRequiresExplicitGrant })(workflow);
  const grant = (
    actions: string,
    { subject = "service:event-source", effect = "allow", on = "fulfil-*" } =
      {},
  ) =>
    `  - { subject: "${subject}", effect: ${effect}, actions: [${actions}], resource: "workflow:${on}" }\n`;
  assertEquals(allows("grants:\n" + grant("signal")), true);
  assertEquals(allows("grants:\n" + grant("signal", { on: "other" })), false);
  assertEquals(
    allows("grants:\n" + grant("signal", { subject: "user:adam" })),
    false,
  );
  assertEquals(
    allows("grants:\n" + grant("signal") + grant("signal", { effect: "deny" })),
    false,
  );
  assertEquals(allows("grants:\n" + grant("run")), true);
  assertEquals(allows("grants:\n" + grant("run"), true), false);
  assertEquals(
    allows("grants:\n" + grant("signal", { subject: "username:adam" })),
    false,
  );
});
