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

import { DEVICE_GRANT_EXPIRED_CODE } from "../../domain/serve/pending_grant.ts";
import { VaultUnavailableError } from "../../domain/vaults/vault_unavailable_error.ts";
import { ExtensionInstallRefusedError } from "../../domain/extensions/extension_install_policy.ts";
import { stripAnsiCode } from "@std/fmt/colors";
import { hasControlCharacter } from "../../domain/control_characters.ts";
import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  AppendUnrecordedError,
  COMMIT_LEASE_LOST_CODE,
  COMMIT_MAY_LAND_CODE,
  COMMIT_PARTLY_COMMITTED_CODE,
  CommitLeaseLostError,
  CommitUnreachableError,
  LEASE_LAPSED_CODE,
  MayLandLaterError,
  PartitionsRefusedError,
  RUN_PARTLY_COMMITTED_CODE,
  RunPartlyCommittedError,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { ValidationError } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import {
  buildErrorJson,
  exitCodeForError,
  platformCertStoreHint,
  renderError,
  tlsErrorHint,
} from "./error_output.ts";
import { ModelLockLostError } from "../../domain/datastore/datastore_sync_service.ts";
import { V3CopySetupRacedError } from "../../domain/datastore_v3/copy_setup_raced_error.ts";
import { UserError } from "../../domain/errors.ts";
import {
  markModelWording,
  wordedError,
  wordedText,
  wordedUserError,
} from "../../domain/behavior_wording.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import {
  V3ReplicationError,
  V3ReplicationUnavailableError,
} from "../../domain/datastore_v3/litestream_replication.ts";
import { AuthGateBlockedError } from "../../domain/auth/auth_gate_blocked_error.ts";
import {
  LockHeldByParentRunError,
  LockTimeoutError,
  LockWaitCycleError,
} from "../../domain/datastore/distributed_lock.ts";
import { DuplicateTypeUserError } from "../../domain/extensions/duplicate_type_user_error.ts";
import {
  CORRUPT_LOCKFILE_CODE,
  CorruptLockfileError,
  corruptLockfileUserErrorOf,
} from "../../domain/extensions/corrupt_lockfile_error.ts";
import { SignalRefusedUserError } from "../../domain/workflows/signal_refused_user_error.ts";
import {
  InvalidDatastoreFormatMarkerError,
  UnsupportedDatastoreFormatError,
} from "../../domain/datastore/datastore_format.ts";
import {
  V3StorageUnreachableError,
  WriterFencedError,
} from "../../domain/datastore_v3/writer_lease.ts";
import {
  ReadModelApplyError,
  ReadModelCatchUpUnreachableError,
} from "../../domain/datastore_v3/read_model.ts";
import { V3WriterBusyError } from "../../infrastructure/datastore_v3/v3_writer_lock.ts";
import { COMMIT_STORAGE_UNREADABLE_CODE } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  ServeLeaseLapsedLatch,
  ServeLeaseLapsedRequestError,
  ServeUnreachableError,
} from "../../infrastructure/datastore_v3/serve_upstream_errors.ts";
import { ReadModelBusyError } from "../../domain/datastore_v3/read_model.ts";
import {
  ServeFollowerBehindError,
  ServeNotLeaderError,
} from "../../domain/datastore_v3/serve_leader.ts";
import {
  flushAuthGateWarning,
  renderAuthGateWarning,
  takeAuthGateWarning,
} from "../renderers/auth_gate_warning.ts";

await initializeLogging({});

