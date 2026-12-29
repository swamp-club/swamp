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

import { z } from "zod";
import { ModelType } from "../../model_type.ts";
import {
  type DataHandle,
  type DataSpliceArgs,
  type DataWriter,
  defineModel,
  type MethodContext,
  type MethodResult,
  type ModelDefinition,
  type SecretDestinationArgs,
} from "../../model.ts";
import { UserError } from "../../../errors.ts";
import type { SecretBagRegistry } from "../../../vaults/secret_bag_registry.ts";
import { secretOccurrencesOf } from "../../../vaults/secret_occurrences.ts";
import { coerceMethodArgs } from "../../zod_type_coercion.ts";
import { SecretDestinationRefusedError } from "../../secret_destinations.ts";
import {
  executeProcess,
  STDOUT_SPOOL_PAST_BYTES,
  stdoutSpoolDir,
} from "../../../../infrastructure/process/process_executor.ts";
import {
  isLongTextSource,
  type LongTextSource,
  readLongText,
  streamsLongText,
} from "../../long_text_source.ts";
import { withSpan } from "../../../../infrastructure/tracing/mod.ts";
import {
  createSafeMethodEnv,
  NESTED_SWAMP_ENV_VARS,
} from "../../../remote/environment_snapshot.ts";
import { processLockHolderMarker } from "../../../datastore/lock_holder_marker.ts";
import { traceHeadersToEnv } from "../../execution_envelope.ts";
import { selectShellStrategy } from "./shell_strategy.ts";
import {
  NESTED_GATE_PASS_ENV,
  nestedGatePassSecrets,
} from "../../../auth/nested_gate_pass.ts";
import { OutputMask } from "../../../secrets/output_mask.ts";
import { SecretRedactor } from "../../../secrets/secret_redactor.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  ContentRefError,
  digestStream,
  formatStoredLog,
  serializeContentRef,
} from "../../../data/log_content_ref.ts";
import {
  ContentRefNotStampedError,
  referencedChecksum,
  SENSITIVE_FIELDS_TAG,
  STAMP_CONTENT_REF,
  stampsContentRef,
} from "../../data_writer.ts";
import {
  placeShellData,
  shellDialectFor,
} from "../../../vaults/shell_data_placement.ts";

const shellStrategy = selectShellStrategy();

export const ShellInputAttributesSchema = z.object({
  run: z.string().min(1).meta({ foreignTemplate: true }).describe(
    "The shell command to execute",
  ),
  // a path destination: a secret never becomes a working directory
  workingDir: z.string().meta({ secrets: "refuse" }).optional().describe(
    "Working directory for command execution",
  ),
  timeout: z.number().int().positive().optional().describe(
    "Timeout in milliseconds",
  ),
  env: z.record(z.string(), z.string()).optional().describe(
    "Environment variables",
  ),
  ignoreExitCode: z.boolean().optional().describe(
    "If true, non-zero exit codes will not cause the method to throw",
  ),
});

export type ShellInputAttributes = z.infer<typeof ShellInputAttributesSchema>;

/**
 * stdout and stderr live in log artifacts but stay here for compatibility with
 * existing outputs and structured access
 */
export const ShellDataAttributesSchema = z.object({
  exitCode: z.number().int().describe("Exit code of the command"),
  executedAt: z.string().datetime().describe(
    "Timestamp when execution completed",
  ),
  command: z.string().describe("The command that was executed"),
  durationMs: z.number().int().nonnegative().optional().describe(
    "Execution duration in milliseconds",
  ),
  stdout: z.string().optional().describe("Standard output from the command"),
  stderr: z.string().optional().describe("Standard error from the command"),
});

export type ShellDataAttributes = z.infer<typeof ShellDataAttributesSchema>;

export const SHELL_MODEL_TYPE = ModelType.create("command/shell");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null);
}

/**
 * refuses a secret in an env variable name, and a data-origin secret where no
 * env reference can expand (quoted here-doc delimiter, PowerShell single
 * quotes); runs before any secret loads
 */
