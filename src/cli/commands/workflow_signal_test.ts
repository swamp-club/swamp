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
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import type {
  WorkflowSignalAddress,
  WorkflowSignalData,
  WorkflowSignalStartedData,
} from "../../libswamp/workflows/signal.ts";
import { UserError } from "../../domain/errors.ts";
import type { CommandContext } from "../context.ts";
import { captureStdout, hintTestContext } from "./command_hint_test_helpers.ts";
import {
  parseIdempotencyKey,
  parseSignalAddress,
  parseSignalPayload,
  remoteSignalPayload,
  remoteSignalUserError,
  renderAcceptedSignalResult,
  renderPendingSignalResult,
  renderRemoteSignalResult,
  renderSignalResult,
  renderStartedSignalResult,
  signalUserError,
} from "./workflow_signal.ts";
import { SignalRefusedUserError } from "../../domain/workflows/signal_refused_user_error.ts";
import { ServerResponseError } from "../remote_run.ts";
import { buildErrorJson } from "../../presentation/output/error_output.ts";

const RUN_ID = "8603d973-24ca-4f36-9c04-7b7c39a4a41a";
const WAIT_ID = "6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90";

function signalled(
  overrides: Partial<WorkflowSignalData> = {},
): WorkflowSignalData {
  return {
    waitId: WAIT_ID,
    workflowId: "0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a",
    workflowName: "release",
    runId: RUN_ID,
    jobName: "release",
    stepName: "review",
    signal: {
      id: "2b1c0d9e-7f4b-4c55-9a3e-0a5c1e8e8f7a",
      waitId: WAIT_ID,
      receivedAt: "2026-01-01T00:00:00.000Z",
      submittedBy: "tester",
    },
    awaitingResume: true,
    runRecordAvailable: true,
    resumeCommand: `swamp workflow resume release --run ${RUN_ID}`,
    ...overrides,
  };
}

Deno.test("parseSignalPayload: parses JSON and leaves judging its shape to the wait", () => {
  assertEquals(parseSignalPayload('{"verdict":"ship"}'), { verdict: "ship" });
  assertEquals(parseSignalPayload("[1]"), [1]);
  assertEquals(parseSignalPayload("null"), null);
});

Deno.test("parseSignalPayload: text that is not JSON is a user error naming the flag", () => {
  for (const raw of ["", "{verdict: ship}", "ship", "{"]) {
    assertThrows(
      () => parseSignalPayload(raw),
      UserError,
      "--payload is not valid JSON",
    );
  }
});

Deno.test("renderSignalResult: log mode prints the resume command on one line", () => {
  const lines = captureStdout(() =>
    renderSignalResult(hintTestContext(), signalled())
  );
  assertEquals(lines, [
    `swamp serve resumes the run by itself where auto-resume applies. Otherwise: swamp workflow resume release --run ${RUN_ID}`,
  ]);
});

Deno.test("renderSignalResult: log mode says so when the run still waits on something else", () => {
  const lines = captureStdout(() =>
    renderSignalResult(hintTestContext(), signalled({ awaitingResume: false }))
  );
  assertEquals(lines, [
    `The run still waits on something else. Once that settles: swamp workflow resume release --run ${RUN_ID}`,
  ]);
});

Deno.test("renderSignalResult: log mode does not claim the run still waits when this host has no copy of it", () => {
  const lines = captureStdout(() =>
    renderSignalResult(
      hintTestContext(),
      signalled({ awaitingResume: false, runRecordAvailable: false }),
    )
  );
  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0], "This host has no copy of the run");
  assertStringIncludes(lines[0], "swamp workflow waits");
  assertStringIncludes(
    lines[0],
    `swamp workflow resume release --run ${RUN_ID}`,
  );
  assertEquals(lines[0].startsWith("The run still waits"), false);
});