Deno.test("renderError logs UserError message directly to stderr without LogTape formatting", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    const error = new UserError("Model not found");
    renderError(error);

    assertEquals(logs.length, 1);
    assertStringIncludes(logs[0], "Error:");
    assertStringIncludes(logs[0], "Model not found");
    assertEquals(logs[0].includes("    at "), false);
    assertEquals(logs[0].includes("FTL"), false);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError logs non-UserError with error object", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    const error = new Error("Something broke");
    renderError(error);

    assertEquals(logs.length, 1);
    assertStringIncludes(logs[0], "Something broke");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError wraps non-Error values in Error", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    renderError("plain string error");

    assertEquals(logs.length, 1);
    assertStringIncludes(logs[0], "plain string error");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError logs Cliffy ValidationError missing argument without stack trace", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    const error = new ValidationError("Missing argument(s): extension");
    renderError(error);

    assertEquals(logs.length, 1);
    assertStringIncludes(logs[0], "Missing argument(s): extension");
    assertEquals(logs[0].includes("    at "), false);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError suppresses Cliffy Command dump on ValidationError (issue #171)", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    const error = new ValidationError(
      'Unknown option "--inputs". Did you mean option "--input"?',
    );
    // Mimic Cliffy's real failure: ValidationError carries a `cmd` payload
    // that points at the parsed Command tree (with circular refs).
    const fakeCmd: Record<string, unknown> = {
      settings: { name: "swamp", description: "AI Native Automation CLI" },
    };
    fakeCmd.cmd = fakeCmd;
    Object.assign(error, { cmd: fakeCmd, exitCode: 2 });

    renderError(error);

    assertEquals(logs.length, 1);
    assertStringIncludes(
      logs[0],
      'Unknown option "--inputs". Did you mean option "--input"?',
    );
    assertEquals(logs[0].includes("Command {"), false);
    assertEquals(logs[0].includes("settings:"), false);
    assertEquals(logs[0].includes("[Circular"), false);
    assertEquals(logs[0].includes("    at "), false);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: json mode emits clean JSON for ValidationError (issue #171)", () => {
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    const error = new ValidationError(
      'Unknown option "--inputs". Did you mean option "--input"?',
    );
    const fakeCmd: Record<string, unknown> = { settings: { name: "swamp" } };
    fakeCmd.cmd = fakeCmd;
    Object.assign(error, { cmd: fakeCmd, exitCode: 2 });

    renderError(error, "json");

    assertEquals(stderrLogs.length, 1);
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(
      parsed.error,
      'Unknown option "--inputs". Did you mean option "--input"?',
    );
    assertEquals(parsed.stack, undefined);
    assertEquals(stderrLogs[0].includes("Command {"), false);
    assertEquals(stderrLogs[0].includes("[Circular"), false);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: UserError goes to console.error directly, system errors go through LogTape", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    renderError(new UserError("user error"));
    renderError(new Error("system error"));

    assertEquals(logs.length, 2);
    assertStringIncludes(logs[0], "user error");
    assertEquals(logs[0].includes("FTL"), false);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: json mode is single-emitter (stderr JSON, no stdout)", () => {
  const stdoutLogs: string[] = [];
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => stdoutLogs.push(args.join(" "));
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderError(new UserError("Model not found"), "json");

    assertEquals(stderrLogs.length, 1);
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(parsed.error, "Model not found");
    assertEquals(parsed.stack, undefined);
    assertEquals(stdoutLogs.length, 0);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: json mode carries a held offline warning on the one error document (swamp-club#2938)", () => {
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderAuthGateWarning("json", "Running offline", () => {});
    renderError(new UserError("Model not found"), "json");
    // The exit hook runs after the error and must add nothing.
    flushAuthGateWarning();

    assertEquals(stderrLogs.length, 1);
    assertEquals(JSON.parse(stderrLogs[0]), {
      error: "Model not found",
      warning: "Running offline",
      authMode: "offline",
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
    takeAuthGateWarning();
  }
});

Deno.test("renderError: json mode without a held warning adds no warning fields", () => {
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderError(new UserError("Model not found"), "json");
    assertEquals(JSON.parse(stderrLogs[0]), { error: "Model not found" });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: json mode gives an unavailable vault's reason", () => {
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderError(
      VaultUnavailableError.loadFailed("v", "@acme/kv", new Error("no region")),
      "json",
    );
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(parsed.code, "vault_load_failed");
    assertEquals(parsed.reason, "no region");
    assertEquals(parsed.stack, undefined);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: json mode surfaces UserError code field", () => {
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderError(new UserError("Operation timed out", "timeout"), "json");
    assertEquals(stderrLogs.length, 1);
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(parsed.error, "Operation timed out");
    assertEquals(parsed.code, "timeout");
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: json mode surfaces a `code` property from any error", () => {
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    const error = new Error("Operation was cancelled.");
    Object.assign(error, { code: "cancelled" });
    renderError(error, "json");
    assertEquals(stderrLogs.length, 1);
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(parsed.code, "cancelled");
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: log mode does not write to stdout", () => {
  const stdoutLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => stdoutLogs.push(args.join(" "));
  console.error = () => {};

  try {
    renderError(new UserError("Model not found"), "log");

    assertEquals(stdoutLogs.length, 0);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

Deno.test("renderError: no outputMode does not write to stdout", () => {
  const stdoutLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => stdoutLogs.push(args.join(" "));
  console.error = () => {};

  try {
    renderError(new UserError("Model not found"));

    assertEquals(stdoutLogs.length, 0);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

function staleEdit(): PartitionsRefusedError {
  return new PartitionsRefusedError([{
    partition: partitionOf({
      kind: "config",
      definitionKind: "workflow",
      name: "deploy",
    }),
    reason: "expect-failed",
    message: "Record config/workflows/workflow-deploy.yaml is not sha256 aa",
    key: "config/workflows/workflow-deploy.yaml",
    changedBy: "alice",
    changedAt: "2026-10-29T10:00:00.000Z",
    versions: [],
  }], []);
}

Deno.test("renderError: a refused stale config edit is one plain error line naming the change, not a crash (swamp-club#4097)", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    renderError(staleEdit());
    assertEquals(logs.length, 1);
    assertStringIncludes(logs[0], "Workflow 'deploy' was changed by alice");
    assertEquals(logs[0].includes("    at "), false);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: a refused stale config edit in json mode has its code and conflicts (swamp-club#4097)", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    renderError(staleEdit(), "json");
    const json = JSON.parse(logs[0]);
    assertEquals(json.code, "config_edit_conflict");
    assertEquals(json.stack, undefined);
    assertEquals(json.conflicts, [{
      kind: "workflow",
      name: "deploy",
      key: "config/workflows/workflow-deploy.yaml",
      changedBy: "alice",
      changedAt: "2026-10-29T10:00:00.000Z",
    }]);
  } finally {
    console.error = originalError;
  }
});

Deno.test("buildErrorJson: UserError produces error-only JSON", () => {
  const result = buildErrorJson(new UserError("Not found"));
  assertEquals(result.error, "Not found");
  assertEquals(result.stack, undefined);
});

Deno.test("buildErrorJson: a translated corrupt lockfile error has its code and no stack", () => {
  const raw = new CorruptLockfileError(
    "Cannot parse lockfile /r/upstream_extensions.json: bad",
    "/r/upstream_extensions.json",
  );
  assertEquals(typeof buildErrorJson(raw).stack, "string");
  const translated = corruptLockfileUserErrorOf(raw);
  if (translated === undefined) throw new Error("expected a translation");
  const result = buildErrorJson(translated);
  assertEquals(result.error, raw.message);
  assertEquals(result.code, CORRUPT_LOCKFILE_CODE);
  assertEquals(result.stack, undefined);
});

Deno.test("buildErrorJson: system Error includes stack", () => {
  const result = buildErrorJson(new Error("Something broke"));
  assertEquals(result.error, "Something broke");
  assertEquals(typeof result.stack, "string");
  assertStringIncludes(result.stack as string, "at ");
});

Deno.test("buildErrorJson: Cliffy ValidationError has no stack", () => {
  const result = buildErrorJson(
    new ValidationError("Missing argument(s): extension"),
  );
  assertEquals(result.error, "Missing argument(s): extension");
  assertEquals(result.stack, undefined);
});

Deno.test("buildErrorJson: surfaces UserError code", () => {
  const result = buildErrorJson(new UserError("timed out", "timeout"));
  assertEquals(result.code, "timeout");
});

Deno.test("buildErrorJson: surfaces a `code` property from any error", () => {
  const error = new Error("cancelled by user");
  Object.assign(error, { code: "cancelled" });
  const result = buildErrorJson(error);
  assertEquals(result.code, "cancelled");
});

Deno.test("buildErrorJson: omits code field when not present", () => {
  const result = buildErrorJson(new UserError("plain"));
  assertEquals(result.code, undefined);
});

Deno.test(
  "buildErrorJson: DuplicateTypeUserError emits structured duplicateType field (W2 plan v4 step 11)",
  () => {
    const err = new DuplicateTypeUserError({
      kind: "model",
      typeNormalized: "@scope/foo",
      existing: {
        extensionName: "@scopeA/aa",
        extensionVersion: "1.0.0",
        canonicalPath:
          "/repo/.swamp/pulled-extensions/@scopeA/aa/models/foo.ts",
      },
      conflicting: {
        extensionName: "@scopeB/bb",
        extensionVersion: "1.0.0",
        canonicalPath:
          "/repo/.swamp/pulled-extensions/@scopeB/bb/models/foo.ts",
      },
    });

    const result = buildErrorJson(err);

    assertStringIncludes(
      result.error as string,
      `Type "@scope/foo" (kind=model)`,
    );
    assertStringIncludes(
      result.error as string,
      "@scopeA/aa@1.0.0",
    );
    assertStringIncludes(
      result.error as string,
      "@scopeB/bb@1.0.0",
    );
    assertEquals(result.stack, undefined);

    const dup = result.duplicateType as Record<string, unknown>;
    assertEquals(dup.kind, "model");
    assertEquals(dup.type, "@scope/foo");
    assertEquals(dup.isGhostRow, false);
    assertEquals(dup.rolledBack, true);
    assertEquals(dup.rollback, { status: "rolled-back" });
    const existing = dup.existing as Record<string, string>;
    assertEquals(existing.extensionName, "@scopeA/aa");
    assertEquals(existing.extensionVersion, "1.0.0");
    assertEquals(
      existing.canonicalPath,
      "/repo/.swamp/pulled-extensions/@scopeA/aa/models/foo.ts",
    );
    const conflicting = dup.conflicting as Record<string, string>;
    assertEquals(conflicting.extensionName, "@scopeB/bb");
    assertEquals(conflicting.extensionVersion, "1.0.0");
    assertEquals(
      conflicting.canonicalPath,
      "/repo/.swamp/pulled-extensions/@scopeB/bb/models/foo.ts",
    );
  },
);

Deno.test(
  "buildErrorJson: DuplicateTypeUserError log+JSON share the same structured fields (output parity)",
  () => {
    const err = new DuplicateTypeUserError({
      kind: "vault",
      typeNormalized: "@scope/parity",
      existing: {
        extensionName: "@scopeA/aa",
        extensionVersion: "1.0.0",
        canonicalPath: "/path/a.ts",
      },
      conflicting: {
        extensionName: "@scopeB/bb",
        extensionVersion: "2.0.0",
        canonicalPath: "/path/b.ts",
      },
    });

    assertStringIncludes(err.message, "@scopeA/aa@1.0.0");
    assertStringIncludes(err.message, "@scopeB/bb@2.0.0");
    assertStringIncludes(err.message, "@scope/parity");
    assertStringIncludes(err.message, "(kind=vault)");

    const result = buildErrorJson(err);
    const dup = result.duplicateType as Record<string, unknown>;
    assertEquals(dup.kind, "vault");
    assertEquals(dup.type, "@scope/parity");
    assertEquals(
      (dup.existing as Record<string, string>).extensionName,
      "@scopeA/aa",
    );
    assertEquals(
      (dup.conflicting as Record<string, string>).extensionVersion,
      "2.0.0",
    );
  },
);

Deno.test(
  "buildErrorJson: DuplicateTypeUserError carries an explicit rolled-back outcome",
  () => {
    const err = new DuplicateTypeUserError({
      kind: "model",
      typeNormalized: "@scope/rb",
      existing: {
        extensionName: "@scopeA/aa",
        extensionVersion: "1.0.0",
        canonicalPath: "/path/a.ts",
      },
      conflicting: {
        extensionName: "@scopeB/bb",
        extensionVersion: "2.0.0",
        canonicalPath: "/path/b.ts",
      },
      rollback: { status: "rolled-back" },
    });

    const result = buildErrorJson(err);
    assertStringIncludes(result.error as string, "rolled back");
    const dup = result.duplicateType as Record<string, unknown>;
    assertEquals(dup.rolledBack, true);
    assertEquals(dup.rollback, { status: "rolled-back" });
  },
);

Deno.test(
  "buildErrorJson: DuplicateTypeUserError carries a kept outcome with rolledBack false",
  () => {
    const kept = [
      { name: "@scopeB/bb", version: "2.0.0", priorVersion: "1.0.0" },
      { name: "@scopeB/dep", version: "1.0.0", priorVersion: null },
    ];
    const err = new DuplicateTypeUserError({
      kind: "model",
      typeNormalized: "@scope/kept",
      existing: {
        extensionName: "@scopeA/aa",
        extensionVersion: "1.0.0",
        canonicalPath: "/path/a.ts",
      },
      conflicting: {
        extensionName: "@scopeB/bb",
        extensionVersion: "2.0.0",
        canonicalPath: "/path/b.ts",
      },
      rollback: { status: "kept", kept },
    });

    const result = buildErrorJson(err);
    assertEquals(result.error, err.message);
    assertEquals(result.stack, undefined);
    const dup = result.duplicateType as Record<string, unknown>;
    assertEquals(dup.type, "@scope/kept");
    assertEquals(dup.isGhostRow, false);
    assertEquals(dup.rolledBack, false);
    assertEquals(dup.rollback, { status: "kept", kept });
    assertEquals(
      JSON.parse(JSON.stringify(result)).duplicateType.rollback,
      { status: "kept", kept },
    );
  },
);

Deno.test(
  "buildErrorJson: DuplicateTypeUserError carries an unsettled outcome with its lockfile path",
  () => {
    const lockfilePath = "/repo/extensions/models/upstream_extensions.json";
    const err = new DuplicateTypeUserError({
      kind: "vault",
      typeNormalized: "@scope/unsettled",
      existing: {
        extensionName: "@scopeA/aa",
        extensionVersion: "1.0.0",
        canonicalPath: "/path/a.ts",
      },
      conflicting: {
        extensionName: "@scopeB/bb",
        extensionVersion: "2.0.0",
        canonicalPath: "/path/b.ts",
      },
      isGhostRow: true,
      rollback: { status: "unsettled", lockfilePath },
    });

    const result = buildErrorJson(err);
    assertStringIncludes(
      result.error as string,
      "The rollback could not finish",
    );
    const dup = result.duplicateType as Record<string, unknown>;
    assertEquals(dup.kind, "vault");
    assertEquals(dup.isGhostRow, true);
    assertEquals(dup.rolledBack, false);
    assertEquals(dup.rollback, { status: "unsettled", lockfilePath });
  },
);

Deno.test("exitCodeForError: returns 1 for a push that could not confirm its model lock, whose data was discarded", () => {
  assertEquals(
    exitCodeForError(
      new ModelLockLostError([{ modelType: "t", modelId: "m" }], {
        unconfirmedBy: new Error("getObject timed out"),
      }),
    ),
    1,
  );
});

Deno.test("exitCodeForError: returns 75 for a write a serve follower refused (swamp-club#4096)", () => {
  assertEquals(exitCodeForError(new ServeNotLeaderError(undefined)), 75);
});

Deno.test("exitCodeForError: returns 75 for a read a follower behind the caller refused (swamp-club#4254)", () => {
  assertEquals(exitCodeForError(new ServeFollowerBehindError()), 75);
});

Deno.test("exitCodeForError: returns 75 for a device code no one approved in time, which the next start asks for again", () => {
  assertEquals(
    exitCodeForError(new UserError("timed out", DEVICE_GRANT_EXPIRED_CODE)),
    75,
  );
  assertEquals(exitCodeForError(new UserError("timed out")), 1);
});

Deno.test("exitCodeForError: returns 75 for a forced release whose kept lease record stayed (swamp-club#4195)", () => {
  assertEquals(
    exitCodeForError(new UserError("kept record", "lease_record_not_removed")),
    75,
  );
});

Deno.test("exitCodeForError: a request the command's own lapsed lease stopped exits as serve unreachable does", () => {
  const lapsed = new ServeLeaseLapsedRequestError(
    "https://serve.example.com",
    "maybe",
    new ServeLeaseLapsedLatch("model aws/vpc prod"),
    { route: "POST partitions/{partition}/commits", bodyBytes: 1024 },
  );
  assertEquals(lapsed.code, LEASE_LAPSED_CODE);
  for (const commandLanded of [true, false, undefined]) {
    const unreachable = new ServeUnreachableError(
      "https://serve.example.com",
      "maybe",
      new Error("gone"),
    );
    assertEquals(
      exitCodeForError(lapsed, { commandLanded }),
      exitCodeForError(unreachable, { commandLanded }),
      `commandLanded ${commandLanded}`,
    );
  }
  assertEquals(exitCodeForError(lapsed, { commandLanded: true }), 1);
  assertEquals(exitCodeForError(lapsed, {}), 75);
});

Deno.test("exitCodeForError: returns 75 for a copy another command is still setting up (swamp-club#4253)", () => {
  assertEquals(exitCodeForError(new V3CopySetupRacedError("/repo/copy")), 75);
});

Deno.test("exitCodeForError: returns 1 for a commit the datastore's permissions refused, not the retry-safe 75 (swamp-club#5107)", () => {
  const error = new CommitUnreachableError(
    new Deno.errors.PermissionDenied("Permission denied (os error 13)"),
    { denied: true },
  );
  assertEquals(error.code, COMMIT_STORAGE_UNREADABLE_CODE);
  assertEquals(exitCodeForError(error), 1);
  assertEquals(exitCodeForError(error, { commandLanded: false }), 1);
  assertEquals(exitCodeForError(error.afterStepsRan()), 1);
  assertStringIncludes(
    error.afterStepsRan().message,
    "Its steps had already run",
  );
});

Deno.test("RunPartlyCommittedError: a refused run end keeps the recover command and says the storage could not be read (swamp-club#5107)", () => {
  const error = new RunPartlyCommittedError(
    new Deno.errors.PermissionDenied("Permission denied (os error 13)"),
    [{ workflowId: "wf", runId: "run-1" }],
    { denied: true },
  );
  assertStringIncludes(error.message, "storage could not be read");
  assertStringIncludes(error.message, "swamp workflow recover wf --run run-1");
  assertStringIncludes(error.message, "With the datastore readable again");
  assertStringIncludes(
    error.afterStepsRan().message,
    "Its steps had already run",
  );
});

Deno.test("exitCodeForError: serve's busy lease names serve, keeps code datastore_v3_writer_busy and exits 75 (swamp-club#5107)", () => {
  const error = new V3WriterBusyError(
    "/data/v3",
    new LockTimeoutError("_control/writer", null, 0),
    { heldByServe: true },
  );
  assertStringIncludes(error.message, "swamp serve");
  assertEquals(error.code, "datastore_v3_writer_busy");
  assertEquals(exitCodeForError(error), 75);
});

Deno.test("exitCodeForError: returns 75 for LockTimeoutError", () => {
  const err = new LockTimeoutError("/path/.lock", null, 60000);
  assertEquals(exitCodeForError(err), 75);
});

Deno.test("exitCodeForError: returns 75 for UserError with lock_timeout code", () => {
  const err = new UserError("timed out", "lock_timeout");
  assertEquals(exitCodeForError(err), 75);
});

Deno.test("exitCodeForError: returns 75 for an extension LOCK_TIMEOUT error", () => {
  const err = Object.assign(new Error("Lock timed out"), {
    code: "LOCK_TIMEOUT",
  });
  assertEquals(exitCodeForError(err), 75);
});

Deno.test("exitCodeForError: returns 75 for commits a sync did not confirm, 1 for a refused sidecar", () => {
  const unconfirmed = new V3ReplicationError("the sync timed out");
  assertEquals(exitCodeForError(unconfirmed), 75);
  assertEquals(
    buildErrorJson(unconfirmed).code,
    "datastore_v3_replication_unconfirmed",
  );
  assertEquals(
    exitCodeForError(new V3ReplicationUnavailableError("busy")),
    1,
  );
});

Deno.test("exitCodeForError: returns 75 for v3 writer lease contention, 1 for a fenced writer (swamp-club#3564)", () => {
  const busy = new V3WriterBusyError(
    "/ds",
    new LockTimeoutError(
      "_control/writer",
      {
        holder: "u@h",
        hostname: "h",
        pid: 1,
        acquiredAt: new Date().toISOString(),
        ttlMs: 30_000,
      },
      0,
    ),
  );
  assertEquals(exitCodeForError(busy), 75);
  assertEquals(buildErrorJson(busy).code, "datastore_v3_writer_busy");
  assertEquals(exitCodeForError(new WriterFencedError(1, 2)), 1);
});

Deno.test("exitCodeForError: returns 75 when the serve a v3 datastore is written through is unreachable (swamp-club#3985)", () => {
  for (const sent of ["never", "maybe"] as const) {
    const err = new ServeUnreachableError(
      "https://serve.example.com",
      sent,
      new TypeError("fetch failed"),
    );
    assertEquals(exitCodeForError(err), 75);
    assertEquals(buildErrorJson(err).code, "datastore_v3_serve_unreachable");
  }
});

Deno.test("buildErrorJson: reports an extension LOCK_TIMEOUT code as lock_timeout", () => {
  const err = Object.assign(new Error("Lock timed out"), {
    code: "LOCK_TIMEOUT",
  });
  assertEquals(buildErrorJson(err).code, "lock_timeout");
});

Deno.test("exitCodeForError: returns 1 for LockWaitCycleError, which a retry cannot clear", () => {
  const err = new LockWaitCycleError({
    opponentPid: 4242,
    waitedMs: 2000,
    waitingOnLockPaths: ["data/mytype/my-model/.lock"],
  });
  assertEquals(exitCodeForError(err), 1);
  assertEquals(buildErrorJson(err).code, "lock_wait_cycle");
  assertEquals(buildErrorJson(err).stack, undefined);
});

Deno.test("exitCodeForError: returns 1 for LockHeldByParentRunError, which a retry cannot clear", () => {
  const err = new LockHeldByParentRunError({
    modelType: "@acme/thing",
    modelId: "id-1",
    holderPid: 4242,
  });
  assertEquals(exitCodeForError(err), 1);
  assertEquals(buildErrorJson(err).code, "lock_held_by_parent_run");
  assertEquals(buildErrorJson(err).stack, undefined);
});

Deno.test("exitCodeForError: returns 1 for UserError without code", () => {
  const err = new UserError("something broke");
  assertEquals(exitCodeForError(err), 1);
});

Deno.test("exitCodeForError: returns 1 for UserError with other code", () => {
  const err = new UserError("not found", "model_not_found");
  assertEquals(exitCodeForError(err), 1);
});

Deno.test("exitCodeForError: returns 1 for plain Error", () => {
  assertEquals(exitCodeForError(new Error("crash")), 1);
});

Deno.test("exitCodeForError: returns 1 for non-Error values", () => {
  assertEquals(exitCodeForError("string error"), 1);
  assertEquals(exitCodeForError(null), 1);
  assertEquals(exitCodeForError(undefined), 1);
});

Deno.test("buildErrorJson: LockTimeoutError includes code field", () => {
  const err = new LockTimeoutError("/path/.lock", null, 60000);
  const result = buildErrorJson(err);
  assertEquals(result.code, "lock_timeout");
  assertStringIncludes(result.error as string, "timed out after 60000ms");
});

Deno.test("tlsErrorHint: returns hint for UnknownIssuer error", () => {
  const hint = tlsErrorHint(
    "error sending request for url (https://fw.example.com/api/): client error (Connect): invalid peer certificate: UnknownIssuer",
  );
  assertEquals(hint !== undefined, true);
  assertStringIncludes(hint!, "SSL_CERT_FILE");
  assertStringIncludes(hint!, "root CA");
});

Deno.test("tlsErrorHint: points a swamp serve with a private CA at --ca-cert", () => {
  const hint = tlsErrorHint("invalid peer certificate: UnknownIssuer");
  assertStringIncludes(hint!, "For a swamp serve signed by a private");
  assertStringIncludes(hint!, "--ca-cert /path/to/ca.pem");
  assertStringIncludes(hint!, "SWAMP_CA_CERT=/path/to/ca.pem");
  assertEquals(
    hint!.indexOf("--ca-cert") < hint!.indexOf("macOS"),
    true,
    "the serve remedy comes before the macOS explanation",
  );
});

Deno.test("tlsErrorHint: returns undefined for certificate failures other than an untrusted issuer", () => {
  for (
    const message of [
      "invalid peer certificate: BadSignature",
      "invalid peer certificate: BadEncoding",
      "invalid peer certificate: Expired",
      "invalid peer certificate: certificate expired: verification time 1700000000 (UNIX), but certificate is not valid after 1600000000 (100000000 seconds ago)",
      "invalid peer certificate: NotValidForName",
      "invalid peer certificate: Other(OtherError(CaUsedAsEndEntity))",
      "TLS certificate rejected: invalid peer certificate: BadSignature",
    ]
  ) {
    assertEquals(tlsErrorHint(message), undefined, message);
  }
});

Deno.test("renderError: a bad signature gets no root-CA hint in log or json mode", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  const error = new UserError(
    "TLS certificate rejected: invalid peer certificate: BadSignature",
  );
  try {
    renderError(error);
    assertEquals(logs.length, 1);
    assertEquals(logs[0].includes("Hint:"), false);

    logs.length = 0;
    renderError(error, "json");
    assertEquals(logs.length, 1);
    assertEquals(JSON.parse(logs[0]).hint, undefined);
  } finally {
    console.error = originalError;
  }
});

Deno.test("tlsErrorHint: returns undefined for unrelated errors", () => {
  assertEquals(tlsErrorHint("connection refused"), undefined);
  assertEquals(tlsErrorHint("Model not found"), undefined);
  assertEquals(tlsErrorHint("timeout"), undefined);
});

Deno.test("renderError: log mode appends TLS hint for UnknownIssuer", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    renderError(
      new UserError(
        "error sending request: invalid peer certificate: UnknownIssuer",
      ),
    );

    assertEquals(logs.length, 2);
    assertStringIncludes(logs[0], "UnknownIssuer");
    assertStringIncludes(logs[1], "Hint:");
    assertStringIncludes(logs[1], "SSL_CERT_FILE");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: json mode includes hint field for UnknownIssuer", () => {
  const stderrLogs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderError(
      new UserError(
        "error sending request: invalid peer certificate: UnknownIssuer",
      ),
      "json",
    );

    assertEquals(stderrLogs.length, 1);
    const parsed = JSON.parse(stderrLogs[0]);
    assertStringIncludes(parsed.hint, "SSL_CERT_FILE");
    assertStringIncludes(parsed.hint, "root CA");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: no TLS hint for non-TLS errors", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    renderError(new UserError("Model not found"));
    assertEquals(logs.length, 1);
    assertEquals(logs[0].includes("Hint:"), false);
  } finally {
    console.error = originalError;
  }
});

// the message a global fetch() raises when the OS certificate store cannot be
// read
const RAW_CERT_STORE_MESSAGE =
  "Failed to load platform certificates: No such file or directory (os error 2)";

function certStoreErrorWithStack(): Error {
  const error = new Error(RAW_CERT_STORE_MESSAGE);
  error.stack = `Error: ${RAW_CERT_STORE_MESSAGE}\n` +
    "    at mainFetch (ext:deno_fetch/26_fetch.js:2:2193)\n" +
    "    at HttpUpdateChecker.checkForUpdate (file:///src/infrastructure/update/http_update_checker.ts:248:28)";
  return error;
}

Deno.test("platformCertStoreHint: returns remedy for the raw Deno message", () => {
  const hint = platformCertStoreHint(RAW_CERT_STORE_MESSAGE);
  assertEquals(hint !== undefined, true);
  assertStringIncludes(hint!, "DENO_TLS_CA_STORE=mozilla");
  assertStringIncludes(hint!, "SSL_CERT_FILE");
  assertStringIncludes(hint!, "corporate CA");
});

Deno.test("platformCertStoreHint: returns remedy for the macOS keychain variant", () => {
  const hint = platformCertStoreHint(
    "Failed to load platform certificates: SecTrustSettingsCopyCertificates failed",
  );
  assertStringIncludes(hint!, "DENO_TLS_CA_STORE=mozilla");
});

Deno.test("platformCertStoreHint: returns remedy when embedded in a wrapping message", () => {
  for (
    const message of [
      `Could not connect to https://swamp-club.com: ${RAW_CERT_STORE_MESSAGE}`,
      `Download failed: ${RAW_CERT_STORE_MESSAGE}`,
    ]
  ) {
    assertStringIncludes(
      platformCertStoreHint(message)!,
      "DENO_TLS_CA_STORE=mozilla",
    );
  }
});

Deno.test("platformCertStoreHint: returns undefined for unrelated and UnknownIssuer errors", () => {
  assertEquals(platformCertStoreHint("connection refused"), undefined);
  assertEquals(
    platformCertStoreHint("invalid peer certificate: UnknownIssuer"),
    undefined,
  );
});

Deno.test("platformCertStoreHint: returns undefined when the message already names the remedy", () => {
  assertEquals(
    platformCertStoreHint(
      `Could not read the OS certificate store: ${RAW_CERT_STORE_MESSAGE} — ` +
        "re-run with DENO_TLS_CA_STORE=mozilla",
    ),
    undefined,
  );
});

Deno.test("renderError: log mode renders a raw cert-store Error without a stack trace", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    renderError(certStoreErrorWithStack());

    assertEquals(logs.length, 2);
    assertStringIncludes(logs[0], "Error:");
    assertStringIncludes(logs[0], RAW_CERT_STORE_MESSAGE);
    assertEquals(logs[0].includes("    at "), false);
    assertEquals(logs[0].includes("FTL"), false);
    assertStringIncludes(logs[1], "Hint:");
    assertStringIncludes(logs[1], "DENO_TLS_CA_STORE=mozilla");
    assertStringIncludes(logs[1], "SSL_CERT_FILE");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: json mode renders a raw cert-store Error with a hint and no stack", () => {
  const stderrLogs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));

  try {
    renderError(certStoreErrorWithStack(), "json");

    assertEquals(stderrLogs.length, 1);
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(parsed.error, RAW_CERT_STORE_MESSAGE);
    assertEquals(parsed.stack, undefined);
    assertStringIncludes(parsed.hint, "DENO_TLS_CA_STORE=mozilla");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: log mode appends the cert-store hint once to a wrapping UserError", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));

  try {
    renderError(
      new UserError(
        `Could not connect to https://swamp-club.com: ${RAW_CERT_STORE_MESSAGE}`,
      ),
    );

    assertEquals(logs.length, 2);
    assertStringIncludes(logs[0], "Could not connect");
    assertEquals(logs[1].split("DENO_TLS_CA_STORE=mozilla").length, 2);
  } finally {
    console.error = originalError;
  }
});

Deno.test("buildErrorJson: an auth gate block reports its reason as data", () => {
  const json = buildErrorJson(
    new AuthGateBlockedError(
      { kind: "refused", status: 429, retryAfterSeconds: 30 },
      "Could not verify your identity",
    ),
  );
  assertEquals(json.code, "auth_gate_blocked");
  assertEquals(json.reason, {
    kind: "refused",
    status: 429,
    retryAfterSeconds: 30,
  });
  assertEquals(json.temporary, true);
});

Deno.test("exitCodeForError: temporary auth gate blocks exit 75, the rest 1", () => {
  for (
    const reason of [
      { kind: "refused", status: 403 } as const,
      { kind: "unreachable_unverified" } as const,
      { kind: "unverified_for_a_day" } as const,
    ]
  ) {
    assertEquals(exitCodeForError(new AuthGateBlockedError(reason, "x")), 75);
  }
  for (
    const reason of [
      { kind: "no_credential" } as const,
      { kind: "revoked" } as const,
    ]
  ) {
    assertEquals(exitCodeForError(new AuthGateBlockedError(reason, "x")), 1);
  }
});

Deno.test("datastore format errors: --json carries the stable code and no stack, exit 1, log mode prints the message alone", () => {
  for (
    const [error, code] of [
      [
        new UnsupportedDatastoreFormatError({ format: 3, writtenBy: "9.9" }, [
          2,
        ]),
        "datastore_format_unsupported",
      ],
      [
        new InvalidDatastoreFormatMarkerError(
          "_control/datastore-format",
          "not valid JSON",
        ),
        "datastore_format_marker_invalid",
      ],
    ] as const
  ) {
    assertEquals(buildErrorJson(error), { error: error.message, code });
    assertEquals(exitCodeForError(error), 1);

    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      renderError(error, "log");
      renderError(error, "json");
    } finally {
      console.error = originalError;
    }
    assertEquals(logs.length, 2);
    assertStringIncludes(logs[0], error.message);
    assertEquals(logs[0].includes("    at "), false);
    assertEquals(JSON.parse(logs[1]), { error: error.message, code });
  }
});

Deno.test("buildErrorJson: a refused signal carries the refusal, and the key's last wait when there is one", () => {
  const lastWait = {
    waitId: "6f1c0a52-3f0e-4c4b-9d53-2f6a7c1e8b90",
    settledAs: "timed_out" as const,
    settledAt: "2026-01-01T00:00:30.000Z",
    deadline: "2026-01-01T00:00:10.000Z",
  };
  assertEquals(
    buildErrorJson(
      new SignalRefusedUserError(
        "No open wait holds that key.",
        "validation_failed",
        "no_open_wait",
        lastWait,
      ),
    ),
    {
      error: "No open wait holds that key.",
      code: "validation_failed",
      refusal: "no_open_wait",
      lastWait,
    },
  );
  assertEquals(
    buildErrorJson(
      new SignalRefusedUserError("expired", "validation_failed", "expired"),
    ),
    { error: "expired", code: "validation_failed", refusal: "expired" },
  );
});

function captureStderr(fn: () => void): string {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    fn();
  } finally {
    console.error = originalError;
  }
  return logs.join("\n");
}