export function refuseShellSecretDestinations(
  { arguments: args, secrets }: SecretDestinationArgs,
): void {
  const env = isPlainObject(args.env) ? args.env : undefined;
  const envKeys = env ? Object.keys(env) : [];
  for (const key of envKeys) {
    const [occurrence] = secrets.occurrencesIn(key);
    if (occurrence) {
      throw new SecretDestinationRefusedError(
        "an environment variable name",
        occurrence.reference,
        occurrence.location,
        "a secret can be an environment variable's value, never its name",
      );
    }
  }
  const run = args.run;
  if (typeof run !== "string") return;
  // The same plan executeCommand fills after the load: both read the
  // authored env keys from the arguments as written, and expression
  // evaluation never changes an object key, so the two agree.
  const plan = shellStrategy.planSecrets(run, envKeys, secrets.originOf);
  const refused = plan.refused[0];
  if (refused === undefined) return;
  const occurrence = secrets.occurrencesIn(run).find((o) =>
    o.start === refused.start
  );
  throw new SecretDestinationRefusedError(
    `the shell command inside ${refused.where}`,
    occurrence?.reference,
    occurrence?.location,
    "no environment variable reference expands there, so the value would " +
      `be pasted into the command line; ${refused.fix}`,
  );
}

export const SHELL_DATA_PLACEMENT_REFUSED = "shell_data_placement_refused";

const DATA_IN_RUN_WORKAROUND =
  "To split a value into words or run it as code, pass it in the env " +
  "argument and reference the variable in run (POSIX: an unquoted $NAME " +
  "splits it, eval runs it; PowerShell: $env:NAME)";

/**
 * data text in run reaches the shell as one literal word through a generated
 * __SWAMP_IN_<n> env variable, never as syntax; a data range with no expanding
 * reference, an all-data run or an unknown shell is refused
 */
export function placeShellDataSplices(
  { arguments: args, dataRangesOf, platform }: DataSpliceArgs,
): Record<string, unknown> {
  const run = args.run;
  if (typeof run !== "string") return {};
  const ranges = dataRangesOf("run");
  if (ranges.length === 0) return {};
  const dialect = shellDialectFor(platform);
  if (dialect === undefined) {
    throw new UserError(
      `Refused to run the command: it holds text from data, and swamp does ` +
        `not know the shell of platform '${platform}' to pass it safely ` +
        `(${SHELL_DATA_PLACEMENT_REFUSED})`,
      SHELL_DATA_PLACEMENT_REFUSED,
    );
  }
  const env = isPlainObject(args.env)
    ? args.env
    : coerceMethodArgs({ env: args.env }, ShellInputAttributesSchema).env;
  if (env !== undefined && !isPlainObject(env)) {
    // Argument validation refuses this env too; refused here first so the
    // generated names never replace it.
    throw new UserError(
      `Refused to run the command: env is not an object of variables, so ` +
        `the text from data in run has nowhere to go ` +
        `(${SHELL_DATA_PLACEMENT_REFUSED})`,
      SHELL_DATA_PLACEMENT_REFUSED,
    );
  }
  const authoredEnv = env ?? {};
  const placed = placeShellData(
    run,
    ranges,
    Object.keys(authoredEnv),
    dialect,
  );
  if (Object.keys(placed.env).length === 0 && !placed.refused) return {};
  if (placed.wholeCommandIsData) {
    throw new UserError(
      `Refused to run the command: run is entirely text from data, which ` +
        `swamp passes as one literal word, so it could only name a program. ` +
        `${DATA_IN_RUN_WORKAROUND} (${SHELL_DATA_PLACEMENT_REFUSED})`,
      SHELL_DATA_PLACEMENT_REFUSED,
    );
  }
  if (placed.refused) {
    throw new UserError(
      `Refused to run the command: text from data sits inside ` +
        `${placed.refused.where}, where ${placed.refused.why}; ` +
        `${placed.refused.fix}. ${DATA_IN_RUN_WORKAROUND} ` +
        `(${SHELL_DATA_PLACEMENT_REFUSED})`,
      SHELL_DATA_PLACEMENT_REFUSED,
    );
  }
  return { run: placed.command, env: { ...authoredEnv, ...placed.env } };
}