Deno.test("renderSignalResult: a parent past finished nested runs is resumed by hand after a local signal, and by serve after one it took", () => {
  const resume = `swamp workflow resume release --run ${RUN_ID}`;
  const finished = signalled({ awaitingResume: true, nestedRuns: "finished" });
  assertEquals(
    captureStdout(() => renderSignalResult(hintTestContext(), finished)),
    [
      `Its nested runs have finished, but swamp serve does not move a parent past a nested run after a local signal. Resume the run: ${resume}`,
    ],
  );
  assertEquals(
    captureStdout(() =>
      renderSignalResult(hintTestContext(), finished, "", "serve")
    ),
    [
      `swamp serve resumes the run by itself where auto-resume applies. Otherwise: ${resume}`,
    ],
  );
});

Deno.test("renderSignalResult: a nested run with no record here is named rather than saying the run still waits, and serve's own fetch is mentioned only for its reply", () => {
  const resume = `swamp workflow resume release --run ${RUN_ID}`;
  const unread = signalled({ awaitingResume: false, nestedRuns: "unread" });
  assertEquals(
    captureStdout(() => renderSignalResult(hintTestContext(), unread)),
    [
      `The run waits on a nested run this host has no copy of, so it cannot tell whether that run finished. Once it has, resume the run where it is: ${resume}`,
    ],
  );
  assertEquals(
    captureStdout(() =>
      renderSignalResult(hintTestContext(), unread, "", "serve")
    ),
    [
      `The server has no copy yet of a nested run the run waits on. swamp serve fetches it where it can, and resumes the run by itself if that run has finished and auto-resume applies. Otherwise, once it has finished: ${resume}`,
    ],
  );
});

Deno.test("renderRemoteSignalResult: a server's reply carries nestedRuns into the hint and the JSON output", () => {
  const { awaitingResume: _, ...rest } = signalled();
  const data = {
    ...rest,
    awaitingResume: false,
    nestedRuns: "unread" as const,
  };
  const log = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext(),
      data,
      " --server http://swamp.test",
    )
  );
  assertEquals(log.length, 1);
  assertStringIncludes(log[0], "The server has no copy yet of a nested run");
  const json = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext({ outputMode: "json" }),
      data,
      " --server http://swamp.test",
    )
  );
  assertEquals(JSON.parse(json[0]).nestedRuns, "unread");
});

Deno.test("renderSignalResult: quiet prints no command", () => {
  const lines = captureStdout(() =>
    renderSignalResult(hintTestContext({ verbosity: "quiet" }), signalled())
  );
  assertEquals(lines, []);
});

Deno.test("renderSignalResult: json mode prints the whole result as one document", () => {
  const data = signalled();
  const lines = captureStdout(() =>
    renderSignalResult(hintTestContext({ outputMode: "json" }), data)
  );
  assertEquals(lines.length, 1);
  assertEquals(JSON.parse(lines[0]), data);
});

Deno.test("renderSignalResult: the resume command carries the repository target, in log and JSON modes", () => {
  const target = " --repo-dir /repo";
  const resume =
    `swamp workflow resume release --run ${RUN_ID} --repo-dir /repo`;

  const log = captureStdout(() =>
    renderSignalResult(hintTestContext(), signalled(), target)
  );
  assertEquals(log, [
    `swamp serve resumes the run by itself where auto-resume applies. Otherwise: ${resume}`,
  ]);

  const json = captureStdout(() =>
    renderSignalResult(
      hintTestContext({ outputMode: "json" }),
      signalled(),
      target,
    )
  );
  assertEquals(JSON.parse(json[0]).resumeCommand, resume);
});

Deno.test("renderRemoteSignalResult: a reply with only the receipt says a resume is still needed and names no run", () => {
  const data = { waitId: WAIT_ID, signal: signalled().signal };
  const lines = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext(),
      data,
      " --server http://swamp.test",
    )
  );
  assertEquals(lines, [
    "If the run is suspended at this wait, the signal takes effect when it is next resumed, by someone who may resume it.",
  ]);
  assertEquals(
    captureStdout(() =>
      renderRemoteSignalResult(
        hintTestContext({ verbosity: "quiet" }),
        data,
        " --server http://swamp.test",
      )
    ),
    [],
  );

  const json = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext({ outputMode: "json" }),
      data,
      " --server http://swamp.test",
    )
  );
  assertEquals(JSON.parse(json.join("")), data);
});