Deno.test("renderError: a worded error prints the spelling of the command tree (swamp-club#3437)", () => {
  const error = wordedUserError(wordedText((w) => `${w.Noun} not found: x`));
  const underModel = captureStderr(() => renderError(error, "log", "model"));
  assertStringIncludes(underModel, "Model not found: x");
  const underBehavior = captureStderr(() =>
    renderError(error, "log", "behavior")
  );
  assertStringIncludes(underBehavior, "Behavior not found: x");
  assertStringIncludes(
    captureStderr(() => renderError(error, "log")),
    "Behavior not found: x",
  );
});

Deno.test("buildErrorJson: the error text follows the surface and adds no fields", () => {
  const error = wordedUserError(
    wordedText((w) => `${w.Noun} not found: x`),
    "not_found",
  );
  assertEquals(buildErrorJson(error, "model"), {
    error: "Model not found: x",
    code: "not_found",
  });
  assertEquals(buildErrorJson(error, "behavior"), {
    error: "Behavior not found: x",
    code: "not_found",
  });
});

Deno.test("renderError: a libswamp not-found keeps its model spelling through userErrorFromSwampError", () => {
  const swampError = markModelWording(
    { code: "not_found", message: "Behavior not found: my-server" },
    "Model not found: my-server",
  );
  const error = userErrorFromSwampError(swampError);
  const json = captureStderr(() => renderError(error, "json", "model"));
  assertEquals(JSON.parse(json).error, "Model not found: my-server");
  const log = captureStderr(() => renderError(error, "log", "behavior"));
  assertStringIncludes(log, "Behavior not found: my-server");
});