export const SHELL_ENVIRONMENT_VALUE_REFUSED =
  "shell_environment_value_refused";

/**
 * the message names the variable, or the vault and key for a generated name,
 * never the value; depends on loaded values so it runs after the load, unlike
 * the destination refusals
 */
function assertNoNulInEnvironment(
  env: Record<string, string>,
  envNames: ReadonlyMap<string, string>,
  registry: SecretBagRegistry,
): void {
  const generated = new Map(
    [...envNames].map(([sentinel, name]) => [name, sentinel]),
  );
  for (const [name, value] of Object.entries(env)) {
    if (!value.includes("\u0000")) continue;
    const sentinel = generated.get(name);
    const entry = sentinel === undefined
      ? undefined
      : registry.issuedEntryOf(sentinel);
    const what = entry
      ? `the secret '${entry.reference.key}' in vault '${entry.reference.vaultName}'`
      : `the environment variable '${name}'`;
    // The code is in the text too: the in-process executor reports a
    // method's error by its message.
    throw new UserError(
      `Refused to launch the command: ${what} holds a NUL character, which ` +
        `no process environment can carry (${SHELL_ENVIRONMENT_VALUE_REFUSED})`,
      SHELL_ENVIRONMENT_VALUE_REFUSED,
    );
  }
}

/**
 * a command prints what it is given, so what this one stores masks every vault
 * value it was given, marked or not; scoped to this execution, as another
 * step's output may hold the same text as plain data
 */
function secretsPlacedIn(
  args: ShellInputAttributes,
  context: MethodContext,
): SecretRedactor {
  const placed = new SecretRedactor();
  if (!context.redactor) return placed;
  const { run, env } = context.unresolvedMethodArgs ?? {};
  for (const value of context.vaultSecrets?.valuesIn([run, env]) ?? []) {
    placed.addSecret(value);
  }
  // a calling behavior passes values, not references to them
  if (context.calledBy !== undefined) {
    for (const text of [args.run, ...Object.values(args.env ?? {})]) {
      for (const value of context.redactor.shownSecretsIn(text)) {
        placed.addSecret(value);
      }
    }
  }
  return placed;
}