Deno.test("renderRemoteSignalResult: a full reply prints the resume command with the server", () => {
  const lines = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext(),
      signalled(),
      " --server http://swamp.test",
    )
  );
  assertEquals(lines, [
    `swamp serve resumes the run by itself where auto-resume applies. Otherwise: swamp workflow resume release --run ${RUN_ID} --server http://swamp.test`,
  ]);

  const json = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext({ outputMode: "json" }),
      signalled(),
      " --server http://swamp.test",
    )
  );
  assertEquals(
    JSON.parse(json.join("")).resumeCommand,
    `swamp workflow resume release --run ${RUN_ID} --server http://swamp.test`,
  );
});

Deno.test("renderRemoteSignalResult: a full reply for a keyed wait names the wait, its key and the receipt", () => {
  const data = { ...signalled(), key: "release-verdict" };
  const json = captureStdout(() =>
    renderRemoteSignalResult(
      hintTestContext({ outputMode: "json" }),
      data,
      " --server http://swamp.test",
    )
  );
  assertEquals(JSON.parse(json.join("")).key, "release-verdict");
});

Deno.test("parseSignalAddress: a wait ID alone, or --workflow with --key, names the wait", () => {
  assertEquals(parseSignalAddress(WAIT_ID, {}), { waitId: WAIT_ID });
  assertEquals(
    parseSignalAddress(undefined, { workflow: "release", key: "verdict" }),
    { workflow: "release", key: "verdict" },
  );
});

Deno.test("parseSignalAddress: --scope goes with the key form, exactly as typed", () => {
  assertEquals(
    parseSignalAddress(undefined, {
      workflow: "change",
      key: "approved",
      scope: " CHG-1 ",
    }),
    { workflow: "change", key: "approved", scope: " CHG-1 " },
  );
  for (
    const [waitId, options] of [
      [WAIT_ID, { scope: "CHG-1" }],
      [undefined, { scope: "CHG-1" }],
      [undefined, { workflow: "change", scope: "CHG-1" }],
    ] as const
  ) {
    assertThrows(
      () => parseSignalAddress(waitId, options),
      UserError,
      "--scope goes with --workflow and --key",
    );
  }
  for (const scope of ["", "zq\n"]) {
    const error = assertThrows(
      () =>
        parseSignalAddress(undefined, {
          workflow: "change",
          key: "approved",
          scope,
        }),
      UserError,
      "--scope must be",
    );
    assertEquals(error.message.includes("zq"), false);
  }
});

Deno.test("remoteSignalPayload: a scope is sent beside the key", () => {
  assertEquals(
    remoteSignalPayload(
      { workflow: "change", key: "approved", scope: "CHG-1" },
      7,
    ),
    {
      workflow: "change",
      key: "approved",
      scope: "CHG-1",
      payload: 7,
      acceptsPending: true,
      acceptsReceipt: true,
      acceptsStarted: true,
    },
  );
});

Deno.test("parseSignalAddress: no address, both forms, or half of the key form is a user error saying what to give", () => {
  const refused: Array<
    [string | undefined, { workflow?: string; key?: string }, string]
  > = [
    [undefined, {}, "give its wait ID, or --workflow with --key"],
    [WAIT_ID, { workflow: "release", key: "verdict" }, "not both"],
    [WAIT_ID, { key: "verdict" }, "not both"],
    [WAIT_ID, { workflow: "release" }, "not both"],
    [undefined, { workflow: "release" }, "Give --workflow and --key together"],
    [undefined, { key: "verdict" }, "Give --workflow and --key together"],
  ];
  for (const [waitId, options, message] of refused) {
    assertThrows(
      () => parseSignalAddress(waitId, options),
      UserError,
      message,
    );
  }
});

