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
import { Definition } from "../domain/definitions/definition.ts";
import type { LifecycleTrigger } from "../domain/models/lifecycle.ts";
import { lifecycleExpressionRoot } from "../domain/models/lifecycle_requires.ts";
import { triggerEventId } from "../domain/models/lifecycle_trigger_firing.ts";
import type {
  SignalSender,
  SignalSendOutcome,
  SignalSendRequest,
} from "../domain/models/signal_sender.ts";
import {
  authorizeTriggerFiring,
  fireTrigger,
  type TriggerActionDeps,
} from "./lifecycle_trigger_actions.ts";
import type { TriggerFiring } from "./lifecycle_trigger_service.ts";

const SIGNAL: LifecycleTrigger = {
  on: { transition: { to: "approved" } },
  signal: {
    workflow: "deploy",
    key: "ready",
    payload: { owner: "${{ self.globalArguments.owner }}" },
  },
};

function firing(trigger: LifecycleTrigger): TriggerFiring {
  return {
    key: "k",
    behavior: { id: "b1", name: "change-1", type: "@test/change" },
    trigger,
    event: "v3",
    depth: 2,
    chainId: "b1:v1",
    lifecycle: lifecycleExpressionRoot("approved", undefined),
  };
}

function deps(options: {
  send?: () => Promise<SignalSendOutcome>;
  definition?: Definition | null;
  noSender?: boolean;
  fleetGuard?: TriggerActionDeps["fleetGuard"];
  schema?: z.ZodTypeAny;
  unloaded?: boolean;
} = {}) {
  const sent: SignalSendRequest[] = [];
  const runs: string[] = [];
  const sender: SignalSender = {
    send(request) {
      sent.push(request);
      return options.send?.() ?? Promise.resolve({ outcome: "held" });
    },
  };
  const built: TriggerActionDeps = {
    run: (_firing, method) => {
      runs.push(method);
      return Promise.resolve({ kind: "ran", runId: "r1" });
    },
    currentDefinition: () =>
      Promise.resolve(
        options.definition === undefined
          ? Definition.create({
            name: "change-1",
            type: "@test/change",
            globalArguments: { owner: "alice" },
          })
          : options.definition,
      ),
    behaviorType: () =>
      Promise.resolve(
        options.unloaded ? undefined : { globalArguments: options.schema },
      ),
    ...(options.noSender ? {} : { sender }),
    ...(options.fleetGuard ? { fleetGuard: options.fleetGuard } : {}),
  };
  return { deps: built, sent, runs };
}

const live = () => new AbortController().signal;

Deno.test("authorizeTriggerFiring: a run is decided by the run authorizer, a signal is left to its delivery", async () => {
  const asked: string[][] = [];
  const authorizeRun = (id: string, method: string) => {
    asked.push([id, method]);
    return Promise.resolve({
      allowed: false,
      behaviorIdOrName: id,
      action: "run" as const,
      resource: { kind: "model" as const, name: id, fields: {} },
      decision: null,
    });
  };
  const run = firing({ on: SIGNAL.on, run: "close" });
  assertEquals(
    (await authorizeTriggerFiring(run, authorizeRun)).allowed,
    false,
  );
  assertEquals(
    await authorizeTriggerFiring(firing(SIGNAL), authorizeRun),
    { allowed: true },
  );
  assertEquals(asked, [["b1", "close"]]);
});

Deno.test("fireTrigger: a run trigger runs its method and sends nothing", async () => {
  const { deps: d, sent, runs } = deps();
  const outcome = await fireTrigger(
    firing({ on: SIGNAL.on, run: "close" }),
    live(),
    d,
  );
  assertEquals(outcome, { kind: "ran", runId: "r1" });
  assertEquals([runs, sent], [["close"], []]);
});

Deno.test("fireTrigger: a signal is sent as the trigger service with its derived key and the firing's chain", async () => {
  const { deps: d, sent, runs } = deps();
  assertEquals(await fireTrigger(firing(SIGNAL), live(), d), {
    kind: "signalled",
    workflow: "deploy",
    key: "ready",
    result: { outcome: "held" },
  });
  assertEquals(runs, []);
  assertEquals(sent, [{
    workflow: "deploy",
    key: "ready",
    payload: { owner: "alice" },
    idempotencyKey: `lt:b1:${triggerEventId(SIGNAL)}:v3`,
    sender: { kind: "service", id: "lifecycle-trigger" },
    chain: { id: "b1:v1", depth: 2 },
  }]);
});