async function executeCommand(
  args: ShellInputAttributes,
  context: MethodContext,
): Promise<MethodResult> {
  let stdout: string | LongTextSource = "";
  let spool: AsyncDisposable | undefined;
  let stderr = "";
  let exitCode = 0;
  let durationMs = 0;
  let stoppedByCancel = false;

  let shellEnv = args.env ?? {};
  // the step still gets the pass, for a swamp it starts, but nothing it prints
  // may record it
  const passValue = shellEnv[NESTED_GATE_PASS_ENV] ??
    Deno.env.get(NESTED_GATE_PASS_ENV);
  const outputMask = passValue === undefined
    ? undefined
    : OutputMask.of(nestedGatePassSecrets(passValue));
  const placed = secretsPlacedIn(args, context);
  const masksStored = () =>
    placed.hasStoredSecrets || context.redactor?.hasStoredSecrets === true;
  const redact = (text: string) => {
    const redacted = context.redactor && masksStored()
      ? context.redactor.redactStored(text, placed)
      : text;
    return outputMask ? outputMask.mask(redacted) : redacted;
  };

  // sentinels become env var references and raw values go via the process
  // environment, so the shell never parses secret content; done before the lock
  // hand-off so a refusal writes no result
  let shellCommand = args.run;
  let envNames: ReadonlyMap<string, string> = new Map();
  const secretBag = context.vaultSecrets;
  if (secretBag?.resolvesAny && context.unresolvedMethodArgs) {
    const unresolvedRun = context.unresolvedMethodArgs.run;
    if (typeof unresolvedRun === "string") {
      // The method boundary applies this policy before the load; a typed
      // caller that reaches the method another way meets it here, so the
      // command line is safe however the shell is reached.
      {
        // The authored env, with its sentinels, read as validation reads it;
        // `args.env` already holds the values.
        const authored = coerceMethodArgs(
          { env: context.unresolvedMethodArgs.env },
          ShellInputAttributesSchema,
        );
        refuseShellSecretDestinations({
          arguments: {
            run: unresolvedRun,
            env: authored.env ?? args.env ?? {},
          },
          secrets: secretOccurrencesOf(secretBag.registry),
        });
      }
      const resolved = shellStrategy.resolveSecrets(
        unresolvedRun,
        secretBag,
        Object.keys(shellEnv),
      );
      if (resolved.singleQuoted.length > 0) {
        context.onEvent?.({
          type: "vault_single_quote_warning",
          message:
            "Vault secret expression inside single quotes will not be expanded by the shell — use double quotes instead",
        });
      }
      if (resolved.dataInCommandLine) {
        context.onEvent?.({
          type: "sensitive_value_in_command_line",
          message:
            "Sensitive data value inside a quoted here-document or a single-quoted PowerShell string is passed on the command line — use an unquoted here-document delimiter or double quotes instead",
        });
      }
      shellCommand = resolved.command;
      shellEnv = { ...shellEnv, ...resolved.env };
      envNames = resolved.envNames;
    }
  }
  if (secretBag) {
    assertNoNulInEnvironment(shellEnv, envNames, secretBag.registry);
  }

  // The command is lent the locks held for this run. Begun outside the try
  // below, which turns a thrown error into a result that is still written.
  const lockHandOff = await withSpan(
    "swamp.method.lock_hand_off",
    {},
    () => processLockHolderMarker.beginChildHandOff(),
  );

  // redaction needs the whole string, and only the in-process writer stores a
  // spool; a remote worker's or a wrapped writeResource never carries the mark
  const spoolStdout = !masksStored() &&
      streamsLongText(context.writeResource)
    ? {
      dir: stdoutSpoolDir(context.repoDir),
      pastBytes: STDOUT_SPOOL_PAST_BYTES,
    }
    : undefined;

  try {
    const invocation = shellStrategy.buildInvocation(shellCommand);
    // This execution's own trace context and held locks override whatever
    // the shared process env holds; explicit user env still wins over both.
    const processEnv = {
      ...createSafeMethodEnv(Deno.env.toObject(), NESTED_SWAMP_ENV_VARS),
      ...lockHandOff.lent,
      ...traceHeadersToEnv(context.traceHeaders),
      ...shellEnv,
    };
    const result = await withSpan(
      "swamp.method.process",
      {},
      () =>
        executeProcess({
          command: invocation.command,
          args: invocation.args,
          cwd: args.workingDir,
          env: processEnv,
          clearEnv: true,
          timeoutMs: args.timeout,
          signal: context.signal,
          logger: context.logger,
          redactor: context.redactor,
          outputMask,
          terminateProcessTree: true,
          normalizeCrlf: shellStrategy.normalizesCrlfOutput,
          spoolStdout,
        }),
    );

    spool = result.stdoutSpool;
    // a secret registered while the command ran is redacted from the whole string
    stdout = result.stdoutSpool === undefined
      ? redact(result.stdout)
      : masksStored() || result.stdoutSpoolNeedsMask
      ? redact(readLongText(result.stdoutSpool))
      : result.stdoutSpool;
    stderr = redact(result.stderr);
    exitCode = result.exitCode;
    durationMs = result.durationMs;
  } catch (error) {
    const rawError = error instanceof Error ? error.message : String(error);
    stderr = redact(rawError);
    exitCode = -1;
    stoppedByCancel = context.signal.aborted;
  }

  try {
    return await writeOutputs(
      args,
      context,
      { exitCode, durationMs, stdout, stderr, stoppedByCancel },
      lockHandOff,
      redact,
      masksStored,
    );
  } finally {
    await spool?.[Symbol.asyncDispose]();
  }
}

