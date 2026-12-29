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

import { assertEquals, assertInstanceOf } from "@std/assert";
import { errorPaths, markErrorPaths, UserError } from "../domain/errors.ts";
import {
  AppendUnrecordedError,
  CommitUnreachableError,
  LEASE_LAPSED_CODE,
  RunPartlyCommittedError,
} from "../domain/datastore_v3/commit_log_unit_of_work.ts";
import { ReadModelCatchUpUnreachableError } from "../domain/datastore_v3/read_model.ts";
import {
  isLapsedServeRequest,
  V3StorageUnreachableError,
} from "../domain/datastore_v3/writer_lease.ts";
import {
  carryModelWording,
  wordedError,
  wordedText,
} from "../domain/behavior_wording.ts";
import { sanitizeErrorForClient } from "../serve/handlers/shared.ts";
import { StepStartUnrecordedError } from "../domain/workflows/step_start.ts";
import {
  ServeLeaseLapsedLatch,
  ServeLeaseLapsedRequestError,
  ServeUnreachableError,
} from "../infrastructure/datastore_v3/serve_upstream_errors.ts";
import {
  alreadyExists,
  behaviorOrphaned,
  cancelled,
  dataServiceError,
  datastoreOutageOf,
  invalidApiKey,
  isDataServiceFallback,
  isSwampError,
  notAuthenticated,
  notFound,
  userErrorFromSwampError,
  validationFailed,
} from "./errors.ts";

Deno.test("notAuthenticated returns correct error", () => {
  const err = notAuthenticated();
  assertEquals(err.code, "not_authenticated");
  assertEquals(
    err.message,
    "Not authenticated. Run 'swamp auth login' to sign in.",
  );
});

Deno.test("invalidApiKey returns correct error", () => {
  const err = invalidApiKey();
  assertEquals(err.code, "invalid_api_key");
});

Deno.test("cancelled returns correct error", () => {
  const cause = new Error("abort");
  const err = cancelled(cause);
  assertEquals(err.code, "cancelled");
  assertEquals(err.cause, cause);
});

Deno.test("notFound returns correct error with details", () => {
  const err = notFound("Model", "my-model");
  assertEquals(err.code, "not_found");
  assertEquals(err.message, "Model not found: my-model");
  assertEquals(err.details, { entityType: "Model", idOrName: "my-model" });
});

Deno.test("alreadyExists returns correct error with details", () => {
  const err = alreadyExists("Vault", "my-vault");
  assertEquals(err.code, "already_exists");
  assertEquals(err.message, "Vault already exists: my-vault");
  assertEquals(err.details, { entityType: "Vault", name: "my-vault" });
});

Deno.test("validationFailed returns correct error", () => {
  const err = validationFailed("Bad input", { field: "name" });
  assertEquals(err.code, "validation_failed");
  assertEquals(err.message, "Bad input");
  assertEquals(err.details, { field: "name" });
});

Deno.test("validationFailed works without details", () => {
  const err = validationFailed("Missing argument");
  assertEquals(err.code, "validation_failed");
  assertEquals(err.details, undefined);
});

Deno.test("isSwampError: accepts a SwampError from a factory", () => {
  assertEquals(isSwampError(notFound("Model", "missing")), true);
});

Deno.test("isSwampError: rejects values that are not SwampError-shaped", () => {
  assertEquals(isSwampError(new Error("boom")), false);
  assertEquals(
    isSwampError(
      Object.assign(new Error("A secret was not found"), {
        code: "SecretNotFound",
      }),
    ),
    false,
  );
  assertEquals(isSwampError(null), false);
  assertEquals(isSwampError(undefined), false);
  assertEquals(isSwampError("not_found"), false);
  assertEquals(isSwampError({ code: "not_found" }), false);
  assertEquals(isSwampError({ code: 404, message: "Model not found" }), false);
});

Deno.test("userErrorFromSwampError: keeps message and code and carries the cause's marked paths", () => {
  const path = "/srv/acme/final report";
  const cause = markErrorPaths(new Error(`cannot read ${path}`), [path]);
  const error = userErrorFromSwampError({
    code: "method_execution_failed",
    message: `Method execution failed: cannot read ${path}`,
    cause,
  });
  assertInstanceOf(error, UserError);
  assertEquals(error.message, `Method execution failed: cannot read ${path}`);
  assertEquals(error.code, "method_execution_failed");
  assertEquals(errorPaths(error), [path]);
});