Deno.test("renderError: a worded plain Error prints the model spelling in log mode under swamp model", async () => {
  const records: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => records.push(args.join(" "));
  try {
    await initializeLogging({});
    renderError(
      wordedError(wordedText((w) => `${w.Noun} type cannot be empty`)),
      "log",
      "model",
    );
  } finally {
    console.error = originalError;
  }
  const output = records.join("\n");
  assertStringIncludes(output, "Model type cannot be empty");
  assertEquals(output.includes("Behavior type"), false);
});

Deno.test("exitCodeForError: returns 75 for a commit that could not reach the storage, since nothing was committed (swamp-club#3759)", () => {
  assertEquals(
    exitCodeForError(new CommitUnreachableError(new Error("refused"))),
    75,
  );
  assertEquals(
    exitCodeForError(
      new CommitUnreachableError(new Error("refused")).afterStepsRan(),
    ),
    75,
  );
});

Deno.test("exitCodeForError: returns 75 for a reader that waited too long for another process's catch-up (swamp-club#3803)", () => {
  assertEquals(exitCodeForError(new ReadModelBusyError(60_000)), 75);
});

Deno.test("exitCodeForError: returns 1 for a run a checkpoint partly committed, since a retry would start another run (swamp-club#3802)", () => {
  const error = new RunPartlyCommittedError(new Error("refused"), [
    { workflowId: "wf-1", runId: "run-1" },
  ]);
  assertEquals(exitCodeForError(error), 1);
  assertEquals(exitCodeForError(error.afterStepsRan()), 1);
});

