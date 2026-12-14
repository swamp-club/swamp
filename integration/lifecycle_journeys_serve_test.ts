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
import { waitFor } from "@swamp-club/swamp-testing";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { ActiveRunRegistry } from "../src/serve/active_run_registry.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  parseWebhookFlag,
  type WebhookEvent,
  WebhookService,
} from "../src/serve/webhook.ts";
import { hmacSha256Hex } from "../src/serve/webhook_verifiers.ts";
import {
  errorText,
  openJourneyRepo,
  swamp,
  writeWorkflow,
} from "./lifecycle_journey_fixture.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
} from "./serve_request_harness.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const RUN_ONLY = [grant({ actions: ["read", "run"] })];
const WRITER = [grant({ actions: ["read", "run", "write"] })];
const SECRET = "journey-secret";
const BODY = '{"event":"approved"}';

function request(type: string, payload: Record<string, unknown>) {
  return { type, id: crypto.randomUUID(), payload };
}

function replyData(frames: Frame[], type: string): Record<string, unknown> {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const reply = frames.find((f) => f.type === type);
  assert(reply, `no ${type} reply in ${JSON.stringify(frames)}`);
  return (reply.payload as { data: Record<string, unknown> }).data;
}

// a refusal decided during the run arrives as the run's error event
function runErrorCode(frames: Frame[]): string | undefined {
  for (const frame of frames) {
    const event = frame.event as
      | { kind?: string; error?: { code?: string } }
      | undefined;
    if (event?.kind === "error") return event.error?.code ?? "error";
  }
  return errorFrame(frames)?.error?.code;
}

async function serveRun(
  ctx: ConnectionContext,
  method: string,
): Promise<string | undefined> {
  const frames = await sendRequest(
    ctx,
    request("model.method.run", {
      modelIdOrName: "s",
      methodName: method,
      inputs: {},
    }),
    undefined,
    { awaitRuns: true },
  );
  return runErrorCode(frames);
}

async function serveState(ctx: ConnectionContext) {
  const data = replyData(
    await sendRequest(ctx, request("model.get", { modelIdOrName: "s" })),
    "model.get",
  );
  const lifecycle = data.lifecycle as
    | { state: string; isFinal: boolean; allowedMethods: { method: string }[] }
    | undefined;
  assert(
    lifecycle,
    `model.get shows no lifecycle block: ${JSON.stringify(data)}`,
  );
  return {
    state: lifecycle.state,
    isFinal: lifecycle.isFinal,
    allowed: lifecycle.allowedMethods.map((m) => m.method).sort(),
  };
}