Deno.test("renderSignalResult: log mode names the wait, its key and the receipt when the wait holds a key", () => {
  const result = signalled({ key: "release-verdict" });
  const logged: string[] = [];
  const logger = {
    info: (strings: TemplateStringsArray, ...values: unknown[]) => {
      logged.push(String.raw({ raw: strings }, ...values));
    },
  } as unknown as CommandContext["logger"];
  captureStdout(() => renderSignalResult(hintTestContext({ logger }), result));
  assertEquals(logged, [
    `Signalled step review in workflow release: wait ${WAIT_ID} holding key release-verdict, signal ${result.signal.id}`,
  ]);
});

Deno.test("renderSignalResult: json mode carries the key beside the wait ID and the receipt", () => {
  const result = signalled({ key: "release-verdict" });
  const lines = captureStdout(() =>
    renderSignalResult(hintTestContext({ outputMode: "json" }), result)
  );
  const printed = JSON.parse(lines[0]);
  assertEquals(printed.key, "release-verdict");
  assertEquals(printed.waitId, WAIT_ID);
  assertEquals(printed.signal, result.signal);
});

Deno.test("remoteSignalPayload: a wait ID, a workflow and a key are sent as typed, so serve names them as typed (swamp-club#4338)", () => {
  assertEquals(
    remoteSignalPayload({ waitId: ` ${WAIT_ID.toUpperCase()} ` }, {
      verdict: "ship",
    }),
    { waitId: ` ${WAIT_ID.toUpperCase()} `, payload: { verdict: "ship" } },
  );
  assertEquals(
    remoteSignalPayload({ workflow: "@acme/release", key: "verdict" }, 7),
    {
      workflow: "@acme/release",
      key: "verdict",
      payload: 7,
      acceptsPending: true,
      acceptsReceipt: true,
      acceptsStarted: true,
    },
  );
});

Deno.test("remoteSignalPayload: an address the server would call malformed is not found, and nothing is sent", () => {
  const refused: WorkflowSignalAddress[] = [
    { waitId: "not-a-uuid" },
    { workflow: "release", key: "Not A Key" },
    { workflow: "release", key: "" },
    { workflow: "release", key: "k".repeat(65) },
    { workflow: "", key: "verdict" },
    { workflow: "w".repeat(257), key: "verdict" },
  ];
  for (const address of refused) {
    const error = assertThrows(
      () => remoteSignalPayload(address, {}),
      UserError,
      "Signal wait not found",
    );
    assertEquals(error.code, "not_found");
    assertEquals(buildErrorJson(error).refusal, "unknown");
  }
});

Deno.test("remoteSignalPayload: the not-found message quotes the address, hides control characters and says how to signal a long name", () => {
  const typed = assertThrows(
    () =>
      remoteSignalPayload({ workflow: "rel\u001bease", key: "Not A Key" }, {}),
    UserError,
  );
  assertStringIncludes(
    typed.message,
    'Signal wait not found: key "Not A Key" of workflow "rel?ease". No step can declare that key: a key is 1 to 64 lowercase',
  );
  assertEquals(
    assertThrows(
      () => remoteSignalPayload({ workflow: "", key: "verdict" }, {}),
      UserError,
    ).message,
    'Signal wait not found: key "verdict" of workflow ""',
  );
  assertThrows(
    () =>
      remoteSignalPayload({ workflow: "w".repeat(257), key: "verdict" }, {}),
    UserError,
    "is signalled by its ID",
  );
});

const LAST_WAIT = {
  waitId: WAIT_ID,
  settledAs: "accepted",
  settledAt: "2026-01-01T00:00:30.000Z",
};

