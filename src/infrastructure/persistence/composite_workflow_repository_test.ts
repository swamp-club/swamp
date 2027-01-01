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

import { assertEquals, assertStrictEquals } from "@std/assert";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { CompositeWorkflowRepository } from "./composite_workflow_repository.ts";
import { ExtensionWorkflowRepository } from "./extension_workflow_repository.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import {
  createWorkflowId,
  type WorkflowId,
} from "../../domain/workflows/workflow_id.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";

class InMemoryWorkflowRepository implements WorkflowRepository {
  private workflows: Map<string, Workflow> = new Map();

  constructor(workflows: Workflow[] = []) {
    for (const w of workflows) {
      this.workflows.set(w.id, w);
    }
  }

  findById(id: WorkflowId): Promise<Workflow | null> {
    return Promise.resolve(this.workflows.get(id) ?? null);
  }

  findByName(name: string): Promise<Workflow | null> {
    for (const w of this.workflows.values()) {
      if (w.name === name) return Promise.resolve(w);
    }
    return Promise.resolve(null);
  }

  findAll(): Promise<Workflow[]> {
    return Promise.resolve([...this.workflows.values()]);
  }

  create(workflow: Workflow): Promise<void> {
    return this.save(workflow);
  }

  save(workflow: Workflow): Promise<void> {
    this.workflows.set(workflow.id, workflow);
    return Promise.resolve();
  }

  delete(id: WorkflowId): Promise<void> {
    this.workflows.delete(id);
    return Promise.resolve();
  }

  nextId(): WorkflowId {
    return createWorkflowId(crypto.randomUUID());
  }

  getPath(id: WorkflowId): string {
    return `workflows/workflow-${id}.yaml`;
  }
}

function createTestWorkflow(name: string, id?: string): Workflow {
  return Workflow.create({
    id: id ?? crypto.randomUUID(),
    name,
  });
}

