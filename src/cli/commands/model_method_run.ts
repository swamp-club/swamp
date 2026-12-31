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

import { refuseRunOnlyArgs } from "../../domain/models/definition_approval.ts";
import { createDefinitionId } from "../../domain/definitions/definition.ts";
import { runAsLocalCaller } from "../local_caller_access.ts";
import { isGuidedFlowEnabled } from "../../domain/start/guided_flow_gate.ts";
import { showNextStepOnce } from "../next_step_hints.ts";
import { ServerVersionReplySchema } from "../../serve/reply_schemas.ts";
import {
  checkLastEvaluation,
  lastEvaluatedDefinition,
} from "../last_evaluated_trust.ts";
import { Command } from "@cliffy/command";
import { workflowStepLockHook } from "./workflow_run.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
  resolveTraceparent,
  resolveTracestate,
} from "../context.ts";
import {
  acquireModelLocks,
  acquirePublishLocksOrDefer,
  assertOfflineFirstRunAllowed,
  assertOfflineRunAllowed,
  cancelOnLeaseLost,
  catchUpDeferred,
  datastoreRootOf,
  isLockLapse,
  libSwampContextForRepo,
  type ModelLockResult,
  pullModelsUnlocked,
  requireInitializedRepoUnlocked,
  runUnderModelLocks,
  writesThroughServe,
} from "../repo_context.ts";
import {
  methodKindOf,
  methodRunLockMode,
} from "../../libswamp/models/method_run_lock_mode.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { UserError } from "../../domain/errors.ts";
import { messageFor } from "../../domain/behavior_wording.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { holdFromOutcome } from "../committed_output.ts";
import { noteInvocationModelType } from "../telemetry_integration.ts";
import { CommitUnreachableError } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  findDefinitionByIdOrName,
  findDefinitionByIdOrNameRecovering,
} from "../../domain/models/model_lookup.ts";
import { resolveDirectExecutionType } from "../direct_type_resolver.ts";
import { orphanedOwnersFinder } from "../../libswamp/models/orphaned_owners.ts";
import { unreadableDefinitionsLookup } from "../../libswamp/unreadable_definitions.ts";
import { resolveModelType } from "../../domain/extensions/extension_auto_resolver.ts";
import { getAutoResolver } from "../auto_resolver_context.ts";
import { DefaultMethodExecutionService } from "../../domain/models/method_execution_service.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { ExpressionEvaluationService } from "../../domain/expressions/expression_evaluation_service.ts";
import {
  getSwampLogger,
  runFileSink,
} from "../../infrastructure/logging/logger.ts";
import { isDatastoreAuthorizationError } from "../../infrastructure/persistence/sync_error_diagnostic.ts";
import type {
  ModelMethodRunView,
  UnpublishedVersionView,
} from "../../libswamp/models/model_method_run_view.ts";
import { GIT_SHA } from "../../infrastructure/runtime/build_info.ts";
import {
  assertNoDataInputOverlap,
  deepMerge,
  mergeInputArgs,
  parseDataInputs,
  parseInputs,
  parseStdinContent,
  withDataInputs,
} from "../input_parser.ts";
import { readStdin } from "../../infrastructure/io/stdin_reader.ts";
import { parseTags } from "../../libswamp/data/search.ts";
import { join } from "@std/path";
import {
  SWAMP_SUBDIRS,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { SecretRedactor } from "../../domain/secrets/mod.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import {
  definitionNameType,
  PREFERRED_SPELLING_EXAMPLE,
  recordDefiningModule,
  runTargetArgument,
} from "./command_syntax.ts";
import type { CommandSurface } from "../../presentation/command_surface.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  modelMethodRun,
  type ModelMethodRunDeps,
  type ModelMethodRunEvent,
} from "../../libswamp/models/run.ts";
import { createModelMethodRunRenderer } from "../../presentation/renderers/model_method_run.ts";
import {
  CA_CERT_DESCRIPTION,
  CA_CERT_FLAG,
  requestServerResponse,
  requireDefinitionTags,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  runModelMethodOverServer,
  TOKEN_FILE_DESCRIPTION,
} from "../remote_run.ts";
import { parseCreationTags } from "../creation_tag_options.ts";
import { dottedKeyPath } from "../../domain/models/data_field_extractor.ts";
import {
  SERVE_CAPABILITY_DATA_INPUTS,
  SERVE_CAPABILITY_LITERAL_INPUTS,
} from "../../serve/protocol.ts";
import { redactServerUrl } from "../../domain/auth/server_url.ts";
import { abortOnTimeout } from "../abort_on_timeout.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import { processDataWrites } from "../../domain/data/in_flight_data_writes.ts";
import {
  releaseRegisteredLocks,
  suppressSyncExitOnSignal,
} from "../../infrastructure/persistence/datastore_sync_coordinator.ts";
import { parseTimerDuration } from "../duration_parser.ts";
import { resolveCliInitiatedBy } from "../auth_context.ts";
import {
  DataVersionConflictError,
  isUnpublishedDataError,
  ModelLockLostError,
  type WrittenVersion,
} from "../../domain/datastore/datastore_sync_service.ts";
import { watchV3ServeFeeds } from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import {
  DEFAULT_STALE_TTL_MS,
  RunTrackerStore,
} from "../../infrastructure/persistence/run_tracker_store.ts";

// Cliffy's custom type system returns `unknown` for custom types like `model_name`,
// but we need to pass `options` to functions expecting specific types. Using `any`
// here is the pragmatic workaround for Cliffy's type inference limitations.
// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * the run's own category reaches only its log file unless --log is passed, and
 * the publish runs after the method has finished writing it.
 */
const publishLogger = getSwampLogger(["datastore", "lock"]);

/**
 * everything else about the command is identical: model method run and behavior
 * run are two spellings of one invocation.
 */
export interface RunCommandSyntax {
  readonly invocation: (model: string, method: string) => string;
  readonly directInvocation: (
    type: string,
    method: string,
    name: string,
  ) => string;
  readonly surface: CommandSurface;
  readonly preferred?: string;
}