Deno.test("signalUserError: a refusal keeps its kind and the key's last wait for JSON output", () => {
  const error = signalUserError({
    code: "validation_failed",
    message: "No open wait holds that key.",
    details: { refusal: "no_open_wait", lastWait: LAST_WAIT },
  });
  assertEquals(error instanceof SignalRefusedUserError, true);
  assertEquals(buildErrorJson(error), {
    error: "No open wait holds that key.",
    code: "validation_failed",
    refusal: "no_open_wait",
    lastWait: LAST_WAIT,
  });
});

Deno.test("signalUserError: an already_pending refusal keeps until when the earlier signal is held, and its receipt, for JSON output", () => {
  const receipt = {
    id: "7a1f6f0c-2d5e-4a51-9d0b-1f6f8f0f3a22",
    receivedAt: "2026-01-01T00:00:00.000Z",
    submittedBy: "tester",
  };
  const heldUntil = "2026-01-01T00:00:10.000Z";
  const local = signalUserError({
    code: "validation_failed",
    message: "A signal is already pending.",
    details: { refusal: "already_pending", receipt, heldUntil },
  });
  assertEquals(buildErrorJson(local), {
    error: "A signal is already pending.",
    code: "validation_failed",
    refusal: "already_pending",
    pending: { heldUntil, receipt },
  });
  const remote = remoteSignalUserError(
    new ServerResponseError({
      code: "workflow_signal_refused",
      message: "A signal is already pending for that key.",
      details: { refusal: "already_pending", pending: { heldUntil } },
    }),
  );
  assert(remote instanceof SignalRefusedUserError);
  assertEquals(buildErrorJson(remote), {
    error:
      `A signal is already pending for that key. The earlier signal is held until ${heldUntil}.`,
    code: "validation_failed",
    refusal: "already_pending",
    pending: { heldUntil },
  });
  const settled = signalUserError({
    code: "validation_failed",
    message: "already settled",
    details: { refusal: "already_settled", receipt, heldUntil },
  });
  assertEquals("pending" in buildErrorJson(settled), false);
});

Deno.test("signalUserError: an error that is no refusal stays a plain user error", () => {
  const error = signalUserError({ code: "io_error", message: "disk" });
  assertEquals(error instanceof SignalRefusedUserError, false);
  assertEquals(buildErrorJson(error), { error: "disk", code: "io_error" });
});

Deno.test("remoteSignalUserError: a server's refusal reads as the local one, with its kind and the key's last wait (swamp-club#4338)", () => {
  const error = remoteSignalUserError(
    new ServerResponseError({
      code: "workflow_signal_refused",
      message: "No open wait holds that key.",
      details: { refusal: "no_open_wait", lastWait: LAST_WAIT },
    }),
  );
  assertEquals(buildErrorJson(error as Error), {
    error: "No open wait holds that key.",
    code: "validation_failed",
    refusal: "no_open_wait",
    lastWait: LAST_WAIT,
  });
});

Deno.test("remoteSignalUserError: a timed-out last wait keeps its deadline, and one from an older server without it is kept too", () => {
  const timedOut = { ...LAST_WAIT, settledAs: "timed_out" };
  for (
    const lastWait of [
      { ...timedOut, deadline: "2026-01-01T00:00:10.000Z" },
      timedOut,
    ]
  ) {
    const error = remoteSignalUserError(
      new ServerResponseError({
        code: "workflow_signal_refused",
        message: "refused",
        details: { refusal: "no_open_wait", lastWait },
      }),
    );
    assertEquals(buildErrorJson(error as Error), {
      error: "refused",
      code: "validation_failed",
      refusal: "no_open_wait",
      lastWait,
    });
  }
});

