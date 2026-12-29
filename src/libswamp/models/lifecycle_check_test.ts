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
import { z } from "zod";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { Data } from "../../domain/data/data.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import type { LifecycleDefinition } from "../../domain/models/lifecycle.ts";
import {
  writeLifecycleIntent,
  writeLifecycleRecord,
} from "../../domain/models/lifecycle_store.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createModelLifecycleCheckDeps,
  modelLifecycleCheck,
  type ModelLifecycleCheckEvent,
} from "./lifecycle_check.ts";

const LIFECYCLE = {
  states: ["draft", "review", "done", "stuck"],
  initial: "draft",
  final: ["done", "stuck"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    approve: {
      from: ["review"],
      to: "done",
      limit: { times: 1, then: "stuck" },
      requires: {
        when:
          "${{ lifecycle.state == 'review' && !has(lifecycle.counts.approve) }}",
      },
    },
  },
} as LifecycleDefinition;

interface Harness {
  type: ModelType;
  definition: Definition;
  repo: InMemoryUnifiedDataRepository;
  check(method: string, modelId?: string): Promise<ModelLifecycleCheckEvent>;
}

async function withBehavior(
  lifecycle: unknown,
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const type = ModelType.create(
    `@test/lifecycle-check-${crypto.randomUUID().slice(0, 8)}`,
  );
  const noop = () => Promise.resolve({});
  withMockedEnv({}, () =>
    modelRegistry.register({
      type,
      version: "2026.12.17.1",
      methods: {
        submit: {
          description: "Submit",
          arguments: z.object({}),
          execute: noop,
        },
        approve: {
          description: "Approve",
          arguments: z.object({}),
          execute: noop,
        },
        show: {
          description: "Show",
          kind: "read",
          arguments: z.object({}),
          execute: noop,
        },
      },
      ...(lifecycle === undefined
        ? {}
        : { lifecycle: lifecycle as LifecycleDefinition }),
    }));
  const definition = Definition.create({ name: "change" });
  const definitions = {
    findById: (asked: ModelType, id: string) =>
      Promise.resolve(
        asked.normalized === type.normalized && id === definition.id
          ? definition
          : null,
      ),
  } as unknown as DefinitionRepository;
  const catalog = new CatalogStore(":memory:");
  const repo = new InMemoryUnifiedDataRepository(catalog);
  try {
    const deps = createModelLifecycleCheckDeps(definitions, repo);
    await fn({
      type,
      definition,
      repo,
      check: async (method, modelId = definition.id) => {
        const events = await collect<ModelLifecycleCheckEvent>(
          modelLifecycleCheck(createLibSwampContext(), deps, {
            modelType: type,
            modelId,
            method,
          }),
        );
        return events[events.length - 1];
      },
    });
  } finally {
    modelRegistry.invalidateType(type);
    catalog.close();
  }
}

function record(state: string, counts?: Record<string, number>) {
  return {
    state,
    previousState: "draft",
    method: "submit",
    lifecycleOwner: "",
    transitionedAt: "2026-12-17T00:00:00.000Z",
    ...(counts ? { counts } : {}),
  };
}

const data = (e: ModelLifecycleCheckEvent) =>
  e.kind === "completed" ? e.data : undefined;
const code = (e: ModelLifecycleCheckEvent) =>
  e.kind === "error" ? e.error.code : data(e)?.code;

Deno.test("modelLifecycleCheck: an unknown behavior, an unknown method and a type without a lifecycle are errors", async () => {
  await withBehavior(LIFECYCLE, async (h) => {
    assertEquals(
      code(await h.check("approve", "missing")),
      "not_found",
    );
    const unknown = await h.check("nope");
    assertEquals(code(unknown), "unknown_method");
    assertEquals(
      unknown.kind === "error" &&
        unknown.error.message.endsWith(
          "Available methods: submit, approve, show",
        ),
      true,
    );
  });
  await withBehavior(undefined, async (h) => {
    assertEquals(code(await h.check("approve")), "lifecycle_absent");
  });
});