Deno.test("buildErrorJson: a run a checkpoint partly committed carries its code and the runs to recover (swamp-club#3802)", () => {
  const json = buildErrorJson(
    new RunPartlyCommittedError(new Error("refused"), [
      { workflowId: "wf-1", runId: "run-1" },
    ]).afterStepsRan(),
  );
  assertEquals(json.code, RUN_PARTLY_COMMITTED_CODE);
  assertEquals(json.runs, [
    { workflowId: "wf-1", runId: "run-1", acknowledgeUnknown: false },
  ]);
  assertStringIncludes(
    String(json.error),
    "swamp workflow recover wf-1 --run run-1",
  );
  assertEquals(json.stack, undefined);
});

Deno.test("buildErrorJson: a run cut while a step ran names that step and a recover command with --acknowledge-unknown, and says which runs need it; a run cut between steps keeps the plain command (swamp-club#3882)", () => {
  const error = new RunPartlyCommittedError(new Error("refused"), [
    { workflowId: "wf-1", runId: "run-1" },
    { workflowId: "wf-2", runId: "run-2" },
    { workflowId: "wf-3", runId: "run-3" },
  ]).withUnknownSteps((run) =>
    run.runId === "run-1" ? ["deploy"] : run.runId === "run-2" ? [] : undefined
  ).afterStepsRan();
  const json = buildErrorJson(error);
  assertEquals(json.code, RUN_PARTLY_COMMITTED_CODE);
  assertEquals(json.runs, [
    { workflowId: "wf-1", runId: "run-1", acknowledgeUnknown: true },
    { workflowId: "wf-2", runId: "run-2", acknowledgeUnknown: false },
    { workflowId: "wf-3", runId: "run-3", acknowledgeUnknown: false },
  ]);
  const message = String(json.error);
  assertStringIncludes(
    message,
    "to the datastore. Before that, check what step deploy of run run-1 " +
      "did outside swamp: it was running when the run was cut off, and the " +
      "recovery runs it again.",
  );
  assertStringIncludes(
    message,
    "swamp workflow recover wf-1 --run run-1 --acknowledge-unknown; " +
      "swamp workflow recover wf-2 --run run-2; " +
      "swamp workflow recover wf-3 --run run-3 in this checkout",
  );
  assertEquals(exitCodeForError(error), 1);
});