Deno.test("remoteSignalUserError: a last wait that is not in the form of one is dropped, and other errors pass through", () => {
  const malformed = remoteSignalUserError(
    new ServerResponseError({
      code: "workflow_signal_refused",
      message: "refused",
      details: { refusal: "no_open_wait", lastWait: { settledAs: "won" } },
    }),
  );
  assertEquals(buildErrorJson(malformed as Error), {
    error: "refused",
    code: "validation_failed",
    refusal: "no_open_wait",
  });

  const unknown = remoteSignalUserError(
    new ServerResponseError({
      code: "not_found",
      message: `Signal wait not found: ${WAIT_ID}`,
      details: { refusal: "unknown" },
    }),
  );
  assert(unknown instanceof SignalRefusedUserError);
  assertEquals(buildErrorJson(unknown), {
    error: `Signal wait not found: ${WAIT_ID}`,
    code: "not_found",
    refusal: "unknown",
  });
  // a server from before it named the refusal
  const notFound = new ServerResponseError({
    code: "not_found",
    message: "Signal wait not found",
  });
  assertEquals(remoteSignalUserError(notFound), notFound);
  const other = new Error("socket closed");
  assertEquals(remoteSignalUserError(other), other);
});

const HELD = {
  pending: true as const,
  key: "kitchen-verdict",
  workflowId: "0a5c1e8e-7f4b-4c55-9a3e-2b1c0d9e8f7a",
  workflowName: "kitchen",
  signal: {
    id: "2b1c0d9e-7f4b-4c55-9a3e-0a5c1e8e8f7a",
    receivedAt: "2026-01-01T00:00:00.000Z",
    submittedBy: "tester",
  },
  heldUntil: "2026-01-01T00:00:10.000Z",
};

Deno.test("renderPendingSignalResult: log mode says the signal is held, not delivered, and names no run", () => {
  const lines = captureStdout(() =>
    renderPendingSignalResult(hintTestContext(), HELD)
  );
  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0], "No wait holds the key yet");
  assertStringIncludes(
    captureStdout(() =>
      renderPendingSignalResult(hintTestContext(), { ...HELD, scope: "CHG-1" })
    )[0],
    "No wait holds the key for that scope yet",
  );
  assertEquals(lines[0].includes("resume"), false);
  assertEquals(
    captureStdout(() =>
      renderPendingSignalResult(hintTestContext({ verbosity: "quiet" }), HELD)
    ),
    [],
  );
});

Deno.test("renderPendingSignalResult: a held signal says when the key's last wait was settled by a signal, so a retry is recognised", () => {
  const lastWait = {
    waitId: "b0f6f0c2-5d0e-4a51-9d0b-1f6f8f0f3a11",
    settledAs: "accepted" as const,
    settledAt: "2025-12-31T23:59:58.000Z",
    receipt: {
      id: "7a1f6f0c-2d5e-4a51-9d0b-1f6f8f0f3a22",
      receivedAt: "2025-12-31T23:59:50.000Z",
      submittedBy: "tester",
    },
  };
  const lines = captureStdout(() =>
    renderPendingSignalResult(hintTestContext(), { ...HELD, lastWait })
  );
  assertEquals(lines.length, 2);
  assertStringIncludes(lines[1], lastWait.receipt.id);
  assertStringIncludes(lines[1], lastWait.settledAt);
  assertStringIncludes(lines[1], "held for the next run");
  const { receipt: _receipt, ...withoutReceipt } = lastWait;
  const generic = captureStdout(() =>
    renderPendingSignalResult(hintTestContext(), {
      ...HELD,
      lastWait: withoutReceipt,
    })
  );
  assertStringIncludes(generic[1], "settled by a signal at");
  const expired = captureStdout(() =>
    renderPendingSignalResult(hintTestContext(), {
      ...HELD,
      lastWait: { ...withoutReceipt, settledAs: "timed_out" },
    })
  );
  assertEquals(expired.length, 1);
});