Deno.test("modelLifecycleCheck: an invalid lifecycle refuses a mutating method and lets a read method run, as a run does", async () => {
  await withBehavior(undefined, async (h) => {
    // an own lifecycle is refused when it registers; an attached one is
    // recorded with its refusal
    modelRegistry.recordLifecycleAttachment(h.type, {
      sourcePath: "/ext/broken.ts",
      owner: "@test/broken",
      lifecycle: LIFECYCLE,
      refusal: "the attached lifecycle is invalid",
    });
    try {
      assertEquals(code(await h.check("submit")), "lifecycle_invalid");
      assertEquals(data(await h.check("show"))?.allowed, true);
    } finally {
      modelRegistry.removeLifecycleAttachments(h.type);
    }
  });
});

Deno.test("modelLifecycleCheck: an unreadable record refuses with the run's code and repair hint, and a read method still runs", async () => {
  await withBehavior(LIFECYCLE, async (h) => {
    await h.repo.save(
      h.type,
      h.definition.id,
      Data.create({
        name: "_lifecycle",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 1,
        tags: { type: "resource", specName: "_lifecycle" },
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: h.definition.id,
        },
      }),
      new TextEncoder().encode("not json"),
    );
    const refused = data(await h.check("submit"));
    assertEquals(refused?.allowed, false);
    assertEquals(refused?.code, "lifecycle_changed");
    assertEquals(refused?.message?.includes("lifecycle set"), true);
    assertEquals(data(await h.check("show"))?.allowed, true);
  });
});

Deno.test("modelLifecycleCheck: an unsettled intent no record answers is a lost transition", async () => {
  await withBehavior(LIFECYCLE, async (h) => {
    const key = {
      repo: h.repo,
      type: h.type,
      modelId: h.definition.id,
      behaviorName: h.definition.name,
    };
    await writeLifecycleIntent(key, {
      runId: "run-lost",
      method: "submit",
      from: "draft",
      to: "review",
      startedAt: "2026-12-17T00:00:00.000Z",
      settled: false,
    });
    assertEquals(code(await h.check("submit")), "lifecycle_transition_lost");
  });
});

Deno.test("modelLifecycleCheck: wrong state, a met and an unmet condition, and a limit-redirected run that skips it", async () => {
  await withBehavior(LIFECYCLE, async (h) => {
    const key = {
      repo: h.repo,
      type: h.type,
      modelId: h.definition.id,
      behaviorName: h.definition.name,
    };
    assertEquals(code(await h.check("approve")), "wrong_state");
    const owner = h.type.normalized;
    await writeLifecycleRecord(key, {
      ...record("review"),
      lifecycleOwner: owner,
    });
    const met = data(await h.check("approve"));
    assertEquals(
      [met?.allowed, met?.to, met?.condition?.result],
      [true, "done", "met"],
    );
    await writeLifecycleRecord(key, {
      ...record("review", { approve: 1 }),
      lifecycleOwner: owner,
    });
    const redirected = data(await h.check("approve"));
    assertEquals(
      [
        redirected?.allowed,
        redirected?.to,
        redirected?.limited,
        redirected?.condition?.result,
      ],
      [true, "stuck", true, "skipped"],
    );
  });
});

Deno.test("modelLifecycleCheck: an unmet condition reports the run's refusal code and the condition's result", async () => {
  const lifecycle = {
    ...LIFECYCLE,
    transitions: {
      ...LIFECYCLE.transitions,
      approve: {
        from: ["review"],
        to: "done",
        requires: { when: "${{ false }}", message: "Not yet." },
      },
    },
  };
  await withBehavior(lifecycle, async (h) => {
    const key = {
      repo: h.repo,
      type: h.type,
      modelId: h.definition.id,
      behaviorName: h.definition.name,
    };
    await writeLifecycleRecord(key, {
      ...record("review"),
      lifecycleOwner: h.type.normalized,
    });
    const refused = data(await h.check("approve"));
    assertEquals(
      [refused?.allowed, refused?.code, refused?.condition?.result],
      [false, "requires_not_met", "not_met"],
    );
    assertEquals(refused?.message?.endsWith("Not yet."), true);
  });
});