export const BEHAVIOR_RUN_SYNTAX: RunCommandSyntax = {
  invocation: (model, method) => `swamp behavior run ${model} ${method}`,
  directInvocation: (type, method, name) =>
    `swamp behavior run ${type} ${method} ${name}`,
  surface: "behavior",
};

export const MODEL_METHOD_RUN_SYNTAX: RunCommandSyntax = {
  invocation: (model, method) => `swamp model method run ${model} ${method}`,
  directInvocation: (type, method, name) =>
    `swamp model ${type} method run ${method} ${name}`,
  surface: "model",
  preferred: BEHAVIOR_RUN_SYNTAX.invocation("my-server", "getSystemInfo"),
};

function examples(
  s: RunCommandSyntax,
): ReadonlyArray<readonly [string, string]> {
  return [
    ["Run a method", s.invocation("my-server", "getSystemInfo")],
    [
      "Run with inputs",
      `${s.invocation("my-server", "deploy")} --input env=prod`,
    ],
    [
      "Direct type execution",
      `${
        s.directInvocation("@swamp/aws/ec2/vpc", "create", "my-vpc")
      } --input region=us-east-1`,
    ],
    [
      "Pass an array or object input (JSON-typed via :json suffix)",
      `${
        s.invocation("my-server", "search")
      } --input 'keywords:json=["a","b"]'`,
    ],
    [
      "Pipe inputs from stdin",
      `echo '{"env":"prod"}' | ${s.invocation("my-server", "deploy")} --stdin`,
    ],
    [
      "Pass text you did not write as data",
      `${
        s.invocation("github-pr", "update-body")
      } --literal-inputs --input-file body.json`,
    ],
    [
      "Batch run via NDJSON from stdin",
      `printf '{"env":"dev"}\\n{"env":"prod"}' | ${
        s.invocation("my-server", "deploy")
      } --stdin`,
    ],
    ...(s.preferred === undefined
      ? []
      : [[PREFERRED_SPELLING_EXAMPLE, s.preferred] as const]),
  ];
}

/**
 * Cliffy reparents a command instance attached under a second parent, so the
 * two surfaces must never share one.
 */