Deno.test("userErrorFromSwampError: marks nothing when there is no cause", () => {
  const error = userErrorFromSwampError(notFound("Model", "x"));
  assertEquals(error.code, "not_found");
  assertEquals(errorPaths(error), []);
});

function serveCutOff(): ServeUnreachableError {
  return new ServeUnreachableError(
    "http://serve.test",
    "maybe",
    new Error("Serve did not start its reply"),
  );
}

Deno.test("userErrorFromSwampError: a serve outage in the cause is kept, and the outermost datastore code in the chain is reported", () => {
  const unreachable = serveCutOff();
  const start = new StepStartUnrecordedError(
    new AppendUnrecordedError(unreachable, false),
    { workflowId: "w", workflowName: "deploy", runId: "r", stepName: "s2" },
  );
  const error = userErrorFromSwampError({
    code: "workflow_execution_failed",
    message: `Workflow execution failed: ${start.message}`,
    cause: start,
  });
  assertEquals(error.code, "datastore_v3_commit_unreachable");
  assertEquals(error.cause, start);
  const direct = userErrorFromSwampError({
    code: "workflow_execution_failed",
    message: "Workflow execution failed",
    cause: new Error("the run stopped", { cause: unreachable }),
  });
  assertEquals(direct.code, "datastore_v3_serve_unreachable");
});

Deno.test("userErrorFromSwampError: each outage class teardown walks for is kept", () => {
  const unreachable = serveCutOff();
  for (
    const outage of [
      unreachable,
      new CommitUnreachableError(new Error("down")),
      new V3StorageUnreachableError("/store", new Error("down")),
      new ReadModelCatchUpUnreachableError(new Error("down")),
      new RunPartlyCommittedError(new Error("down"), [{
        workflowId: "w",
        runId: "r",
      }]),
    ]
  ) {
    const error = userErrorFromSwampError({
      code: "workflow_execution_failed",
      message: "Workflow execution failed",
      cause: outage,
    });
    assertEquals(error.cause, outage, outage.name);
    assertEquals(error.code, (outage as { code?: string }).code, outage.name);
  }
});

Deno.test("userErrorFromSwampError: a lapsed request's wrapper exits as the lapse does", () => {
  const error = userErrorFromSwampError({
    code: "workflow_execution_failed",
    message: "Workflow execution failed",
    cause: new ServeLeaseLapsedRequestError(
      "http://serve.test",
      "maybe",
      new ServeLeaseLapsedLatch("data/x/y/.lock"),
      { route: "commits", bodyBytes: 0 },
    ),
  });
  assertEquals(error.code, LEASE_LAPSED_CODE);
  assertEquals(isLapsedServeRequest(error), true);
});

Deno.test("userErrorFromSwampError: a failure without an outage keeps no cause and its own code", () => {
  for (
    const cause of [
      new Error("the method failed"),
      new UserError("refused", "datastore_v3_commit_rejected"),
      new UserError("not the leader", "serve_not_leader"),
    ]
  ) {
    const error = userErrorFromSwampError({
      code: "workflow_execution_failed",
      message: "Workflow execution failed",
      cause,
    });
    assertEquals(error.code, "workflow_execution_failed");
    assertEquals(error.cause, undefined);
  }
});

Deno.test("datastoreOutageOf: undefined without an outage in the chain", () => {
  assertEquals(datastoreOutageOf(new Error("boom")), undefined);
  assertEquals(datastoreOutageOf("boom"), undefined);
  assertEquals(datastoreOutageOf(undefined), undefined);
});

