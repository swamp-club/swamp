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
import { stringify as stringifyYaml } from "@std/yaml";
import { modelRegistry } from "../src/domain/models/model.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

const on = (actions: ("read" | "write" | "run" | "tag")[]) =>
  grant({ actions, resource: { kind: "model", pattern: "*" } });
const WRITER = [on(["read", "write", "run", "tag"])];
const RUNNER = [on(["run"])];
const ADMIN = [
  grant({ actions: ["admin"], resource: { kind: "access", pattern: "*" } }),
];

/** a repo whose type says that only an admin defines its behaviors */
function withAdminDefinedType(
  fn: (repo: ServeRepo) => Promise<void>,
): Promise<void> {
  return withServeRepo(async (repo) => {
    modelRegistry.get(repo.modelType)!.definedBy = "admin";
    await fn(repo);
  });
}

const send = (
  repo: ServeRepo,
  grants: typeof WRITER,
  type: string,
  payload: Record<string, unknown>,
) =>
  sendRequest(createServeCtx(repo, grants), {
    type,
    id: crypto.randomUUID(),
    payload,
  });

function outcome(frames: Frame[]): string {
  const said = [
    errorFrame(frames)?.error,
    ...frames.map((frame) => frame.event),
  ];
  // a run reports its refusal as an event
  return /"code":"unauthorized"/.test(JSON.stringify(said))
    ? "refused"
    : "allowed";
}

Deno.test("admin-defined type: write does not define a behavior, and an admin does", async () => {
  await withAdminDefinedType(async (repo) => {
    const model = await saveModel(repo, "agent");
    const { definitionRepo } = repo.repoContext;
    const names = async () =>
      (await definitionRepo.findAll(repo.modelType)).map((d) => d.name).sort();
    const changed = stringifyYaml({
      ...JSON.parse(JSON.stringify(model.toData())),
      tags: { changed: "yes" },
    });
    const writes: [string, Record<string, unknown>][] = [
      ["model.create", { typeArg: repo.modelType.normalized, name: "made" }],
      ["model.edit", { modelIdOrName: "agent", content: changed }],
      ["model.method.run", {
        modelIdOrName: "direct",
        methodName: "noop",
        typeArg: repo.modelType.normalized,
        definitionName: "direct",
      }],
      ["model.delete", { modelIdOrName: "agent" }],
    ];
    for (const [type, payload] of writes) {
      const frames = await send(repo, WRITER, type, payload);
      assertEquals(outcome(frames), "refused", JSON.stringify(frames));
      assertEquals(await names(), ["agent"], type);
      const stored = await definitionRepo.findByNameGlobal("agent");
      assertEquals(stored?.definition.tags.changed, undefined, type);
      assertEquals(
        (await definitionRepo.findByNameGlobal("direct")) === null,
        true,
      );
    }
    for (const [type, payload] of writes) {
      const frames = await send(repo, ADMIN, type, payload);
      assertEquals(outcome(frames), "allowed", JSON.stringify(frames));
    }
    assert(await definitionRepo.findByNameGlobal("made"));
    assert(await definitionRepo.findByNameGlobal("direct"));
    assertEquals(await definitionRepo.findByNameGlobal("agent"), null);
  });
});

Deno.test("admin-defined type: the same writes stay open to write on a type that declares nothing", async () => {
  await withServeRepo(async (repo) => {
    const frames = await send(repo, WRITER, "model.create", {
      typeArg: repo.modelType.normalized,
      name: "made",
    });
    assertEquals(outcome(frames), "allowed", JSON.stringify(frames));
  });
});

Deno.test("admin-defined type: running one stays an ordinary run grant", async () => {
  await withAdminDefinedType(async (repo) => {
    await saveModel(repo, "agent");
    const frames = await send(repo, RUNNER, "model.method.run", {
      modelIdOrName: "agent",
      methodName: "noop",
    });
    assertEquals(outcome(frames), "allowed", JSON.stringify(frames));
  });
});