Deno.test("RunPartlyCommittedError: several steps in flight are named together, and the wording survives during() (swamp-club#3882)", () => {
  const error = new RunPartlyCommittedError(new Error("refused"), [
    { workflowId: "wf-1", runId: "run-1" },
  ]).withUnknownSteps(() => ["build", "test"]).during(new Error("boom"));
  assertStringIncludes(
    error.message,
    "Before that, check what steps build, test of run run-1 did outside " +
      "swamp: they were running when the run was cut off, and the recovery " +
      "runs them again.",
  );
  assertStringIncludes(
    error.message,
    "swamp workflow recover wf-1 --run run-1 --acknowledge-unknown in",
  );
  assertStringIncludes(error.message, "The command had also failed: boom.");
});

Deno.test("exitCodeForError: returns 75 for a datastore cut off while getting ready to write or while catching up, since nothing changed (swamp-club#3802)", () => {
  assertEquals(
    exitCodeForError(
      new V3StorageUnreachableError("/ds", new Error("ECONNRESET")),
    ),
    75,
  );
  assertEquals(
    exitCodeForError(
      new ReadModelCatchUpUnreachableError(
        new ReadModelApplyError("", "p", 3, "error reading a body"),
      ),
    ),
    75,
  );
});

Deno.test("exitCodeForError: returns 1 for a commit part of which had landed before the storage became unreachable (swamp-club#3802)", () => {
  const error = new CommitUnreachableError(new Error("refused"), {
    partly: true,
  });
  assertEquals(error.code, COMMIT_PARTLY_COMMITTED_CODE);
  assertEquals(exitCodeForError(error), 1);
  assertEquals(exitCodeForError(error.afterStepsRan()), 1);
});

Deno.test("buildErrorJson: a forwarded request lost in flight says inFlight", () => {
  const result = buildErrorJson(
    new ServeNotLeaderError(undefined, false, true),
  );
  assertEquals(result.code, "serve_not_leader");
  assertEquals(result.inFlight, true);
});

Deno.test("buildErrorJson: a refusal before forwarding has no inFlight", () => {
  const result = buildErrorJson(new ServeNotLeaderError(undefined));
  assertEquals(result.code, "serve_not_leader");
  assertEquals("inFlight" in result, false);
});

Deno.test("buildErrorJson: inFlight is copied only as a literal true from serve_not_leader details", () => {
  const withDetails = (code: string, details: unknown) =>
    Object.assign(new UserError("refused", code), { details });
  assertEquals(
    buildErrorJson(withDetails("serve_not_leader", { inFlight: true }))
      .inFlight,
    true,
  );
  for (
    const [code, details] of [
      ["serve_not_leader", { inFlight: "true" }],
      ["serve_not_leader", { inFlight: 1 }],
      ["serve_not_leader", null],
      ["serve_not_leader", [true]],
      ["handler_failed", { inFlight: true }],
    ] as const
  ) {
    assertEquals(
      "inFlight" in buildErrorJson(withDetails(code, details)),
      false,
      `${code} ${JSON.stringify(details)}`,
    );
  }
});

function leaseLost(
  reasons: readonly ("lease-lost" | "stale-lease")[] = ["lease-lost"],
): PartitionsRefusedError {
  return new PartitionsRefusedError(
    reasons.map((reason, i) => ({
      partition: partitionOf({
        kind: "model",
        type: ModelType.create("command/shell"),
        id: `0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a5${i}`,
      }),
      reason,
      message: "This commit's model lease is not held: take the lock again " +
        "and retry",
      versions: [],
    })),
    [],
  );
}

Deno.test("exitCodeForError: a lease-lost refusal exits 75 only when nothing of the command landed", () => {
  assertEquals(exitCodeForError(leaseLost(), { commandLanded: false }), 75);
  assertEquals(exitCodeForError(leaseLost(), { commandLanded: true }), 1);
  assertEquals(exitCodeForError(leaseLost()), 1);
  const wrapped = new Error("the run's end commit failed", {
    cause: leaseLost(),
  });
  assertEquals(exitCodeForError(wrapped, { commandLanded: false }), 75);
});

Deno.test("exitCodeForError: a refusal that is not all lease-lost keeps exit 1", () => {
  assertEquals(
    exitCodeForError(leaseLost(["lease-lost", "stale-lease"]), {
      commandLanded: false,
    }),
    1,
  );
  assertEquals(
    exitCodeForError(leaseLost(["stale-lease"]), { commandLanded: false }),
    1,
  );
});

Deno.test("exitCodeForError: a step refusal and a lapsed lease follow the landed rule", () => {
  const step = new CommitLeaseLostError("Serve refused this step's writes");
  assertEquals(exitCodeForError(step, { commandLanded: false }), 75);
  assertEquals(exitCodeForError(step, { commandLanded: true }), 1);
  const lapsed = new UserError("The lock lapsed", LEASE_LAPSED_CODE);
  assertEquals(exitCodeForError(lapsed, { commandLanded: false }), 75);
  assertEquals(exitCodeForError(lapsed, { commandLanded: true }), 1);
});

Deno.test("exitCodeForError: a fenced writer exits 75 only for a reason that committed nothing, and only when nothing landed", () => {
  for (const reason of ["taken-over", "released", "copy-restoring"] as const) {
    const fenced = new WriterFencedError(1, 2, reason);
    assertEquals(exitCodeForError(fenced, { commandLanded: false }), 75);
    assertEquals(exitCodeForError(fenced, { commandLanded: true }), 1);
  }
  const published = new WriterFencedError(1, 2, "published");
  assertEquals(exitCodeForError(published, { commandLanded: false }), 1);
});