export function createModelMethodRunCommand(syntax: RunCommandSyntax) {
  const target = runTargetArgument(syntax.surface);
  const command = new Command().name("run");
  for (const [title, example] of examples(syntax)) {
    command.example(title, example);
  }
  const built = command
    .description(
      `Execute a method on a ${syntax.surface}. With @type prefix, auto-creates the definition if needed.

Errors follow the --json envelope and exit codes in 'swamp --help'. Error codes this command reports (match on "code", not the message):

    lock_timeout             Another invocation holds the ${syntax.surface} lock (exit 75)
    lock_held_by_parent_run  A run waiting for this command holds the ${syntax.surface} lock; a retry in it fails too
    datastore_v3_writer_busy Another process is writing the v3 datastore (exit 75)
    model_not_found          No ${syntax.surface} matches the given name
    unknown_model_type       The @type prefix does not match any installed type
    behavior_orphaned        The @type run would create a definition for a name whose data is recorded under an id no definition holds (see 'swamp ${syntax.surface} reconnect')
    unknown_method           The ${syntax.surface} does not define the requested method
    evaluation_not_checked   In team mode, this checkout could not confirm the last evaluation to replay (--last-evaluated)
    no_evaluated_definition  No evaluated definition exists (use --last-evaluated)
    evaluated_cache_may_hold_secrets
                             Cached evaluation from an older swamp may hold secrets;
                             re-run without --last-evaluated
    evaluated_cache_holds_sensitive_arguments
                             Cached evaluation holds a sensitive argument that did not
                             come from a vault; --last-evaluated cannot replay it
    missing_deps             Required extension dependencies are not installed
    method_execution_failed  The method returned an error
    definition_not_approved  Only an admin may define a ${syntax.surface} of this type; a run cannot
                             save one, or use one that is not as an admin last saved it
    wrong_state              The lifecycle state does not allow this method
    lifecycle_changed        The recorded state belongs to a lifecycle that no longer applies
    lifecycle_invalid        The lifecycle is not valid
    lifecycle_transition_lost
                             An earlier run's transition was never recorded; repair it
                             with the lifecycle set command
    lifecycle_remote_unsupported
                             A method that moves the lifecycle state cannot run with
                             remote placement
    requires_not_met         The transition's condition is false
    requires_failed          The transition's condition could not be evaluated
    not_authenticated        Not signed in (run 'swamp auth login')
    cancelled                Operation was cancelled (e.g. Ctrl+C)

The lock wait defaults to 60 seconds. Set the SWAMP_LOCK_TIMEOUT_MS environment variable (milliseconds) to wait longer. Unless it is set, a command that writes a v3 filesystem datastore while swamp serve runs on it is refused within seconds: use --server to run it through serve.`,
    )
    .arguments(
      `<${target}:${
        definitionNameType(syntax.surface)
      }> <method_name:string> [definition_name:string]`,
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--last-evaluated",
      "Skip CEL evaluation, use previously evaluated definition. In team mode, an evaluation written by anyone but this member or serve is not used: the run evaluates again, without its stored inputs",
      { default: false },
    )
    .option("--input <value:string>", "Input values (key=value or JSON)", {
      collect: true,
    })
    .option("--arg <value:string>", "Alias for --input", {
      collect: true,
      hidden: true,
    })
    .option(
      "--input-file <file:string>",
      "Input values from YAML file (cannot combine with --stdin)",
    )
    .option("--stdin", "Read inputs from stdin (piped data)", {
      default: false,
    })
    .option(
      "--literal-inputs",
      "Treat input values as data: no expression evaluation, no @file reading (with --server, needs a serve that supports it)",
      { default: false },
    )
    .option(
      "--input-data <value:string>",
      "Read one input from a file as data, never evaluated (key=<path>, repeatable; with --server, needs a serve that supports it)",
      { collect: true },
    )
    .option(
      "--tag <tag:string>",
      `Add tag to produced data (KEY=VALUE, repeatable); to tag the ${syntax.surface} itself, use --definition-tag`,
      { collect: true },
    )
    .option(
      "--definition-tag <tag:string>",
      `Set a tag on the ${syntax.surface} when this run creates it (KEY=VALUE, repeatable; only with a @type)`,
      { collect: true },
    )
    .option(
      "--skip-check <name:string>",
      "Skip a specific pre-flight check by name",
      { collect: true },
    )
    .option(
      "--skip-check-label <label:string>",
      "Skip pre-flight checks with this label",
      { collect: true },
    )
    .option("--skip-checks", "Skip all pre-flight checks", { default: false })
    .option("--skip-reports", "Skip all post-run reports", { default: false })
    .option(
      "--skip-report <name:string>",
      "Skip a specific post-run report by name",
      { collect: true },
    )
    .option(
      "--skip-report-label <label:string>",
      "Skip post-run reports with this label",
      { collect: true },
    )
    .option(
      "--report <name:string>",
      "Run only this report (inclusion filter)",
      { collect: true },
    )
    .option(
      "--report-label <label:string>",
      "Run only reports with this label (inclusion filter)",
      { collect: true },
    )
    .option(
      "--timeout <duration:string>",
      "Cancellation deadline — seconds (e.g. 30, 1800) or duration string (e.g. 30s, 5m, 1h). Cooperative — only honored by methods that check AbortSignal.",
    )
    .option(
      "--server <url:string>",
      "Run through a 'swamp serve' server (ws:// or http://) instead of locally; no local repo required (env: SWAMP_SERVE_URL; in a checkout whose datastore is format 3, only this flag or a profile runs it on serve, and the env makes serve its datastore's upstream).",
    )
    .option(
      "--token <token:string>",
      "Server token in <name>.<secret> format; only applies with --server (overrides stored credentials and SWAMP_SERVER_TOKEN)",
    )
    .option(
      "--token-file <path:string>",
      TOKEN_FILE_DESCRIPTION,
    )
    .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION)
    .option(
      "--traceparent <value:string>",
      "W3C traceparent for per-invocation trace context (env: TRACEPARENT)",
    )
    .option(
      "--tracestate <value:string>",
      "W3C tracestate for per-invocation trace context (env: TRACESTATE)",
    )
    .action(
      // @ts-expect-error - Cliffy custom type returns unknown instead of string
      async function (
        options: AnyOptions,
        modelOrType: string,
        methodName: string,
        definitionNameArg?: string,
      ) {
        const isDirectExecution = modelOrType.startsWith("@");

        if (isDirectExecution && !definitionNameArg) {
          throw new UserError(
            "Direct type execution requires a definition name: " +
              syntax.directInvocation(modelOrType, methodName, "<name>"),
          );
        }

        const definitionTags = parseCreationTags(
          options.definitionTag as string[] | undefined,
          "--definition-tag",
        );
        if (definitionTags && !isDirectExecution) {
          throw new UserError(
            `--definition-tag sets tags on a ${syntax.surface} the run creates, so it needs a @type. ` +
              `To change the tags of an existing one, run swamp ${syntax.surface} edit ${modelOrType}.`,
          );
        }

        const typeArg = isDirectExecution ? modelOrType : undefined;
        const modelIdOrName = isDirectExecution
          ? definitionNameArg!
          : modelOrType;
        const definitionName = isDirectExecution
          ? definitionNameArg
          : undefined;

        const server = resolveServeUrl(
          options.server as string | undefined,
        );
        if (server) {
          await runMethodViaServer(
            server,
            options,
            modelIdOrName,
            methodName,
            { typeArg, definitionName, definitionTags },
            syntax.surface,
          );
          return;
        }
        const ctx = createContext(options as GlobalOptions, [
          "model",
          "method",
          "run",
        ]);
        const {
          repoDir,
          repoContext,
          datastoreConfig,
          datastoreResolver,
          syncService,
          vaultsDir,
        } = await requireInitializedRepoUnlocked({
          repoDir: resolveRepoDir(options.repoDir),
          outputMode: ctx.outputMode,
          // in team mode a changing run's lock answers with the catch-up;
          // --last-evaluated judges what it evaluated before any lock
          catchUpAtLock: options.lastEvaluated !== true,
        });

        // a run against a serve-mode checkout sees what other callers commit
        // while it runs.
        watchV3ServeFeeds();
        const evaluationCheck = options.lastEvaluated === true
          ? await checkLastEvaluation(
            repoDir,
            repoContext,
            ctx.outputMode === "json" ? "json" : "log",
            (trust) =>
              lastEvaluatedDefinition(
                trust,
                repoContext.definitionRepo,
                modelIdOrName,
                { typeArg, definitionName },
              ),
          )
          : undefined;
        const lastEvaluated = evaluationCheck?.stands === true;
        const runTracker = RunTrackerStore.fromSwampDir(swampPath(repoDir));
        try {
          runTracker.reapStaleRuns(DEFAULT_STALE_TTL_MS);

          const marker = await new RepoMarkerRepository().read(
            RepoPath.create(repoDir),
          );
          const autoGc = marker?.autoGc === true;

          ctx.logger
            .debug`Running method ${methodName} on model: ${modelIdOrName}`;

          const stdinContent = options.stdin ? await readStdin() : null;
          let stdinItems: Record<string, unknown>[] | null = null;
          if (stdinContent !== null) {
            if (options.inputFile) {
              throw new UserError(
                "Cannot combine --stdin with --input-file.",
              );
            }
            stdinItems = parseStdinContent(stdinContent);
          }

          const { inputs: cliInputs } = await parseInputs({
            input: mergeInputArgs(options),
            inputFile: stdinItems
              ? undefined
              : options.inputFile as string | undefined,
            literal: options.literalInputs === true,
          });
          const dataInputs = await parseDataInputs(
            options.inputData as string[] | undefined,
          );
          assertNoDataInputOverlap(cliInputs, dataInputs);

          const runtimeTags = options.tag
            ? parseTags(options.tag as string[])
            : undefined;

          await Promise.all([
            modelRegistry.ensureLoaded(),
            vaultTypeRegistry.ensureLoaded(),
            reportRegistry.ensureLoaded(),
          ]);

          let createsDefinition = false;
          let datastoreUnchecked = false;
          let created: { modelType: string; modelId: string } | undefined;
          const deps: ModelMethodRunDeps = {
            repoDir,
            lookupDefinition: (idOrName) =>
              findDefinitionByIdOrName(repoContext.definitionRepo, idOrName),
            getModelDef: (type) => resolveModelType(type, getAutoResolver()),
            createEvaluationService: () => {
              const dqs = new DataQueryService(
                repoContext.catalogStore,
                repoContext.unifiedDataRepo,
              );
              return new ExpressionEvaluationService(
                repoContext.definitionRepo,
                repoDir,
                {
                  dataRepo: repoContext.unifiedDataRepo,
                  dataQueryService: dqs,
                },
              );
            },
            // What was checked is what runs: a commit landing while this waits
            // for the lock never replaces it.
            loadEvaluatedDefinition: (type, name, id) =>
              evaluationCheck?.stands === true && evaluationCheck.vetted
                ? Promise.resolve(evaluationCheck.cache)
                : repoContext.evaluatedDefinitionRepo.findForReplay(
                  type,
                  name,
                  id,
                ),
            saveEvaluatedDefinition: (
              type,
              definition,
              provenance,
              authoredExpressions,
              writtenReferences,
              maskedPaths,
              persistedProvenance,
            ) =>
              repoContext.evaluatedDefinitionRepo.save(
                type,
                definition,
                provenance,
                authoredExpressions,
                undefined,
                writtenReferences,
                maskedPaths,
                persistedProvenance,
              ),
            createExecutionService: () => new DefaultMethodExecutionService(),
            createVaultService: () =>
              VaultService.fromRepository(repoDir, {
                vaultsDir,
                defaultVaultName: marker?.defaultVault,
              }),
            dataRepo: repoContext.unifiedDataRepo,
            catalogStore: repoContext.catalogStore,
            definitionRepo: repoContext.definitionRepo,
            outputRepo: repoContext.outputRepo,
            dataQueryService: new DataQueryService(
              repoContext.catalogStore,
              repoContext.unifiedDataRepo,
            ),
            createRunLog: async (modelType, method, definitionId) => {
              const redactor = new SecretRedactor();
              const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
              const logFilePath = join(
                swampPath(repoDir, SWAMP_SUBDIRS.outputs),
                modelType.normalized,
                method,
                `${definitionId}-${timestamp}.log`,
              );
              const logHandle = await runFileSink.register(
                [],
                logFilePath,
                redactor,
                swampPath(repoDir),
              );
              return {
                logFilePath,
                redactor,
                cleanup: () => runFileSink.unregister(logHandle),
              };
            },
            createAndSaveDefinition: isDirectExecution
              ? async (type, definition, creates) => {
                const autoDefRepo = new YamlDefinitionRepository(
                  repoDir,
                  undefined,
                  repoContext.autoDefinitionsDir,
                  false,
                  repoContext.markDirty,
                );
                await (creates
                  ? autoDefRepo.saveCreated(type, definition)
                  : autoDefRepo.save(type, definition));
                if (createsDefinition) {
                  created = {
                    modelType: type.normalized,
                    modelId: definition.id,
                  };
                }
              }
              : undefined,
            getDefinitionPath: isDirectExecution
              ? (type, id, authored) => {
                if (authored) {
                  return repoContext.definitionRepo.getPath(
                    type,
                    createDefinitionId(id),
                  );
                }
                return join(
                  repoContext.autoDefinitionsDir,
                  type.toDirectoryPath(),
                  `${id}.yaml`,
                );
              }
              : undefined,
            authorizeRunOnlyArgs: refuseRunOnlyArgs,
            autoDefinitionsDir: isDirectExecution
              ? repoContext.autoDefinitionsDir
              : undefined,
            orphansReconnectable: repoContext.commitLog === undefined,
            datastoreUnchecked: () => datastoreUnchecked,
            unreadableDefinitions: unreadableDefinitionsLookup(
              repoContext.definitionRepo,
              repoDir,
            ),
            refusedCreates: repoContext.refusedCreates,
            findOrphanedOwners: isDirectExecution
              ? orphanedOwnersFinder(
                repoContext.definitionRepo,
                repoContext.dataQueryService,
              )
              : undefined,
            runTracker,
            workflowRepo: repoContext.workflowRepo,
            workflowRunRepo: repoContext.workflowRunRepo,
          };

          const timeoutMs = options.timeout
            ? parseTimerDuration(options.timeout as string)
            : undefined;
          const abort = new AbortController();
          const exitSuppress = suppressSyncExitOnSignal();
          const shutdownHandle = registerShutdownHandler({
            handler: () => abort.abort(),
            forceExitOnRepeat: true,
            stopsCatchUps: true,
            dataWrites: processDataWrites,
            beforeForceExit: releaseRegisteredLocks,
          });
          const baseLibCtx = libSwampContextForRepo(repoContext, {
            signal: abort.signal,
          });
          const libCtx = timeoutMs !== undefined
            ? baseLibCtx.withTimeout(timeoutMs)
            : baseLibCtx;

          // Pre-lookup for per-model lock acquisition (reads YAML — no lock needed)
          let preResult = await findDefinitionByIdOrName(
            repoContext.definitionRepo,
            modelIdOrName,
          );
          // not in a copy whose catch-up waits for the lock: it may be new
          if (!preResult) {
            await catchUpDeferred(datastoreConfig);
            preResult = await findDefinitionByIdOrName(
              repoContext.definitionRepo,
              modelIdOrName,
            );
          }
          // a v2 cache that lacks the definition fetches it before the run
          // would create one under a new id
          if (!preResult && repoContext.recoverAutoDefinition) {
            const directType = typeArg === undefined
              ? undefined
              : (await resolveDirectExecutionType(typeArg))?.modelDef.type;
            preResult = await findDefinitionByIdOrNameRecovering(
              repoContext.definitionRepo,
              modelIdOrName,
              repoContext.recoverAutoDefinition,
              directType,
              () => {
                datastoreUnchecked = true;
              },
            );
          }
          // a v2 synced checkout publishes the definition a run creates, so
          // another checkout finds it under the same id
          createsDefinition = !preResult &&
            repoContext.recoverAutoDefinition !== undefined;
          let modelLocks: ModelLockResult | undefined;
          // the definition the lock was taken for, which the run must execute
          let lockedDefinitionId: string | undefined;
          // set when a read or list run takes its model's lock only to publish
          // what it wrote.
          let publishModel: { modelType: string; modelId: string } | undefined;
          const lockForRun = async (
            run: Parameters<typeof assertOfflineRunAllowed>[1],
          ): Promise<ModelLockResult> => {
            const { modelType, modelId, behaviorName: name } = run;
            const lockResult = await acquireModelLocks(
              datastoreConfig,
              [{ modelType, modelId, name }],
              repoDir,
              syncService,
              repoContext.catalogStore,
              undefined,
              { repoContext },
            );
            // a lock that found serve unreachable may have put the checkout
            // offline: judged again, as an offline command is from the start
            try {
              await assertOfflineRunAllowed(datastoreConfig, run);
            } catch (error) {
              await lockResult.release();
              throw error;
            }
            if (lockResult.synced) repoContext.catalogStore.invalidate();
            modelLocks = lockResult;
            lockedDefinitionId = modelId;
            // a lapsed lease at serve cancels the run, as a signal would; its
            // cause names the lapse.
            cancelOnLeaseLost(lockResult.leaseLost, abort);
            return lockResult;
          };
          const lockResolved: ModelMethodRunDeps["lockResolved"] = async (
            { modelType, modelId, name },
          ) => {
            if (modelLocks) return undefined;
            const lockMode = await methodRunLockMode({
              modelType,
              methodName,
              config: datastoreConfig,
              syncService,
              repoContext,
              teamMode: writesThroughServe(datastoreConfig),
            });
            if (lockMode !== "run") return undefined;
            const locks = await lockForRun({
              modelType,
              modelId,
              behaviorName: name,
              methodName,
              methodKind: await methodKindOf(modelType, methodName),
            });
            return (fn) => runUnderModelLocks(locks, fn);
          };
          if (preResult) {
            const model = {
              modelType: preResult.type.normalized,
              modelId: preResult.definition.id,
            };
            const offlineRun = {
              ...model,
              behaviorName: preResult.definition.name,
              methodName,
              methodKind: await methodKindOf(model.modelType, methodName),
            };
            const lockMode = await methodRunLockMode({
              modelType: model.modelType,
              methodName,
              config: datastoreConfig,
              syncService,
              repoContext,
              teamMode: writesThroughServe(datastoreConfig),
            });
            // only a lock answers with the catch-up; a run taking none reads
            // a copy caught up first
            if (lockMode !== "run") await catchUpDeferred(datastoreConfig);
            // a serve-mode checkout working offline judges the run before it
            // starts: one that changes things needs the behavior's lease.
            await assertOfflineRunAllowed(datastoreConfig, offlineRun);
            if (lockMode === "run") {
              await lockForRun(offlineRun);
            } else if (lockMode === "publish") {
              if (
                await pullModelsUnlocked(
                  datastoreConfig,
                  [model],
                  repoDir,
                  syncService,
                )
              ) {
                repoContext.catalogStore.invalidate();
              }
              publishModel = model;
            }
          } else if (
            typeArg !== undefined && writesThroughServe(datastoreConfig)
          ) {
            const directType = (await resolveDirectExecutionType(typeArg))
              ?.modelDef.type.normalized;
            if (directType !== undefined) {
              await assertOfflineFirstRunAllowed(datastoreConfig, {
                behaviorName: modelIdOrName,
                methodName,
                methodKind: await methodKindOf(directType, methodName),
              });
            }
          }

          const initiatedBy = await resolveCliInitiatedBy(
            datastoreRootOf(datastoreConfig),
          );

          const inputSets: Record<string, unknown>[] = withDataInputs(
            stdinItems
              ? stdinItems.map((item) =>
                Object.keys(cliInputs).length > 0
                  ? deepMerge(item, cliInputs)
                  : item
              )
              : [cliInputs],
            dataInputs,
          );

          // what each run wrote, for the locks' push to publish.
          const written: WrittenVersion[] = [];
          const writtenByRun: WrittenVersion[][] = inputSets.map(() => []);
          let runIndex = 0;
          let methodFailed = false;
          const runDeps: typeof deps = {
            ...deps,
            lockResolved: preResult ? undefined : lockResolved,
            // a context.runModel target is locked as a workflow step's is
            nestedRunLock: workflowStepLockHook(
              repoDir,
              repoContext,
              datastoreConfig,
              syncService,
            ),
            onWrittenVersions: (versions, outcome) => {
              for (const version of versions) {
                written.push(version);
                writtenByRun[runIndex]?.push(version);
              }
              if (outcome === "failed") methodFailed = true;
            },
          };
          // the versions a read or list run's publish left on this host, which
          // do not fail the run.
          const unpublished: {
            written: WrittenVersion;
            reason: UnpublishedVersionView["reason"];
          }[] = [];
          const versionKey = (w: WrittenVersion) =>
            JSON.stringify([w.modelType, w.modelId, w.dataName, w.version]);
          const leaveUnpublished = (
            model: { modelType: string; modelId: string },
            reason: UnpublishedVersionView["reason"],
          ) => {
            const listed = new Set(
              unpublished.map((u) => versionKey(u.written)),
            );
            for (const version of written) {
              if (
                version.modelType === model.modelType &&
                version.modelId === model.modelId &&
                !listed.has(versionKey(version))
              ) {
                unpublished.push({ written: version, reason });
              }
            }
          };
          const pushWritten = async (locks: ModelLockResult) => {
            try {
              await locks.pushWritten(written);
            } catch (error) {
              // A failed method run keeps its own error; the version it
              // could not publish is logged instead.
              if (
                !methodFailed ||
                !isUnpublishedDataError(error)
              ) {
                throw error;
              }
              if (error instanceof DataVersionConflictError) {
                for (const version of error.versions) {
                  unpublished.push({ written: version, reason: "conflict" });
                }
              }
              publishLogger.error("{message}", { message: error.message });
            }
          };
          const publishTo = publishModel;
          // Set once every input set ran and succeeded: only then does a
          // failed publish fail the command; otherwise it is logged.
          let runSucceeded = false;
          const publishFailed = (error: unknown): UserError | undefined => {
            if (!runSucceeded) {
              publishLogger.error(
                "This run's data was not published to the datastore: {error}",
                {
                  error: error instanceof Error ? error.message : String(error),
                },
              );
              return undefined;
            }
            // A typed error (a lock timeout, an unpublished version) keeps
            // its own code and exit status, as on a mutating run's push.
            if (error instanceof UserError) {
              publishLogger.error(
                "This run's data was not published to the datastore",
              );
              return error;
            }
            const message = error instanceof Error
              ? error.message
              : String(error);
            return new UserError(
              `This run's data was not published to the datastore ` +
                `(${message.replace(/\.$/, "")}). It is on this host only; ` +
                `run the method again to write and publish it.`,
              "datastore_publish_failed",
            );
          };
          // in JSON mode a read or list run's result waits for its publish, so
          // it can name the versions left unpublished.
          const holdResults = ctx.outputMode === "json" &&
            publishTo !== undefined;
          const heldResults: {
            render: (run: ModelMethodRunView) => void | Promise<void>;
            run: ModelMethodRunView;
            runIndex: number;
          }[] = [];
          const renderHeldResults = async () => {
            for (const held of heldResults.splice(0)) {
              const own = new Set(writtenByRun[held.runIndex].map(versionKey));
              const versions: UnpublishedVersionView[] = unpublished
                .filter((u) => own.has(versionKey(u.written)))
                .map((u) => ({
                  dataName: u.written.dataName,
                  version: u.written.version,
                  reason: u.reason,
                }));
              await held.render(
                versions.length > 0
                  ? { ...held.run, unpublishedVersions: versions }
                  : held.run,
              );
            }
          };
          const warnCreatedUnpublished = (
            target: { modelType: string; modelId: string },
            error: unknown,
          ) =>
            publishLogger.warn(
              "The definition this run created ({model}) and its data were not published to the datastore, so they stay on this host until the next run of it publishes them: {error}",
              {
                model: `${target.modelType}/${target.modelId}`,
                error: error instanceof Error ? error.message : String(error),
              },
            );
          const pushUnderLock = async (locks: ModelLockResult) => {
            try {
              await pushWritten(locks);
            } catch (error) {
              if (created && !(error instanceof ModelLockLostError)) {
                return warnCreatedUnpublished(created, error);
              }
              // a run that failed keeps its own exit, and a lease lapse
              // that stopped it is thrown once the root has ended
              if (runSucceeded || isUnpublishedDataError(error)) throw error;
              publishLogger.error(
                "This run's data was not published to the datastore: {error}",
                {
                  error: error instanceof Error ? error.message : String(error),
                },
              );
            }
          };
          const lockedAtStart = modelLocks;
          const finished = await runCommandInRootUnit(
            repoContext,
            {
              // progress streams in log mode; the result waits for the commit.
              output: ctx.outputMode === "log" ? "live-until-outcome" : "held",
              push: lockedAtStart
                ? () => pushUnderLock(lockedAtStart)
                : publishTo || preResult === null
                ? async () => {
                  if (modelLocks) return await pushUnderLock(modelLocks);
                  const target = publishTo ?? created;
                  if (target === undefined) return;
                  if (written.length === 0 && target !== created) return;
                  try {
                    // never waits on a writer: when another run holds the lock,
                    // the next run that takes it on this host publishes what
                    // this one wrote.
                    const publishLocks = await acquirePublishLocksOrDefer(
                      datastoreConfig,
                      target,
                      written,
                      repoDir,
                      syncService,
                      repoContext.catalogStore,
                      { repoContext },
                    );
                    if (publishLocks === undefined) {
                      publishLogger.info(
                        "Behavior {model} is locked by another run, so this run's data will be published by the next run that locks it on this host",
                        {
                          model: `${target.modelType}/${target.modelId}`,
                        },
                      );
                      leaveUnpublished(target, "deferred");
                      return;
                    }
                    try {
                      await pushWritten(publishLocks);
                    } finally {
                      try {
                        await publishLocks.release();
                      } catch (releaseError) {
                        publishLogger.warn("Failed to release locks: {error}", {
                          error: releaseError instanceof Error
                            ? releaseError.message
                            : String(releaseError),
                        });
                      }
                    }
                  } catch (error) {
                    // a run that changed things must not be told to run again:
                    // the next run of the behavior takes its lock and pushes
                    if (publishTo === undefined) {
                      warnCreatedUnpublished(target, error);
                      return;
                    }
                    // Another clone wrote the same version while this run was
                    // unlocked; the work is done, so a read or list run does
                    // not fail over it.
                    let cause: unknown = error;
                    if (error instanceof DataVersionConflictError) {
                      publishLogger.warn(
                        "Another swamp process wrote {versions} of behavior {model} while this run was running: the datastore keeps that copy, and this host now holds it in place of this run's",
                        {
                          versions: error.versions.map((v) =>
                            `${v.dataName} version ${v.version}`
                          ).join(", "),
                          model: `${target.modelType}/${target.modelId}`,
                        },
                      );
                      for (const version of error.versions) {
                        unpublished.push({
                          written: version,
                          reason: "conflict",
                        });
                      }
                      if (error.publishFailure === undefined) return;
                      // The rest was not published either: that failure
                      // decides the run, as it would without the conflict.
                      cause = error.publishFailure;
                    }
                    // A refusal of the credentials degrades: data stays on this
                    // host and no version is recorded for a later lock. An
                    // unreachable datastore still fails.
                    if (isDatastoreAuthorizationError(cause)) {
                      publishLogger.warn(
                        "The datastore refused this host's credentials, so this run's data was not published to it and stays on this host only; a read or list run publishes what it writes, so its credentials must be able to read and write the behavior's data on the datastore: {error}",
                        {
                          error: cause instanceof Error
                            ? cause.message
                            : String(cause),
                        },
                      );
                      leaveUnpublished(target, "unauthorized");
                      return;
                    }
                    const failure = publishFailed(cause);
                    if (failure !== undefined) throw failure;
                  }
                }
                : undefined,
              release: async () => await modelLocks?.release(),
              releaseWithEnd: () => modelLocks?.releasableLease(),
              onCleanupError: (releaseError) => {
                publishLogger.warn(
                  "Failed to release locks during cleanup: {error}",
                  {
                    error: releaseError instanceof Error
                      ? releaseError.message
                      : String(releaseError),
                  },
                );
              },
            },
            async () => {
              try {
                for (let i = 0; i < inputSets.length; i++) {
                  runIndex = i;
                  if (inputSets.length > 1) {
                    ctx.logger
                      .info`Running method ${methodName} [${
                      i + 1
                    }/${inputSets.length}]`;
                  }

                  const renderer = createModelMethodRunRenderer(
                    ctx.outputMode,
                    {
                      modelName: modelIdOrName,
                      methodName,
                      localOutput: true,
                      quiet: ctx.verbosity === "quiet",
                      verbose: ctx.verbosity === "verbose",
                      surface: syntax.surface,
                      inputsReplayed: evaluationCheck?.stands,
                    },
                  );

                  const rendered = renderer.handlers();
                  const handlers = holdFromOutcome({
                    ...rendered,
                    model_resolved: (
                      e: Extract<
                        ModelMethodRunEvent,
                        { kind: "model_resolved" }
                      >,
                    ) => {
                      noteInvocationModelType(e.modelType);
                      return rendered.model_resolved(e);
                    },
                  });
                  let heldFailed = false;
                  await runAsLocalCaller(
                    {
                      repoDir,
                      repoContext,
                      datastoreConfig,
                      datastoreResolver,
                    },
                    () =>
                      runUnderModelLocks(modelLocks, () =>
                        consumeStream(
                          modelMethodRun(libCtx, runDeps, {
                            modelIdOrName,
                            ...(lockedDefinitionId === undefined
                              ? {}
                              : { lockedDefinitionId }),
                            methodName,
                            inputs: inputSets[i],
                            literalInputs: options.literalInputs === true,
                            ...(dataInputs.keys.length > 0
                              ? {
                                dataInputPaths: dataInputs.keys.map(
                                  dottedKeyPath,
                                ),
                              }
                              : {}),
                            lastEvaluated,
                            typeArg,
                            definitionName,
                            definitionTags,
                            runtimeTags,
                            skipCheckNames: options.skipCheck as
                              | string[]
                              | undefined,
                            skipCheckLabels: options.skipCheckLabel as
                              | string[]
                              | undefined,
                            skipAllChecks: options.skipChecks as
                              | boolean
                              | undefined,
                            skipReportNames: options.skipReport as
                              | string[]
                              | undefined,
                            skipReportLabels: options.skipReportLabel as
                              | string[]
                              | undefined,
                            skipAllReports: options.skipReports as
                              | boolean
                              | undefined,
                            reportNames: options.report as string[] | undefined,
                            reportLabels: options.reportLabel as
                              | string[]
                              | undefined,
                            swampSha: GIT_SHA || undefined,
                            autoGc,
                            traceparent: resolveTraceparent(
                              options.traceparent as string | undefined,
                            ),
                            tracestate: resolveTracestate(
                              options.tracestate as string | undefined,
                            ),
                            initiatedBy,
                          }),
                          holdResults
                            ? {
                              ...handlers,
                              completed: (e) => {
                                if (e.run.status === "failed") {
                                  heldFailed = true;
                                }
                                heldResults.push({
                                  render: (run) =>
                                    handlers.completed({ ...e, run }),
                                  run: e.run,
                                  runIndex: i,
                                });
                              },
                            }
                            : handlers,
                        )),
                  );

                  if (abort.signal.aborted) {
                    Deno.exitCode = 1;
                    return false;
                  }

                  if (renderer.runFailed() || heldFailed) {
                    Deno.exitCode = 1;
                    return false;
                  }
                }
                runSucceeded = true;
                return true;
              } catch (error) {
                if (error instanceof UserError) {
                  throw error;
                }
                const message = error instanceof Error
                  ? messageFor(error, syntax.surface)
                  : String(error);
                throw new UserError(`Method execution failed: ${message}`);
              } finally {
                shutdownHandle.dispose();
                exitSuppress.dispose();
              }
            },
          ).catch((error) => {
            // the method ran before its commit failed.
            throw error instanceof CommitUnreachableError
              ? error.afterStepsRan()
              : error;
          })
            // a held JSON result names what the publish left unpublished;
            // rendered whichever way the root ended, and a render failure never
            // replaces the error the command is already failing with.
            .then(
              async (value) => {
                await renderHeldResults();
                return value;
              },
              async (error) => {
                try {
                  await renderHeldResults();
                } catch (renderError) {
                  publishLogger.warn(
                    "Failed to render the run's result: {error}",
                    {
                      error: renderError instanceof Error
                        ? renderError.message
                        : String(renderError),
                    },
                  );
                }
                throw error;
              },
            );
          // a run the lapse stopped exits as the lapse, once its root committed;
          // one that finished first keeps its own exit
          const lapsed = modelLocks?.leaseLost?.reason;
          if (isLockLapse(lapsed) && Deno.exitCode === 1) {
            throw lapsed;
          }
          if (!finished) return;
          if (
            !Deno.exitCode &&
            isGuidedFlowEnabled((name) => Deno.env.get(name))
          ) {
            await showNextStepOnce("behavior_run", {
              interactive: Deno.stdout.isTerminal(),
              logMode: ctx.outputMode === "log",
              quiet: ctx.verbosity === "quiet",
            });
          }

          ctx.logger.debug("Method run command completed");
        } finally {
          runTracker.close();
        }
      },
    );
  return recordDefiningModule(built, import.meta.url);
}