async function writeOutputs(
  args: ShellInputAttributes,
  context: MethodContext,
  outcome: {
    exitCode: number;
    durationMs: number;
    stdout: string | LongTextSource;
    stderr: string;
    stoppedByCancel: boolean;
  },
  lockHandOff: { end(signal?: AbortSignal): Promise<void> },
  redact: (text: string) => string,
  masksStored: () => boolean,
): Promise<MethodResult> {
  const { exitCode, durationMs, stdout, stderr, stoppedByCancel } = outcome;
  // take the locks back before writing under them; a cancel-stopped command
  // does not wait for work still under them, one that finished first does, so a
  // later cancel keeps its output
  await withSpan(
    "swamp.method.lock_hand_back",
    {},
    () => lockHandOff.end(stoppedByCancel ? context.signal : undefined),
  );

  // persisted before the exit code is judged: the output is the only account of
  // what the command did, and a failed command is the one whose account is
  // worth having
  const resultAttributes = {
    exitCode,
    executedAt: new Date().toISOString(),
    command: redact(args.run),
    durationMs,
    stdout,
    stderr,
  };

  const resultHandle = await context.writeResource!(
    "result",
    "result",
    resultAttributes,
  );

  const logWriter = context.createFileWriter!("log", "log");
  // the writer redacts the result's JSON text again, so its stdout can differ
  const storedLog = masksStored() ? undefined : await referencingLog(
    context,
    resultHandle,
    logWriter,
    stdout,
    stderr,
  );
  const logHandle = storedLog === undefined
    ? await logWriter.writeStream(outputLogStream(stdout, stderr))
    : await writeReferencingLog(context, logWriter, storedLog, stdout, stderr);

  if (exitCode !== 0 && !args.ignoreExitCode) {
    // the handles ride on the error; the execution service turns them into data
    // artifacts on the failed step so swamp data get reaches its output
    const failure = new Error(`Command exited with code ${exitCode}`) as
      & Error
      & {
        dataHandles?: DataHandle[];
      };
    failure.dataHandles = [resultHandle, logHandle];
    throw failure;
  }

  return { dataHandles: [resultHandle, logHandle] };
}

/** stdout at or below this many UTF-8 bytes stays inline in the log */
export const STORED_LOG_PAST_BYTES = 64 * 1024;

/**
 * the stored log pointing at the result's stdout, with the writer stamped;
 * undefined writes the whole log, as a writer that cannot stamp, a result
 * without a checksum or a sensitive result could never be resolved
 */
async function referencingLog(
  context: MethodContext,
  result: DataHandle,
  writer: DataWriter,
  stdout: string | LongTextSource,
  stderr: string,
): Promise<Uint8Array | undefined> {
  if (!stampsContentRef(writer)) return undefined;
  if (Object.hasOwn(result.tags, SENSITIVE_FIELDS_TAG)) return undefined;
  if (!utf8LengthExceeds(stdout, STORED_LOG_PAST_BYTES)) return undefined;
  const sha256 = await referencedChecksum(
    context.dataRepository,
    context.modelType,
    context.modelId,
    result,
  );
  if (sha256 === undefined) return undefined;
  const logical = await digestStream(outputLogStream(stdout, stderr));
  const ref: ContentRef = {
    kind: CONTENT_REF_KIND_SHELL_STDOUT,
    modelType: context.modelType.normalized,
    modelId: context.modelId,
    dataId: result.dataId,
    name: result.name,
    version: result.version,
    sha256,
    logicalSize: logical.size,
    logicalSha256: logical.sha256,
  };
  let stored: Uint8Array;
  try {
    stored = formatStoredLog(ref, stderr, context.definition.name);
  } catch (error) {
    if (error instanceof ContentRefError) return undefined;
    throw error;
  }
  writer[STAMP_CONTENT_REF](serializeContentRef(ref));
  return stored;
}