Deno.test({
  name:
    "lifecycle journeys through serve: runs and model.get move and show the state, a webhook-triggered workflow makes a move, and model.lifecycle.set needs write and repairs a lost transition",
  // the webhook service's background run outlives the request that queued it
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await using repo = await openJourneyRepo(3);
    const created = await swamp(repo, [
      "model",
      "create",
      repo.journeyType.normalized,
      "s",
    ]);
    assert(created.ok, errorText(created));
    await writeWorkflow(repo, "approve-hook", [
      [
        "      - name: approve",
        "        task:",
        "          type: model_method",
        "          modelIdOrName: s",
        "          methodName: approve",
      ].join("\n"),
    ]);

    const opened = await requireInitializedRepoUnlocked({
      repoDir: repo.dir,
      outputMode: "log",
    });
    const serveRepo: ServeRepo = {
      repoDir: opened.repoDir,
      repoContext: opened.repoContext,
      datastoreConfig: opened.datastoreConfig,
      datastoreResolver: opened
        .datastoreResolver as ConnectionContext["datastoreResolver"],
      modelType: repo.journeyType,
    };
    const ctxFor = (grants: typeof WRITER) =>
      createServeCtx(serveRepo, grants, {
        syncService: opened.syncService,
        activeRunRegistry: new ActiveRunRegistry(),
      });
    const writer = ctxFor(WRITER);
    const runOnly = ctxFor(RUN_ONLY);

    assertEquals(await serveState(writer), {
      state: "draft",
      isFinal: false,
      allowed: ["drive", "lose", "submit"],
    });
    assertEquals(await serveRun(runOnly, "submit"), undefined);
    assertEquals((await serveState(writer)).state, "review");

    const service = new WebhookService({
      repoDir: opened.repoDir,
      repoContext: opened.repoContext,
      datastoreConfig: opened.datastoreConfig,
      endpoints: [
        await parseWebhookFlag(`/hooks/approve:approve-hook:${SECRET}`),
      ],
      syncService: opened.syncService,
      syncGate: undefined,
    });
    const events: WebhookEvent[] = [];
    service.setEventHandler((event) => events.push(event));
    try {
      const signature = await hmacSha256Hex(
        new TextEncoder().encode(BODY),
        SECRET,
      );
      const response = await service.handleRequest(
        new Request("http://localhost/hooks/approve", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": `sha256=${signature}`,
          },
          body: BODY,
        }),
      );
      assert(response, "the webhook route should match");
      assertEquals(response.status, 200);
      assertEquals((await response.json()).status, "queued");
      await waitFor(
        () =>
          events.some((e) =>
            e.kind === "webhook_completed" || e.kind === "webhook_failed"
          ),
        "webhook run to settle",
        { timeoutMs: 60_000 },
      );
    } finally {
      await service.stop();
    }
    assert(
      events.some((e) => e.kind === "webhook_completed"),
      JSON.stringify(events),
    );
    assertEquals((await serveState(writer)).state, "approved");

    assertEquals(await serveRun(runOnly, "submit"), "wrong_state");
    assertEquals(await serveState(writer), {
      state: "approved",
      isFinal: false,
      allowed: ["ship"],
    });

    const setTo = (state: string) =>
      request("model.lifecycle.set", { modelIdOrName: "s", state });
    const refused = await sendRequest(runOnly, setTo("review"));
    const refusal = errorFrame(refused)?.error;
    assertEquals(refusal?.code, "unauthorized", JSON.stringify(refused));
    assertEquals((await serveState(writer)).state, "approved");

    const reopened = replyData(
      await sendRequest(writer, setTo("draft")),
      "model.lifecycle.set",
    );
    assertEquals([reopened.state, reopened.previousState], [
      "draft",
      "approved",
    ]);
    assertEquals(await serveRun(runOnly, "lose"), "method_execution_failed");
    assertEquals(
      await serveRun(runOnly, "submit"),
      "lifecycle_transition_lost",
    );
    assertEquals((await serveState(writer)).state, "draft");

    const repaired = replyData(
      await sendRequest(writer, setTo("review")),
      "model.lifecycle.set",
    );
    assertEquals([repaired.state, repaired.previousState], ["review", "draft"]);
    assertEquals((await serveState(writer)).state, "review");

    assertEquals(await serveRun(runOnly, "approve"), undefined);
    assertEquals(await serveRun(runOnly, "ship"), undefined);
    assertEquals(await serveState(writer), {
      state: "shipped",
      isFinal: true,
      allowed: [],
    });
  },
});

for (const detached of [false, true]) {
  Deno.test({
    name: `lifecycle journeys through serve (${
      detached ? "detached" : "synchronous"
    }): a refused run reports the refusal's code, and a failed method body stays method_execution_failed`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await using repo = await openJourneyRepo(3);
      for (const name of ["s", "t"]) {
        const created = await swamp(repo, [
          "model",
          "create",
          repo.journeyType.normalized,
          name,
        ]);
        assert(created.ok, errorText(created));
      }
      const opened = await requireInitializedRepoUnlocked({
        repoDir: repo.dir,
        outputMode: "log",
      });
      const runOnly = createServeCtx(
        {
          repoDir: opened.repoDir,
          repoContext: opened.repoContext,
          datastoreConfig: opened.datastoreConfig,
          datastoreResolver: opened
            .datastoreResolver as ConnectionContext["datastoreResolver"],
          modelType: repo.journeyType,
        },
        RUN_ONLY,
        {
          syncService: opened.syncService,
          detached,
        },
      );
      const runOn = async (name: string, method: string, inputs = {}) =>
        runErrorCode(
          await sendRequest(
            runOnly,
            request("model.method.run", {
              modelIdOrName: name,
              methodName: method,
              inputs,
            }),
            undefined,
            { awaitRuns: true },
          ),
        );

      assertEquals(await runOn("s", "approve"), "wrong_state");
      assertEquals(
        await runOn("t", "drive", { failShip: true }),
        "method_execution_failed",
      );
    },
  });
}