Deno.test("CompositeWorkflowRepository findByName checks primary first", async () => {
  const primaryWorkflow = createTestWorkflow("shared-name");
  const extensionWorkflow = createTestWorkflow("shared-name");

  const primary = new InMemoryWorkflowRepository([primaryWorkflow]);
  const extension = new InMemoryWorkflowRepository([extensionWorkflow]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const result = await composite.findByName("shared-name");
  assertEquals(result?.id, primaryWorkflow.id);
});

Deno.test("CompositeWorkflowRepository findByName falls back to extension", async () => {
  const extensionWorkflow = createTestWorkflow("ext-only");

  const primary = new InMemoryWorkflowRepository([]);
  const extension = new InMemoryWorkflowRepository([extensionWorkflow]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const result = await composite.findByName("ext-only");
  assertEquals(result?.id, extensionWorkflow.id);
});

Deno.test("CompositeWorkflowRepository findByName returns null when not found in either", async () => {
  const primary = new InMemoryWorkflowRepository([]);
  const extension = new InMemoryWorkflowRepository([]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const result = await composite.findByName("nonexistent");
  assertEquals(result, null);
});

Deno.test("CompositeWorkflowRepository findById checks primary first", async () => {
  const id = createWorkflowId(crypto.randomUUID());
  const primaryWorkflow = createTestWorkflow("primary-wf", id);

  const primary = new InMemoryWorkflowRepository([primaryWorkflow]);
  const extension = new InMemoryWorkflowRepository([]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const result = await composite.findById(id);
  assertEquals(result?.name, "primary-wf");
});

Deno.test("CompositeWorkflowRepository findById falls back to extension", async () => {
  const id = createWorkflowId(crypto.randomUUID());
  const extensionWorkflow = createTestWorkflow("ext-wf", id);

  const primary = new InMemoryWorkflowRepository([]);
  const extension = new InMemoryWorkflowRepository([extensionWorkflow]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const result = await composite.findById(id);
  assertEquals(result?.name, "ext-wf");
});

Deno.test("CompositeWorkflowRepository findAll deduplicates by name, primary wins", async () => {
  const primaryWorkflow = createTestWorkflow("shared-name");
  const extWorkflow1 = createTestWorkflow("shared-name");
  const extWorkflow2 = createTestWorkflow("ext-unique");

  const primary = new InMemoryWorkflowRepository([primaryWorkflow]);
  const extension = new InMemoryWorkflowRepository([
    extWorkflow1,
    extWorkflow2,
  ]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const results = await composite.findAll();
  assertEquals(results.length, 2);

  const names = results.map((w) => w.name);
  assertEquals(names.includes("shared-name"), true);
  assertEquals(names.includes("ext-unique"), true);

  const sharedWorkflow = results.find((w) => w.name === "shared-name");
  assertEquals(sharedWorkflow?.id, primaryWorkflow.id);
});

Deno.test("CompositeWorkflowRepository save delegates to primary", async () => {
  const primary = new InMemoryWorkflowRepository([]);
  const extension = new InMemoryWorkflowRepository([]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const workflow = createTestWorkflow("new-workflow");
  await composite.save(workflow);

  const found = await primary.findByName("new-workflow");
  assertEquals(found?.id, workflow.id);
});

Deno.test("CompositeWorkflowRepository delete delegates to primary", async () => {
  const workflow = createTestWorkflow("to-delete");
  const primary = new InMemoryWorkflowRepository([workflow]);
  const extension = new InMemoryWorkflowRepository([]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  await composite.delete(workflow.id);

  const found = await primary.findById(workflow.id);
  assertEquals(found, null);
});

Deno.test("CompositeWorkflowRepository works with null extension (backwards compat)", async () => {
  const workflow = createTestWorkflow("primary-only");
  const primary = new InMemoryWorkflowRepository([workflow]);
  const composite = new CompositeWorkflowRepository(primary, null);

  const all = await composite.findAll();
  assertEquals(all.length, 1);

  const byName = await composite.findByName("primary-only");
  assertEquals(byName?.id, workflow.id);

  const notFound = await composite.findByName("nonexistent");
  assertEquals(notFound, null);

  const byId = await composite.findById(workflow.id);
  assertEquals(byId?.id, workflow.id);

  const notFoundId = await composite.findById(
    createWorkflowId(crypto.randomUUID()),
  );
  assertEquals(notFoundId, null);
});

Deno.test("CompositeWorkflowRepository nextId delegates to primary", () => {
  const primary = new InMemoryWorkflowRepository([]);
  const composite = new CompositeWorkflowRepository(primary, null);

  const id = composite.nextId();
  assertEquals(typeof id, "string");
  assertEquals(id.length > 0, true);
});

Deno.test("CompositeWorkflowRepository getPath delegates to primary", () => {
  const primary = new InMemoryWorkflowRepository([]);
  const composite = new CompositeWorkflowRepository(primary, null);

  const id = createWorkflowId("test-id");
  const path = composite.getPath(id);
  assertEquals(path, "workflows/workflow-test-id.yaml");
});

Deno.test("CompositeWorkflowRepository.findAllById: the workflows findAll returns with that ID, across both repositories", async () => {
  const shared = crypto.randomUUID();
  const original = createTestWorkflow("original", shared);
  const copy = createTestWorkflow("copy", shared);
  const shadowed = createTestWorkflow("taken", shared);
  const composite = new CompositeWorkflowRepository(
    new InMemoryWorkflowRepository([original, createTestWorkflow("taken")]),
    new InMemoryWorkflowRepository([copy]),
  );
  const expected = (await composite.findAll()).filter((w) => w.id === shared);
  assertEquals(
    (await composite.findAllById(createWorkflowId(shared))).map((w) => w.name),
    expected.map((w) => w.name),
  );
  assertEquals(expected.map((w) => w.name), ["original", "copy"]);

  // An extension workflow a primary one shadows by name is left out, as
  // findAll leaves it out.
  const hiding = new CompositeWorkflowRepository(
    new InMemoryWorkflowRepository([original, createTestWorkflow("taken")]),
    new InMemoryWorkflowRepository([shadowed]),
  );
  assertEquals(
    (await hiding.findAllById(createWorkflowId(shared))).map((w) => w.name),
    ["original"],
  );
  assertEquals(
    await new CompositeWorkflowRepository(
      new InMemoryWorkflowRepository([original]),
      null,
    ).findAllById(createWorkflowId(crypto.randomUUID())),
    [],
  );
});

Deno.test("CompositeWorkflowRepository findAllListings lists findAll, deduplicated by name with primary winning", async () => {
  const shared = createTestWorkflow("shared");
  const primary = new InMemoryWorkflowRepository([
    createTestWorkflow("primary-only"),
    shared,
  ]);
  const extension = new InMemoryWorkflowRepository([
    createTestWorkflow("shared"),
    createTestWorkflow("extension-only"),
  ]);
  const composite = new CompositeWorkflowRepository(primary, extension);

  const listings = await composite.findAllListings();
  assertEquals(
    listings.map((l) => [l.id, l.name]),
    (await composite.findAll()).map((w) => [w.id, w.name]),
  );
  assertEquals(listings.find((l) => l.name === "shared")?.id, shared.id);
  assertEquals(
    (await new CompositeWorkflowRepository(primary, null).findAllListings())
      .map((l) => l.name),
    ["primary-only", "shared"],
  );
});

class CountingExtensionWorkflowRepository extends ExtensionWorkflowRepository {
  walks = 0;
  fullReads = 0;

  protected override scanListings() {
    this.walks++;
    return super.scanListings();
  }

  override findAll(): Promise<Workflow[]> {
    this.fullReads++;
    return super.findAll();
  }
}

Deno.test("CompositeWorkflowRepository findAllListings lists the extension through its listings, not findAll", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-composite-list-test-" });
  try {
    const shared = createTestWorkflow("shared");
    for (const name of ["shared", "ext-only"]) {
      await Deno.writeTextFile(
        join(dir, `${name}.yaml`),
        stringifyYaml({
          id: crypto.randomUUID(),
          name,
          version: 1,
          jobs: [{
            name: "job",
            steps: [{
              name: "step",
              task: {
                type: "model_method",
                modelIdOrName: "model",
                methodName: "method",
              },
            }],
          }],
        }),
      );
    }
    const extension = new CountingExtensionWorkflowRepository(dir);
    const composite = new CompositeWorkflowRepository(
      new InMemoryWorkflowRepository([shared]),
      extension,
    );

    const listings = await composite.findAllListings();

    assertEquals(listings.map((l) => l.name), ["shared", "ext-only"]);
    assertEquals(listings[0].id, shared.id);
    assertEquals(extension.walks, 1);
    assertEquals(extension.fullReads, 0);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("CompositeWorkflowRepository.memoizedView: keeps primary precedence and reads the extension once", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-composite-view-test-" });
  try {
    const primaryShared = createTestWorkflow("shared");
    const extensionShared = createTestWorkflow("shared");
    const extensionOnly = createTestWorkflow("ext-only");
    for (const workflow of [extensionShared, extensionOnly]) {
      await Deno.writeTextFile(
        join(dir, `${workflow.name}.yaml`),
        stringifyYaml({
          id: workflow.id,
          name: workflow.name,
          version: 1,
          jobs: [{
            name: "job",
            steps: [{
              name: "step",
              task: {
                type: "model_method",
                modelIdOrName: "model",
                methodName: "method",
              },
            }],
          }],
        }),
      );
    }
    const extension = new CountingExtensionWorkflowRepository(dir);
    const composite = new CompositeWorkflowRepository(
      new InMemoryWorkflowRepository([primaryShared]),
      extension,
    );

    const view = composite.memoizedView();

    assertEquals((await view.findByName("shared"))?.id, primaryShared.id);
    assertEquals(
      (await view.findById(extensionShared.id as WorkflowId))?.id,
      extensionShared.id,
    );
    assertEquals((await view.findByName("ext-only"))?.id, extensionOnly.id);
    assertEquals(extension.walks, 1);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("CompositeWorkflowRepository.memoizedView: is the composite itself when the extension has no view", () => {
  const withoutExtension = new CompositeWorkflowRepository(
    new InMemoryWorkflowRepository(),
    null,
  );
  const withPlainExtension = new CompositeWorkflowRepository(
    new InMemoryWorkflowRepository(),
    new InMemoryWorkflowRepository(),
  );

  assertStrictEquals(withoutExtension.memoizedView(), withoutExtension);
  assertStrictEquals(withPlainExtension.memoizedView(), withPlainExtension);
});

Deno.test("CompositeWorkflowRepository.memoizedView: the primary stays live", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-composite-view-test-" });
  try {
    const primary = new InMemoryWorkflowRepository();
    const view = new CompositeWorkflowRepository(
      primary,
      new ExtensionWorkflowRepository(dir),
    ).memoizedView();
    assertEquals(await view.findByName("later"), null);

    const later = createTestWorkflow("later");
    await primary.save(later);

    assertEquals((await view.findByName("later"))?.id, later.id);
    assertEquals((await view.findById(later.id as WorkflowId))?.id, later.id);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