/** a store that took the open without the reference gets the whole inline log */
async function writeReferencingLog(
  context: MethodContext,
  writer: DataWriter,
  storedLog: Uint8Array,
  stdout: string | LongTextSource,
  stderr: string,
): Promise<DataHandle> {
  try {
    return await writer.writeAll(storedLog);
  } catch (error) {
    if (!(error instanceof ContentRefNotStampedError)) throw error;
    return await context.createFileWriter!("log", "log").writeStream(
      outputLogStream(stdout, stderr),
    );
  }
}

/** counts encoded bytes up to the limit, never encoding the text */
function utf8LengthExceeds(
  text: string | LongTextSource,
  limit: number,
): boolean {
  if (isLongTextSource(text)) return text.byteLength > limit;
  // every UTF-16 unit encodes to at least one byte
  if (text.length > limit) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (
      isHighSurrogate(unit) && i + 1 < text.length &&
      isLowSurrogate(text.charCodeAt(i + 1))
    ) {
      bytes += 4;
      i++;
    } else bytes += 3;
    if (bytes > limit) return true;
  }
  return false;
}

/** UTF-16 units encoded at a time, so the log never holds a second whole copy of the output */
export const OUTPUT_LOG_SLICE_UNITS = 1024 * 1024;

/**
 * the bytes of `[stdout]\n<stdout>\n[stderr]\n<stderr>`, an empty stream
 * leaving its section out, one slice at a time
 */
export function outputLogStream(
  stdout: string | LongTextSource,
  stderr: string,
  sliceUnits: number = OUTPUT_LOG_SLICE_UNITS,
): ReadableStream<Uint8Array> {
  const sections: (string | LongTextSource)[] = [];
  const stdoutUnits = isLongTextSource(stdout) ? stdout.units : stdout.length;
  if (stdoutUnits > 0) sections.push("[stdout]\n", stdout);
  if (stderr) {
    sections.push(sections.length > 0 ? "\n[stderr]\n" : "[stderr]\n", stderr);
  }
  // two units, so a slice ending on a high surrogate still moves forward
  const units = Math.max(2, sliceUnits);
  const encoder = new TextEncoder();
  const slices = (function* (): Generator<string> {
    for (const section of sections) {
      yield* isLongTextSource(section)
        ? section.textSlices(units)
        : slicesOf(section, units);
    }
  })();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = slices.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  });
}

function* slicesOf(text: string, units: number): Generator<string> {
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + units);
    // a pair split across slices would encode as two U+FFFD
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end--;
    yield text.slice(offset, end);
    offset = end;
  }
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

export const SHELL_LOG_VERSION_LIMIT = 10;

/**
 * a released swamp's GC has no pin, so the result keeps more versions than the
 * log and such a GC reaches a referenced result only after its log
 */
export const SHELL_RESULT_VERSION_LIMIT = SHELL_LOG_VERSION_LIMIT + 5;

export const shellModel: ModelDefinition = defineModel({
  type: SHELL_MODEL_TYPE,
  version: "2026.02.09.1",
  resources: {
    "result": {
      description:
        "Shell command execution result (exit code, timing, command)",
      schema: ShellDataAttributesSchema,
      lifetime: "infinite",
      garbageCollection: SHELL_RESULT_VERSION_LIMIT,
    },
  },
  files: {
    "log": {
      description: "Shell command output (stdout and stderr)",
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: SHELL_LOG_VERSION_LIMIT,
      streaming: true,
    },
  },
  methods: {
    execute: {
      description:
        "Execute the shell command and capture stdout, stderr, and exit code",
      arguments: ShellInputAttributesSchema,
      execute: executeCommand,
      refuseSecretDestinations: refuseShellSecretDestinations,
      placeDataSplices: placeShellDataSplices,
    },
  },
});