Deno.test("renderError: a request stopped by a lapsed lease gets no lease hint, so its own message stands", () => {
  const lapsed = new ServeLeaseLapsedRequestError(
    "https://serve.example.com",
    "maybe",
    new ServeLeaseLapsedLatch("model aws/vpc prod"),
    { route: "POST partitions/{partition}/commits", bodyBytes: 1024 },
  );
  for (const commandLanded of [true, false, undefined]) {
    const json = JSON.parse(
      captureStderr(() =>
        renderError(lapsed, "json", "behavior", {
          commandLanded,
          workflowCommand: true,
        })
      ),
    );
    assertEquals(json.code, LEASE_LAPSED_CODE);
    assertEquals("hint" in json, false, `commandLanded ${commandLanded}`);
  }
});

Deno.test("renderError: a lease-lost refusal is a coded user error with no stack, and its hint fits what landed and the command", () => {
  const json = JSON.parse(
    captureStderr(() =>
      renderError(leaseLost(), "json", "behavior", { commandLanded: false })
    ),
  );
  assertEquals(json.code, COMMIT_LEASE_LOST_CODE);
  assertEquals("stack" in json, false);
  assertStringIncludes(
    json.hint,
    "Nothing this command changed in the datastore was committed",
  );

  const workflow = JSON.parse(
    captureStderr(() =>
      renderError(leaseLost(), "json", "behavior", {
        commandLanded: true,
        workflowCommand: true,
      })
    ),
  );
  assertStringIncludes(workflow.hint, "swamp workflow resume");

  const method = JSON.parse(
    captureStderr(() =>
      renderError(leaseLost(), "json", "behavior", { commandLanded: true })
    ),
  );
  assertStringIncludes(method.hint, "check the behavior's data");

  const log = captureStderr(() =>
    renderError(leaseLost(), "log", "behavior", { commandLanded: false })
  );
  assertStringIncludes(log, "Error:");
  assertEquals(log.includes("    at "), false);
});

Deno.test("renderError: a lease-lost refusal the outbox could not discard keeps its may-land code and words", () => {
  const mayLand = new MayLandLaterError(leaseLost(), new Error("disk full"));
  const json = JSON.parse(
    captureStderr(() =>
      renderError(mayLand, "json", "behavior", { commandLanded: true })
    ),
  );
  assertEquals(json.code, "datastore_v3_commit_may_land");
  assertEquals(exitCodeForError(mayLand, { commandLanded: false }), 1);
});

Deno.test("exitCodeForError: an unreachable serve, commit or storage, a refused catch-up and a non-leader exit 1 once something of the command landed, and keep 75 otherwise", () => {
  for (
    const code of [
      "datastore_v3_commit_unreachable",
      "datastore_v3_serve_unreachable",
      "datastore_v3_storage_unreachable",
      "datastore_v3_catch_up_unreachable",
      "serve_not_leader",
    ]
  ) {
    const error = new UserError("unreachable", code);
    assertEquals(exitCodeForError(error, { commandLanded: true }), 1, code);
    assertEquals(exitCodeForError(error, { commandLanded: false }), 75, code);
    assertEquals(exitCodeForError(error), 75, code);
    assertEquals(
      exitCodeForError(error, {
        commandLanded: true,
        commandMayHaveLanded: true,
      }),
      1,
      code,
    );
    assertEquals(
      renderedJson(error, { commandLanded: true, commandMayHaveLanded: true })
        .code,
      "datastore_v3_commit_may_land",
      code,
    );
  }
});

for (
  const [label, wrap] of [
    ["raw", (refusal: Error) => refusal],
    [
      "wrapped in a direct append's failure",
      (refusal: Error) => new AppendUnrecordedError(refusal, true),
    ],
  ] as const
) {
  Deno.test(`renderError: a run record refused for its initiator, ${label}, is shown under its own code with the upgrade advice`, () => {
    const refusal = Object.assign(
      new Error(
        "run.create of workflow-runs/w/workflow-run-r.yaml: its initiator is not user:m1; upgrade your swamp CLI",
      ),
      { code: "forbidden", reason: "run-initiator-mismatch" },
    );
    const stderrLogs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => stderrLogs.push(args.join(" "));
    try {
      renderError(wrap(refusal), "json");
    } finally {
      console.error = originalError;
    }
    const parsed = JSON.parse(stderrLogs[0]);
    assertEquals(parsed.code, "run_initiator_mismatch");
    assertStringIncludes(parsed.error, "upgrade");
    assertEquals(parsed.stack, undefined);
  });
}

Deno.test("buildErrorJson: a refused partition carries a stable code and each refusal's reason and message (swamp-club#4567, swamp-club#4578)", () => {
  const partition = partitionOf({
    kind: "model",
    type: ModelType.create("workflow"),
    id: "5d0f3a62-8c1e-4b7a-9e2d-3f4a5b6c7d8e",
  });
  const json = buildErrorJson(
    new PartitionsRefusedError([{
      partition,
      reason: "version-live",
      message: "Data report-swamp-workflow-summary version 3 is already " +
        "live; only an append re-records it",
      versions: [],
    }], []),
  );
  assertEquals(json.code, "datastore_v3_partitions_refused");
  assertEquals(json.refusals, [{
    partition: partition.toString(),
    reason: "version-live",
    message: "Data report-swamp-workflow-summary version 3 is already " +
      "live; only an append re-records it",
  }]);
});

function renderedJson(
  error: unknown,
  context: Parameters<typeof renderError>[3],
): Record<string, unknown> {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    renderError(error, "json", "behavior", context);
  } finally {
    console.error = originalError;
  }
  return JSON.parse(logs.join("\n"));
}

function outageErrors(): Error[] {
  const unreachable = new ServeUnreachableError(
    "http://serve.test",
    "maybe",
    new Error("Serve did not start its reply"),
  );
  return [
    unreachable,
    new ServeLeaseLapsedRequestError(
      "http://serve.test",
      "maybe",
      new ServeLeaseLapsedLatch("data/x/y/.lock"),
      { route: "commits", bodyBytes: 0 },
    ),
    new CommitUnreachableError(unreachable),
    new ServeNotLeaderError(undefined, false, true),
    new ServeNotLeaderError(undefined),
    // a workflow failure carrying the outage's code
    userErrorFromSwampError({
      code: "workflow_execution_failed",
      message: "Workflow execution failed: cut off",
      cause: new AppendUnrecordedError(unreachable, false),
    }),
  ];
}

Deno.test("exitCodeForError: an outage ending a command whose change may have landed exits 1 and is reported as may-land, ahead of the lapsed-request check", () => {
  const context = {
    commandLanded: true,
    commandMayHaveLanded: true,
    workflowCommand: true,
  };
  for (const error of outageErrors()) {
    assertEquals(exitCodeForError(error, context), 1, error.message);
    const json = renderedJson(error, context);
    assertEquals(json.code, "datastore_v3_commit_may_land", error.message);
    assertStringIncludes(
      String(json.error),
      "The outcome of this command's last change is unknown",
    );
    assertEquals("hint" in json, false, error.message);
  }
});

Deno.test("exitCodeForError: the may-land relabel is worded apart from MayLandLaterError", () => {
  const json = renderedJson(outageErrors()[0], {
    commandLanded: true,
    commandMayHaveLanded: true,
  });
  const mayLandLater = buildErrorJson(
    new MayLandLaterError(new Error("cut off"), new Error("disk full")),
  );
  assertEquals(json.code, mayLandLater.code);
  assertEquals(
    String(json.error).includes("could not record that this change"),
    false,
  );
  assertStringIncludes(String(json.error), "stays committed");
});

Deno.test("exitCodeForError: with nothing that may have landed, an outage keeps its code and today's exit", () => {
  const [unreachable, lapsed, commit, notLeaderInFlight, notLeader, wrapped] =
    outageErrors();
  for (const landed of [false, true]) {
    const context = { commandLanded: landed, commandMayHaveLanded: false };
    const expected = landed ? 1 : 75;
    assertEquals(exitCodeForError(unreachable, context), expected);
    assertEquals(exitCodeForError(lapsed, context), expected);
    assertEquals(exitCodeForError(commit, context), expected);
    assertEquals(exitCodeForError(wrapped, context), expected);
    // a refusal in flight with nothing that may have landed follows the
    // landed rule, as a refusal not in flight does
    assertEquals(exitCodeForError(notLeaderInFlight, context), expected);
    assertEquals(exitCodeForError(notLeader, context), expected);
    assertEquals(
      renderedJson(unreachable, context).code,
      "datastore_v3_serve_unreachable",
    );
    assertEquals(
      renderedJson(wrapped, context).code,
      "datastore_v3_serve_unreachable",
    );
  }
});

