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
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { Definition } from "../domain/definitions/definition.ts";
import { LifecycleDefinitionSchema } from "../domain/models/lifecycle.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { YamlDefinitionRepository } from "../infrastructure/persistence/yaml_definition_repository.ts";
import { claimTimerFire } from "./lifecycle_timer_claims.ts";
import type {
  TimerBehavior,
  VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import {
  LifecycleTriggerService,
  triggerDeclarations,
  type TriggerFiring,
} from "./lifecycle_trigger_service.ts";
import { lifecycleTriggerTargetResolver } from "./lifecycle_trigger_target_resolver.ts";
import type { LifecycleTriggerAuditEvent } from "./trigger_audit.ts";

const CHANGE = "@test/change";
const RELEASE = "@test/release";

function changeLifecycle(target: string) {
  return LifecycleDefinitionSchema.parse({
    states: ["draft", "review", "approved"],
    transitions: {
      submit: { from: ["draft"], to: "review" },
      approve: { from: ["review"], to: "approved" },
    },
    triggers: [{
      on: { transition: { type: RELEASE, to: "shipped", target } },
      in: ["review"],
      run: "approve",
    }],
  });
}

const RELEASE_LIFECYCLE = LifecycleDefinitionSchema.parse({
  states: ["open", "shipped"],
  transitions: { ship: { from: ["open"], to: "shipped" } },
});

function read(state: string, version: number): VersionedLifecycleRead {
  return {
    kind: "read",
    version,
    value: {
      state,
      previousState: null,
      method: null,
      lifecycleOwner: CHANGE,
      transitionedAt: "2026-12-14T08:59:50.000Z",
    },
  };
}

async function run(target: string) {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-trigger-wiring-" });
  try {
    await ensureDir(join(repoDir, "models"));
    const definitionRepo = new YamlDefinitionRepository(repoDir);
    const behaviors: Record<string, { b: TimerBehavior; d: Definition }> = {};
    for (
      const [name, type, globalArguments] of [
        ["change-1", CHANGE, {}],
        ["change-2", CHANGE, {}],
        ["rel-1", RELEASE, { change: "change-1" }],
      ] as const
    ) {
      const d = Definition.create({ name, globalArguments });
      await definitionRepo.save(ModelType.create(type), d);
      behaviors[name] = { b: { id: d.id, name, type }, d };
    }
    const lifecycle = changeLifecycle(target);
    const records = new Map<string, VersionedLifecycleRead>([
      [behaviors["change-1"].b.id, read("review", 1)],
      [behaviors["change-2"].b.id, read("review", 1)],
      [behaviors["rel-1"].b.id, read("open", 1)],
    ]);
    const claims = new Map<string, Uint8Array>();
    const fired: TriggerFiring[] = [];
    const audits: LifecycleTriggerAuditEvent[] = [];
    const service = new LifecycleTriggerService({
      leads: () => true,
      now: () => new Date("2026-12-14T08:59:55.000Z"),
      watched: () =>
        Promise.resolve([
          ...["change-1", "change-2"].map((n) => ({
            behavior: behaviors[n].b,
            definition: behaviors[n].d,
            lifecycle,
          })),
          {
            behavior: behaviors["rel-1"].b,
            definition: behaviors["rel-1"].d,
            lifecycle: RELEASE_LIFECYCLE,
          },
        ]),
      watchOf: () => Promise.resolve(undefined),
      declarations: () =>
        triggerDeclarations([[CHANGE, lifecycle.triggers ?? []]]),
      readRecord: (behavior) =>
        Promise.resolve(records.get(behavior.id) ?? { kind: "absent" }),
      readVersions: (behavior) => {
        const latest = records.get(behavior.id);
        return Promise.resolve(latest?.kind === "read" ? [latest.version] : []);
      },
      readVersion: (behavior) =>
        Promise.resolve(records.get(behavior.id) ?? { kind: "absent" }),
      claim: (key) =>
        claimTimerFire(
          {
            putIfAbsent: (k: string, data: Uint8Array) => {
              if (claims.has(k)) return Promise.resolve(false);
              claims.set(k, data);
              return Promise.resolve(true);
            },
          },
          key,
          "serve-1",
        ),
      release: (key) => {
        claims.delete(key);
        return Promise.resolve();
      },
      isClaimed: (key) => Promise.resolve(claims.has(key)),
      authorize: (firing) =>
        Promise.resolve({
          allowed: true,
          behaviorIdOrName: firing.behavior.id,
          action: "run",
          resource: { kind: "model", name: firing.behavior.name, fields: {} },
          decision: null,
        }),
      onDenied: () => {},
      fire: (firing) => {
        fired.push(firing);
        return Promise.resolve({ kind: "ran", runId: `run-${fired.length}` });
      },
      audit: (event) => {
        audits.push(event);
      },
      reap: () => Promise.resolve(0),
      resolveTargets: lifecycleTriggerTargetResolver(
        { get: () => undefined },
        { definitionRepo },
        repoDir,
      ),
      every: () => () => {},
    });
    await service.atLead();
    records.set(behaviors["rel-1"].b.id, read("shipped", 2));
    for (let i = 0; i < 10; i++) await service.tick();
    return {
      fired: fired.map((f) => f.behavior.name),
      skipped: audits.flatMap((a) =>
        a.kind === "trigger_skipped" ? [a.reason] : []
      ),
    };
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

Deno.test("trigger target wiring: another type's transition runs the method on the definition its target names, and only that one", async () => {
  assertEquals(await run("${{ self.globalArguments.change }}"), {
    fired: ["change-1"],
    skipped: [],
  });
});

Deno.test("trigger target wiring: a target reading beyond its source fires nothing and is audited as target_failed", async () => {
  assertEquals(await run('${{ vault.get("prod", "change") }}'), {
    fired: [],
    skipped: ["target_failed"],
  });
});