Deno.test("behaviorOrphaned: names reconnect where it works, and warns off data prune where it refuses", () => {
  const one = [{
    modelType: "command/shell",
    modelId: "46407732-d828-4573-a35b-d95c86faa7ef",
    modelName: "item-1",
  }];
  const two = [...one, {
    modelType: "command/shell",
    modelId: "5ba68ae4-0a0e-4263-843f-cf2ef42c21e6",
    modelName: "item-1",
  }];

  const v2 = behaviorOrphaned("item-1", one);
  assertEquals(v2.code, "behavior_orphaned");
  assertEquals(
    v2.message.endsWith(
      "Run 'swamp behavior reconnect item-1' to bind the name to that id, or 'swamp data prune' to delete that data and start afresh.",
    ),
    true,
  );
  assertEquals(
    behaviorOrphaned("item-1", two).message.includes(
      "'swamp behavior reconnect item-1 --id <id>'",
    ),
    true,
  );

  for (const owners of [one, two]) {
    const v3 = behaviorOrphaned("item-1", owners, false);
    assertEquals(v3.code, "behavior_orphaned");
    assertEquals(v3.message.includes("reconnect"), false);
    assertEquals(
      v3.message.endsWith(
        "Do not run 'swamp data prune' until you know whose data this is. " +
          "With --include-others, or without a team, it deletes data that " +
          "has no definition, for everyone, and this may be a teammate's " +
          "work or your own whose definition was refused. " +
          "'swamp datastore status' lists offline work still kept in this " +
          "checkout, but not a definition refused while online, and " +
          "'swamp data prune --dry-run --json' lists what a prune would " +
          "delete, what it would leave out, and who recorded it where a team " +
          "shares the datastore. If it is a teammate's, ask whoever ran it: they may be " +
          "able to bring the behavior back. To start afresh without " +
          "deleting it, use another name.",
      ),
      true,
    );
    assertEquals(v3.message.includes("Run 'swamp data prune'"), false);
  }
  const byId = behaviorOrphaned(one[0].modelId, one, false);
  assertEquals(
    byId.message.startsWith(
      `No behavior definition holds id ${
        one[0].modelId
      }, but data for item-1 (command/shell) is recorded under it.`,
    ),
    true,
  );
  assertEquals(byId.message.includes("reconnect"), false);
});

Deno.test("behaviorOrphaned: when the datastore could not be checked, nothing that deletes data is suggested", () => {
  const error = behaviorOrphaned(
    "item-1",
    [{
      modelType: "command/shell",
      modelId: "46407732-d828-4573-a35b-d95c86faa7ef",
      modelName: "item-1",
    }],
    true,
    true,
  );
  assertEquals(error.code, "behavior_orphaned");
  assertEquals(error.message.includes("prune"), false);
  assertEquals(error.message.includes("reconnect"), false);
  assertEquals(
    error.message.endsWith(
      "This checkout could not reach the datastore, so the definition may be there: run the command again once the datastore is reachable.",
    ),
    true,
  );
});

Deno.test("isDataServiceFallback: marks only the generic fallback, unseen by JSON", () => {
  const fallback = dataServiceError(new UserError("No data named x"));
  assertEquals(fallback.code, "validation_failed");
  assertEquals(isDataServiceFallback(fallback), true);
  assertEquals(
    JSON.stringify(fallback),
    JSON.stringify(validationFailed("No data named x")),
  );
  assertEquals(
    isDataServiceFallback(
      dataServiceError(new UserError("reserved", "lifecycle_reserved")),
    ),
    false,
  );
  assertEquals(isDataServiceFallback(validationFailed("shared")), false);
  assertEquals(isDataServiceFallback(notFound("Behavior", "x")), false);
});

Deno.test("isDataServiceFallback: the mark survives carrying model wording", () => {
  const thrown = wordedError(wordedText((w) => `No ${w.noun} named x`));
  const carried = carryModelWording(thrown, dataServiceError(thrown));
  assertEquals(isDataServiceFallback(carried), true);
});

Deno.test("behaviorOrphaned: while a definition file cannot be read, it is named and nothing that deletes data is suggested", () => {
  for (const reconnectable of [true, false]) {
    for (const unchecked of [true, false]) {
      const error = behaviorOrphaned(
        "sh1",
        [{ modelType: "command/shell", modelId: "id-1", modelName: "sh1" }],
        reconnectable,
        unchecked,
        { text: "models/sh1.yaml (empty)", paths: ["models/sh1.yaml"] },
      );
      assertEquals(errorPaths(userErrorFromSwampError(error)), [
        "models/sh1.yaml",
      ]);
      assertEquals(error.code, "behavior_orphaned");
      assertEquals(error.message.includes("prune"), false);
      assertEquals(error.message.includes("reconnect"), false);
      assertEquals(
        error.message.endsWith(
          "The definition may be in a file that could not be read: models/sh1.yaml (empty). Fix or restore each file, then run the command again.",
        ),
        true,
      );
    }
  }
});

Deno.test("behaviorOrphaned: serve passes the message naming an unreadable file on to its client", () => {
  const { message } = behaviorOrphaned(
    "sh1",
    [{ modelType: "command/shell", modelId: "id-1", modelName: "sh1" }],
    false,
    false,
    {
      text: ".swamp/auto-definitions/command/shell/sh1.yaml (empty)",
      paths: [".swamp/auto-definitions/command/shell/sh1.yaml"],
    },
  );
  assertEquals(sanitizeErrorForClient(new Error(message)), message);
});