Deno.test("exitCodeForError: a lease-lost refusal keeps its code and hint when a change may have landed", () => {
  const context = {
    commandLanded: true,
    commandMayHaveLanded: true,
    workflowCommand: true,
  };
  const step = new CommitLeaseLostError("Serve refused this step's writes");
  assertEquals(exitCodeForError(step, context), 1);
  const json = renderedJson(step, context);
  assertEquals(json.code, COMMIT_LEASE_LOST_CODE);
  assertStringIncludes(String(json.hint), "swamp workflow resume");
  const refused = new CommitUnreachableError(leaseLost());
  assertEquals(renderedJson(refused, context).code, COMMIT_LEASE_LOST_CODE);
});

Deno.test("exitCodeForError: an error that is not an outage is never relabelled", () => {
  const context = { commandLanded: true, commandMayHaveLanded: true };
  const failed = new UserError("the method failed", "method_execution_failed");
  assertEquals(exitCodeForError(failed, context), 1);
  assertEquals(renderedJson(failed, context).code, "method_execution_failed");
});

Deno.test("exitCodeForError: storage cut off after a change that may have landed is reported as may-land", () => {
  const context = { commandLanded: true, commandMayHaveLanded: true };
  const down = new V3StorageUnreachableError("/store", new Error("down"));
  assertEquals(exitCodeForError(down, context), 1);
  assertEquals(
    renderedJson(down, context).code,
    "datastore_v3_commit_may_land",
  );
  assertEquals(
    exitCodeForError(down, {
      commandLanded: false,
      commandMayHaveLanded: false,
    }),
    75,
  );
});

Deno.test("buildErrorJson: a may-land error from a request in flight keeps inFlight: true", () => {
  const context = { commandLanded: true, commandMayHaveLanded: true };
  const [unreachable, lapsed, , notLeaderInFlight] = outageErrors();
  for (const error of [unreachable, lapsed, notLeaderInFlight]) {
    const json = renderedJson(error, context);
    assertEquals(json.code, "datastore_v3_commit_may_land", error.message);
    assertEquals(json.inFlight, true, error.message);
  }
  const flagged = Object.assign(
    new UserError("refused in flight", "datastore_v3_commit_may_land"),
    { inFlight: true },
  );
  assertEquals(buildErrorJson(flagged).inFlight, true);
  const wrapped = new UserError(
    "refused in flight",
    "datastore_v3_commit_may_land",
  );
  wrapped.cause = new ServeNotLeaderError(undefined, false, true);
  assertEquals(buildErrorJson(wrapped).inFlight, true);
});

Deno.test("buildErrorJson: a may-land error from nothing in flight carries no inFlight", () => {
  const never = new ServeUnreachableError(
    "http://serve.test",
    "never",
    new Error("connection refused"),
  );
  const json = renderedJson(never, {
    commandLanded: true,
    commandMayHaveLanded: true,
  });
  assertEquals(json.code, "datastore_v3_commit_may_land");
  assertEquals("inFlight" in json, false);
  assertEquals(
    "inFlight" in
      buildErrorJson(renderedError(new ServeNotLeaderError(undefined))),
    false,
  );
});

function renderedError(cause: Error): Error {
  const error = new UserError("may land", "datastore_v3_commit_may_land");
  error.cause = cause;
  return error;
}

Deno.test("exitCodeForError: a not-leader reply marked inFlight exits 1, since the forwarded request may have run", () => {
  const reply = (details: unknown) =>
    Object.assign(new UserError("refused", "serve_not_leader"), { details });
  for (const landed of [false, true, undefined]) {
    const context = { commandLanded: landed, commandMayHaveLanded: false };
    assertEquals(exitCodeForError(reply({ inFlight: true }), context), 1);
    // refused before it was taken: still safe to retry
    assertEquals(
      exitCodeForError(reply({ leader: undefined }), context),
      landed === true ? 1 : 75,
    );
    assertEquals(
      exitCodeForError(reply(undefined), context),
      landed === true ? 1 : 75,
    );
    assertEquals(
      exitCodeForError(reply({ inFlight: "true" }), context),
      landed === true ? 1 : 75,
    );
  }
});

function sqliteError(message: string, errcode: number): Error {
  return Object.assign(new Error(message), {
    code: "ERR_SQLITE_ERROR",
    errcode,
  });
}

Deno.test("renderError: a SQLite busy wait that ran out is a coded, retryable refusal, even under a wrapping error", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    const busy = sqliteError("database is locked", 5);
    renderError(
      new Error("opening the checkout failed", { cause: busy }),
      "json",
    );
    const json = JSON.parse(logs[0]);
    assertEquals(json.code, "datastore_v3_database_busy");
    assertEquals(json.stack, undefined);
    assertStringIncludes(json.error, "run the command again");
  } finally {
    console.error = originalError;
  }
});

Deno.test("exitCodeForError: a SQLite busy wait exits 75 when nothing of the command landed, 1 when something did, and other SQLite errors are left alone", () => {
  const busy = sqliteError("database is locked", 5);
  assertEquals(exitCodeForError(busy), 75);
  assertEquals(exitCodeForError(busy, { commandLanded: false }), 75);
  assertEquals(exitCodeForError(busy, { commandLanded: true }), 1);
  // extended result code SQLITE_BUSY_SNAPSHOT (517) is still busy
  assertEquals(exitCodeForError(sqliteError("busy", 517)), 75);
  assertEquals(exitCodeForError(sqliteError("disk I/O error", 10)), 1);
});

Deno.test("exitCodeForError and renderError: an error with its own meaning keeps it over a SQLite busy cause, and a command that may have landed exits 1", () => {
  const busy = sqliteError("database is locked", 5);
  const mayLand = new MayLandLaterError(busy, new Error("outbox"));
  assertEquals(exitCodeForError(mayLand), 1);
  assertEquals(exitCodeForError(busy, { commandMayHaveLanded: true }), 1);
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    renderError(mayLand, "json");
    const json = JSON.parse(logs[0]);
    assertNotEquals(json.code, "datastore_v3_database_busy");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: a SQLite busy wait in a command that may have landed is told as an unknown outcome, not as a retry", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    renderError(sqliteError("database is locked", 5), "json", "behavior", {
      commandMayHaveLanded: true,
    });
    const json = JSON.parse(logs[0]);
    assertEquals(json.code, COMMIT_MAY_LAND_CODE);
    assertStringIncludes(json.error, "unknown");
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: escapes control characters in a UserError message and keeps its line breaks", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  const hostile = "refused by serve\x1b]0;owned\x07\r\nline two \x1b[2J\x9b";
  try {
    renderError(new UserError(hostile));
    const out = stripAnsiCode(logs.join("\n"));
    assertStringIncludes(
      out,
      "refused by serve\\x1b]0;owned\\x07\nline two \\x1b[2J\\x9b",
    );
    assertEquals(hasControlCharacter(out.replaceAll("\n", "")), false);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: json mode keeps a UserError message exactly as given", () => {
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  const hostile = "refused\x1b[2J\x9b";
  try {
    renderError(new UserError(hostile), "json");
    assertEquals(JSON.parse(logs.join("\n")).error, hostile);
  } finally {
    console.error = originalError;
  }
});

Deno.test("renderError: a refused extension install in json mode lists each refusal", () => {
  const json = renderedJson(
    new ExtensionInstallRefusedError([{
      name: "@acme/helpers",
      version: "2026.11.22.1",
      collective: "acme",
      requiredBy: "@swamp/aws",
      reason: "untrusted-collective",
    }]),
    undefined,
  );
  assertEquals(json.code, "extension_install_refused");
  assertEquals(json.refused, [{
    name: "@acme/helpers",
    version: "2026.11.22.1",
    collective: "acme",
    requiredBy: "@swamp/aws",
    reason: "untrusted-collective",
  }]);
  assertEquals(json.partial, false);
});