Deno.test("renderPendingSignalResult: json mode prints the receipt and until when the signal is held", () => {
  const lines = captureStdout(() =>
    renderPendingSignalResult(hintTestContext({ outputMode: "json" }), HELD)
  );
  assertEquals(lines.length, 1);
  assertEquals(JSON.parse(lines[0]), HELD);
  const { signal, heldUntil } = HELD;
  const remote = captureStdout(() =>
    renderPendingSignalResult(hintTestContext({ outputMode: "json" }), {
      signal,
      heldUntil,
    })
  );
  assertEquals(JSON.parse(remote[0]), { signal, heldUntil, pending: true });
});

Deno.test("renderAcceptedSignalResult: log mode says the signal was accepted and not whether a step was waiting", () => {
  const { signal } = HELD;
  const lines = captureStdout(() =>
    renderAcceptedSignalResult(hintTestContext(), { signal })
  );
  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0], "does not tell this token");
  assertEquals(lines[0].includes("resume"), false);
  const duplicate = captureStdout(() =>
    renderAcceptedSignalResult(hintTestContext(), { signal, duplicate: true })
  );
  assertEquals(duplicate.length, 1);
  assertStringIncludes(duplicate[0], signal.receivedAt);
  assertEquals(
    captureStdout(() =>
      renderAcceptedSignalResult(hintTestContext({ verbosity: "quiet" }), {
        signal,
      })
    ),
    [],
  );
});

Deno.test("renderAcceptedSignalResult: json mode prints the receipt and that it was accepted", () => {
  const { signal } = HELD;
  const lines = captureStdout(() =>
    renderAcceptedSignalResult(hintTestContext({ outputMode: "json" }), {
      signal,
    })
  );
  assertEquals(lines.length, 1);
  assertEquals(JSON.parse(lines[0]), { signal, accepted: true });
});

Deno.test("renderSignalResult: a signal a wait took suggests a resume only when its run can be resumed", () => {
  const resume = `swamp workflow resume release --run ${RUN_ID}`;
  const lines = (overrides: Partial<WorkflowSignalData>) =>
    captureStdout(() =>
      renderSignalResult(
        hintTestContext(),
        signalled({ taken: true, ...overrides }),
      )
    );
  assertEquals(lines({ awaitingResume: false }), [
    "The step took the signal, and its run has nothing to resume: it went on without waiting, or it still waits on something else.",
  ]);
  assertEquals(lines({ awaitingResume: true }), [
    `The step's wait took the signal while its run was suspended. swamp serve resumes the run by itself where auto-resume applies. Otherwise: ${resume}`,
  ]);
  assertEquals(
    lines({ awaitingResume: false, runRecordAvailable: false }),
    [
      `The step's wait took the signal. This host has no copy of the run, so it cannot tell whether the run went on by itself. Check with "swamp workflow waits", and if the run is suspended resume it where it is: ${resume}`,
    ],
  );
  assertEquals(
    lines({ awaitingResume: false, nestedRuns: "unread" }),
    [
      `The step's wait took the signal. The run waits on a nested run this host has no copy of, so it cannot tell whether that run finished. Once it has, resume the run where it is: ${resume}`,
    ],
  );
  assertEquals(
    lines({ awaitingResume: true, nestedRuns: "finished" }),
    [
      `The step's wait took the signal while its run was suspended. Its nested runs have finished, but swamp serve does not move a parent past a nested run after a local signal. Resume the run: ${resume}`,
    ],
  );
  const json = captureStdout(() =>
    renderSignalResult(
      hintTestContext({ outputMode: "json" }),
      signalled({ taken: true, awaitingResume: true }),
    )
  );
  assertEquals(JSON.parse(json[0]).taken, true);
  assertEquals(JSON.parse(json[0]).awaitingResume, true);
});

Deno.test("parseIdempotencyKey: passes a key in the form of one, and none; refuses any other", () => {
  assertEquals(parseIdempotencyKey(undefined), undefined);
  assertEquals(parseIdempotencyKey("order-1"), "order-1");
  for (const raw of ["", "has space", "a/b", "k".repeat(129)]) {
    assertThrows(
      () => parseIdempotencyKey(raw),
      UserError,
      "--idempotency-key must be",
    );
  }
});