Deno.test("fireTrigger: an edited workflow, scope or payload keeps the event's idempotency key, and another event has its own", async () => {
  const { deps: d, sent } = deps();
  const { signal } = SIGNAL;
  for (
    const trigger of [
      SIGNAL,
      { ...SIGNAL, signal: { ...signal!, payload: { note: "edited" } } },
      { ...SIGNAL, signal: { ...signal!, scope: "${{ self.id }}" } },
      { ...SIGNAL, signal: { ...signal!, workflow: "renamed" } },
      { on: { schedule: "0 9 * * *" }, signal: signal! },
    ]
  ) await fireTrigger(firing(trigger), live(), d);
  const keys = sent.map((s) => s.idempotencyKey);
  assertEquals(new Set(keys.slice(0, 4)).size, 1);
  assertEquals(new Set(keys).size, 2);
});

Deno.test("fireTrigger: a refusal is final unless its cause may pass, and a cancelled send is offered again", async () => {
  const refusal = (code: string): SignalSendOutcome => ({
    outcome: "refused",
    code,
    message: "m",
  });
  const kind = async (send: () => Promise<SignalSendOutcome>) =>
    (await fireTrigger(firing(SIGNAL), live(), deps({ send }).deps)).kind;
  for (const code of ["forbidden", "not_found", "start_denied", "closed"]) {
    assertEquals(
      await kind(() => Promise.resolve(refusal(code))),
      "signalled",
      code,
    );
  }
  for (const code of ["failed", "busy", "already_pending"]) {
    assertEquals(
      await kind(() => Promise.resolve(refusal(code))),
      "unsent",
      code,
    );
  }
  assertEquals(await kind(() => Promise.resolve(refusal("aborted"))), "retry");
  assertEquals(await kind(() => Promise.reject(new Error("lost"))), "unsent");
  const { deps: d, sent } = deps();
  assertEquals(
    (await fireTrigger(firing(SIGNAL), AbortSignal.abort(), d)).kind,
    "retry",
  );
  assertEquals(sent, []);
});

Deno.test("fireTrigger: a definition, type or fleet that cannot be read leaves the signal unsent rather than throwing", async () => {
  const lost = () => Promise.reject(new Error("store down"));
  for (
    const broken of [
      { currentDefinition: lost },
      { behaviorType: lost },
      { fleetGuard: lost },
    ]
  ) {
    const { deps: d, sent } = deps();
    assertEquals(
      await fireTrigger(firing(SIGNAL), live(), { ...d, ...broken }),
      {
        kind: "unsent",
        workflow: "deploy",
        key: "ready",
        result: { outcome: "refused", code: "failed", message: "store down" },
      },
    );
    assertEquals(sent, []);
  }
});

Deno.test("fireTrigger: a signal the fleet guard holds is not sent, and a run trigger never asks it", async () => {
  let asked = 0;
  const { deps: d, sent, runs } = deps({
    fleetGuard: () => {
      asked++;
      return Promise.resolve({ code: "instance_outdated", message: "old" });
    },
  });
  assertEquals(await fireTrigger(firing(SIGNAL), live(), d), {
    kind: "unsent",
    workflow: "deploy",
    key: "ready",
    result: { outcome: "refused", code: "instance_outdated", message: "old" },
  });
  assertEquals([sent, asked], [[], 1]);
  await fireTrigger(firing({ on: SIGNAL.on, run: "close" }), live(), d);
  assertEquals([runs, asked], [["close"], 1]);
});

Deno.test("fireTrigger: no sender, a deleted behavior, an unloaded type and a failed expression are refusals that send nothing", async () => {
  // a sensitive argument is withheld, in every shape a schema can give it
  const sensitive = z.object({ owner: z.string().meta({ sensitive: true }) });
  for (
    const [options, code] of [
      [{ noSender: true }, "unsupported"],
      [{ definition: null }, "behavior_missing"],
      [{ unloaded: true }, "type_missing"],
      [{ schema: sensitive }, "payload_failed"],
      [{ schema: sensitive.transform((v) => [v.owner]) }, "payload_failed"],
      [{ schema: sensitive.transform((v) => v.owner) }, "payload_failed"],
    ] as const
  ) {
    const { deps: d, sent } = deps(options);
    const outcome = await fireTrigger(firing(SIGNAL), live(), d);
    assertEquals(
      outcome.kind === "signalled" && outcome.result.outcome === "refused" &&
        outcome.result.code,
      code,
    );
    assertEquals(sent, []);
  }
});