export const modelMethodRunCommand = createModelMethodRunCommand(
  MODEL_METHOD_RUN_SYNTAX,
);

async function runMethodViaServer(
  server: string,
  options: AnyOptions,
  modelIdOrName: string,
  methodName: string,
  info: {
    typeArg?: string;
    definitionName?: string;
    definitionTags?: Record<string, string>;
  },
  surface: CommandSurface,
): Promise<void> {
  const ctx = createContext(options as GlobalOptions, [
    "model",
    "method",
    "run",
  ]);
  const stdinContent = options.stdin ? await readStdin() : null;
  let stdinItems: Record<string, unknown>[] | null = null;
  if (stdinContent !== null) {
    if (options.inputFile) {
      throw new UserError("Cannot combine --stdin with --input-file.");
    }
    stdinItems = parseStdinContent(stdinContent);
  }
  const literalInputs = options.literalInputs === true;
  const { inputs: cliInputs } = await parseInputs({
    input: mergeInputArgs(options),
    inputFile: stdinItems ? undefined : options.inputFile as string | undefined,
    literal: literalInputs,
  });
  const dataInputs = await parseDataInputs(
    options.inputData as string[] | undefined,
  );
  assertNoDataInputOverlap(cliInputs, dataInputs);
  const runtimeTags = options.tag
    ? parseTags(options.tag as string[])
    : undefined;

  const abort = new AbortController();
  const disarmTimeout = options.timeout
    ? abortOnTimeout(abort, parseTimerDuration(options.timeout as string))
    : undefined;
  const shutdown = registerShutdownHandler({
    handler: () => abort.abort(),
    forceExitOnRepeat: true,
    stopsCatchUps: true,
    leaveHangup: true,
  });

  const inputSets: Record<string, unknown>[] = withDataInputs(
    stdinItems
      ? stdinItems.map((item) =>
        Object.keys(cliInputs).length > 0 ? deepMerge(item, cliInputs) : item
      )
      : [cliInputs],
    dataInputs,
  );

  const token = await resolveServerTokenFromOptions(
    server,
    options,
  );

  try {
    // an older server ignores literalInputs, so the flag goes only to a leader
    // that says it honours it; dropping the probe would fail open. Inside the
    // try, so --timeout bounds it
    if (literalInputs) {
      const version = await requestServerResponse<
        { version: string; capabilities?: string[] }
      >(
        { server, token, signal: abort.signal },
        { type: "server.version", payload: { leader: true } },
        ServerVersionReplySchema,
      );
      if (!version.capabilities?.includes(SERVE_CAPABILITY_LITERAL_INPUTS)) {
        throw new UserError(
          `The server (swamp ${version.version}) does not support --literal-inputs, so it would evaluate expressions in the inputs. Upgrade swamp serve, or run without --server.`,
        );
      }
    }
    if (dataInputs.keys.length > 0 && !literalInputs) {
      // asked of the leader, which runs it; a follower only relays
      const version = await requestServerResponse<
        { version: string; capabilities?: string[] }
      >(
        { server, token, signal: abort.signal },
        { type: "server.version", payload: { leader: true } },
        ServerVersionReplySchema,
      );
      if (!version.capabilities?.includes(SERVE_CAPABILITY_DATA_INPUTS)) {
        throw new UserError(
          `The server (swamp ${version.version}) does not support --input-data, so it would evaluate expressions in the file. Upgrade swamp serve, or run without --server.`,
        );
      }
    }
    if (info.definitionTags) {
      await requireDefinitionTags({ server, token, signal: abort.signal });
    }
    for (let i = 0; i < inputSets.length; i++) {
      if (inputSets.length > 1) {
        ctx.logger
          .info`Running method ${methodName} [${
          i + 1
        }/${inputSets.length}] via ${
          redactServerUrl(server) ?? "(invalid URL)"
        }`;
      }
      const renderer = createModelMethodRunRenderer(ctx.outputMode, {
        modelName: modelIdOrName,
        methodName,
        quiet: ctx.verbosity === "quiet",
        verbose: ctx.verbosity === "verbose",
        surface,
      });
      await consumeStream(
        runModelMethodOverServer({
          server,
          token,
          signal: abort.signal,
          payload: {
            modelIdOrName,
            methodName,
            inputs: inputSets[i],
            ...(literalInputs ? { literalInputs: true } : {}),
            ...(dataInputs.keys.length > 0
              ? { dataInputKeys: dataInputs.keys }
              : {}),
            lastEvaluated: options.lastEvaluated as boolean,
            runtimeTags,
            typeArg: info.typeArg,
            definitionName: info.definitionName,
            ...(info.definitionTags
              ? { definitionTags: info.definitionTags }
              : {}),
            skipAllReports: options.skipReports as boolean | undefined,
            skipReportNames: options.skipReport as string[] | undefined,
            skipReportLabels: options.skipReportLabel as
              | string[]
              | undefined,
            reportNames: options.report as string[] | undefined,
            reportLabels: options.reportLabel as string[] | undefined,
            skipAllChecks: options.skipChecks as boolean | undefined,
            skipCheckNames: options.skipCheck as string[] | undefined,
            skipCheckLabels: options.skipCheckLabel as
              | string[]
              | undefined,
            traceparent: resolveTraceparent(
              options.traceparent as string | undefined,
            ),
            tracestate: resolveTracestate(
              options.tracestate as string | undefined,
            ),
          },
        }) as AsyncIterable<ModelMethodRunEvent>,
        renderer.handlers(),
      );
      if (renderer.runFailed()) {
        Deno.exitCode = 1;
        return;
      }
    }
  } finally {
    disarmTimeout?.();
    shutdown.dispose();
  }
}