Deno.test("remoteSignalPayload: an idempotency key is sent with either address, and left out when none was given", () => {
  assertEquals(
    remoteSignalPayload({ waitId: WAIT_ID }, {}, "order-1"),
    { waitId: WAIT_ID, payload: {}, idempotencyKey: "order-1" },
  );
  assertEquals(
    remoteSignalPayload({ workflow: "release", key: "verdict" }, {}, "order-1"),
    {
      workflow: "release",
      key: "verdict",
      payload: {},
      acceptsPending: true,
      acceptsReceipt: true,
      acceptsStarted: true,
      idempotencyKey: "order-1",
    },
  );
  assertEquals(
    "idempotencyKey" in remoteSignalPayload({ waitId: WAIT_ID }, {}),
    false,
  );
});

Deno.test("remoteSignalUserError: serve's waits command placeholder becomes this command's own, with its --server and --repo-dir (swamp-club#4338)", () => {
  const error = remoteSignalUserError(
    new ServerResponseError({
      code: "workflow_signal_refused",
      message:
        `Wait ${WAIT_ID} was closed before a signal arrived: its run ended. Run "swamp workflow waits --server <server>" for the waits still open.`,
      details: { refusal: "closed" },
    }),
    " --repo-dir /tmp/repo",
  );
  assertEquals(
    (error as Error).message,
    `Wait ${WAIT_ID} was closed before a signal arrived: its run ended. Run "swamp workflow waits --repo-dir /tmp/repo" for the waits still open.`,
  );
});

const STARTED: WorkflowSignalStartedData = {
  started: true,
  key: "pr-opened",
  scope: "PR-7",
  workflowId: "wf-1",
  workflowName: "on-pr",
  runId: RUN_ID,
  signal: {
    id: WAIT_ID,
    receivedAt: "2026-03-01T00:00:00.000Z",
    submittedBy: "user:alice",
  },
};

Deno.test("renderStartedSignalResult: log mode names the run, the scope and how to follow it with the server", () => {
  const lines = captureStdout(() =>
    renderStartedSignalResult(
      hintTestContext(),
      STARTED,
      " --server https://serve.example",
    )
  );
  assertEquals(lines.length, 2);
  assertStringIncludes(lines[0], 'for scope "PR-7"');
  assertStringIncludes(lines[0], `so the signal started run ${RUN_ID}`);
  assertEquals(
    lines[1],
    `Follow it: swamp workflow history get ${RUN_ID} --server https://serve.example`,
  );
  assertEquals(
    captureStdout(() =>
      renderStartedSignalResult(
        hintTestContext({ verbosity: "quiet" }),
        STARTED,
      )
    ),
    [],
  );
});

Deno.test("renderStartedSignalResult: a duplicate says the earlier signal started the run and nothing more was done", () => {
  const lines = captureStdout(() =>
    renderStartedSignalResult(hintTestContext(), {
      ...STARTED,
      duplicate: true,
    })
  );
  assertStringIncludes(
    lines[0],
    `already started run ${RUN_ID} of workflow on-pr`,
  );
  assertStringIncludes(lines[0], "Nothing more was done");
});

Deno.test("renderStartedSignalResult: json mode prints one document marked started", () => {
  const lines = captureStdout(() =>
    renderStartedSignalResult(hintTestContext({ outputMode: "json" }), {
      ...STARTED,
      duplicate: true,
    })
  );
  assertEquals(lines.length, 1);
  assertEquals(JSON.parse(lines[0]), { ...STARTED, duplicate: true });
});

Deno.test("renderPendingSignalResult: a signal held for a busy run names no time and says the run takes it or it starts the next", () => {
  const lines = captureStdout(() =>
    renderPendingSignalResult(hintTestContext(), {
      ...HELD,
      heldForRun: true,
    })
  );
  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0], "starts the item's next run");
  assertEquals(lines[0].includes("ignored"), false);
});
