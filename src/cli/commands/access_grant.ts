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

import { AccessGrantListReplySchema } from "../../serve/reply_schemas.ts";
import type { Action } from "../../domain/access/action.ts";
import { Command } from "@cliffy/command";
import { groupCommandAction } from "../group_action.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import {
  acquireModelLocks,
  libSwampContextForRepo,
  type ModelLockResult,
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
} from "../repo_context.ts";
import {
  pushBoundOf,
  pushNamespace,
} from "../../infrastructure/persistence/push_paths.ts";
import { UserError } from "../../domain/errors.ts";
import { runCommandInRootUnit } from "../command_root_unit.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import { GIT_SHA } from "../../infrastructure/runtime/build_info.ts";
import type { RepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { modelMethodRun } from "../../libswamp/models/run.ts";
import { createModelMethodRunRenderer } from "../../presentation/renderers/model_method_run.ts";
import {
  checkGrantCreateInputs,
  type Grant,
  GRANT_MODEL_TYPE,
  GrantSchema,
} from "../../domain/models/access/grant_model.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import { createAccessGrantListRenderer } from "../../presentation/renderers/access_grant.ts";
import {
  buildModelMethodRunDeps,
  LOCAL_PRINCIPAL,
  parseActionsFlag,
  parseResourceFlag,
  validateServerRepoExclusivity,
} from "./access_helpers.ts";
import { canonicalResourceSelectorString } from "../../domain/access/resource_selector.ts";
import type { ModelMethodRunEvent } from "../../libswamp/models/run.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import {
  CA_CERT_DESCRIPTION,
  CA_CERT_FLAG,
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  runModelMethodOverServer,
  TOKEN_FILE_DESCRIPTION,
} from "../../cli/remote_run.ts";
import type { AccessGrantListResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export async function queryGrants(
  repoContext: RepositoryContext,
): Promise<{ grant: Grant; instanceName: string }[]> {
  const records = await repoContext.dataQueryService.query(
    `modelType == "${GRANT_MODEL_TYPE.normalized}"`,
    { loadAttributes: true },
  );
  const orphanedRecords = await repoContext.dataQueryService.query(
    `modelType == "@${GRANT_MODEL_TYPE.normalized}"`,
    { loadAttributes: true },
  );

  const results: { grant: Grant; instanceName: string }[] = [];
  for (const record of [...records, ...orphanedRecords]) {
    const dataRecord = record as DataRecord;
    const parsed = GrantSchema.safeParse(dataRecord.attributes);
    if (parsed.success) {
      results.push({
        grant: parsed.data,
        instanceName: dataRecord.modelName ?? "",
      });
    }
  }
  return results;
}

const accessGrantCreateCommand = new Command()
  .name("create")
  .description("Create a new authorization grant")
  .example(
    "Allow a group to run workflows",
    "swamp access grant create --subject idp-group:platform-eng --allow run --on 'workflow:@acme/*'",
  )
  .example(
    "Allow every member of a swamp-club collective to read workflows",
    "swamp access grant create --subject collective:acme --allow read --on 'workflow:*'",
  )
  .example(
    "With a CEL condition",
    "swamp access grant create --subject idp-group:platform-eng --allow run --on 'workflow:@acme/*' --when 'tags.env == \"staging\"'",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--subject <subject:string>",
    "Grant subject (e.g. user:adam, group:release-managers, idp-group:platform-eng, collective:acme)",
    { required: true },
  )
  .option("--allow <actions:string>", "Actions to allow (comma-separated)")
  .option("--deny <actions:string>", "Actions to deny (comma-separated)")
  .option(
    "--on <resource:string>",
    "Resource selector (e.g. workflow:@acme/*, behavior:@acme/deploy)",
    { required: true },
  )
  .option("--when <condition:string>", "Optional CEL condition")
  .option(
    "--methods <methods:string>",
    "Restrict to specific methods (comma-separated, e.g. read,list)",
  )
  .option(
    "--server <url:string>",
    "Run through a 'swamp serve' server instead of locally (env: SWAMP_SERVE_URL)",
  )
  .option(
    "--token <token:string>",
    "Server token; only applies with --server (falls back to stored credential or SWAMP_SERVER_TOKEN)",
  )
  .option(
    "--token-file <path:string>",
    TOKEN_FILE_DESCRIPTION,
  )
  .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION)
  .action(async function (options: AnyOptions) {
    if (!options.allow && !options.deny) {
      throw new UserError("Either --allow or --deny must be specified");
    }
    if (options.allow && options.deny) {
      throw new UserError("Cannot specify both --allow and --deny");
    }

    const server = resolveServeUrl(options.server as string | undefined);

    validateServerRepoExclusivity(
      server,
      options.repoDir as string | undefined,
    );

    const effect = options.allow ? "allow" : "deny";
    const actions = parseActionsFlag(
      (options.allow ?? options.deny) as string,
    );
    const resource = parseResourceFlag(options.on as string);
    const methods = options.methods
      ? (options.methods as string).split(",").map((m: string) => m.trim())
        .filter(Boolean)
      : undefined;

    // check inputs before the run saves a definition, so a refused grant leaves
    // nothing behind; the model still checks them itself.
    try {
      checkGrantCreateInputs({
        subject: options.subject as string,
        effect,
        actions: actions as Action[],
        resourceKind: resource.kind,
        resourcePattern: resource.pattern,
        condition: options.when as string | undefined,
        methods,
      });
    } catch (error) {
      throw new UserError(
        error instanceof Error ? error.message : String(error),
      );
    }

    const instanceName = `grant-${crypto.randomUUID().slice(0, 8)}`;

    if (server) {
      const ctx = createContext(options as GlobalOptions, [
        "access",
        "grant",
        "create",
      ]);
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const renderer = createModelMethodRunRenderer(ctx.outputMode, {
        modelName: instanceName,
        methodName: "create",
        quiet: ctx.verbosity === "quiet",
      });
      await consumeStream(
        runModelMethodOverServer({
          server,
          token,
          payload: {
            modelIdOrName: `@${GRANT_MODEL_TYPE.normalized}`,
            methodName: "create",
            inputs: {
              subject: options.subject as string,
              effect,
              actions,
              resourceKind: resource.kind,
              resourcePattern: resource.pattern,
              condition: options.when as string | undefined,
              methods,
              source: "method",
              createdBy: LOCAL_PRINCIPAL,
            },
            typeArg: `@${GRANT_MODEL_TYPE.normalized}`,
            definitionName: instanceName,
          },
        }) as AsyncIterable<ModelMethodRunEvent>,
        renderer.handlers(),
      );
      if (renderer.runFailed()) {
        Deno.exitCode = 1;
      }
      return;
    }

    const ctx = createContext(options as GlobalOptions, [
      "access",
      "grant",
      "create",
    ]);
    const { repoDir, repoContext, datastoreConfig, syncService, vaultsDir } =
      await requireInitializedRepoUnlocked({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: ctx.outputMode,
      });

    await Promise.all([
      modelRegistry.ensureLoaded(),
      vaultTypeRegistry.ensureLoaded(),
      reportRegistry.ensureLoaded(),
    ]);

    const deps = buildModelMethodRunDeps(repoDir, repoContext, true, {
      vaultsDir,
    });

    const preResult = await findDefinitionByIdOrName(
      repoContext.definitionRepo,
      instanceName,
    );
    let modelLocks: ModelLockResult | undefined;
    if (preResult) {
      const lockResult = await acquireModelLocks(
        datastoreConfig,
        [
          {
            modelType: preResult.type.normalized,
            modelId: preResult.definition.id,
          },
        ],
        repoDir,
        syncService,
        repoContext.catalogStore,
      );
      if (lockResult.synced) repoContext.catalogStore.invalidate();
      modelLocks = lockResult;
    }

    // Without a model lock the command marks the whole cache and pushes it;
    // a failed mark is reported like a failed push, and skips the push.
    let markFailed = false;
    const namespace = isCustomDatastoreConfig(datastoreConfig)
      ? datastoreConfig.namespace
      : undefined;
    await runCommandInRootUnit(
      repoContext,
      {
        push: modelLocks?.push ??
          (syncService
            ? async () => {
              if (!markFailed) {
                await pushNamespace(
                  syncService,
                  namespace,
                  pushBoundOf(datastoreConfig),
                );
              }
            }
            : undefined),
        release: modelLocks?.release,
        onCleanupError: (cleanupError) => {
          ctx.logger.warn(
            modelLocks
              ? "Failed to release locks during cleanup: {error}"
              : "Failed to push changes to remote datastore: {error}",
            {
              error: cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError),
            },
          );
        },
      },
      async (root) => {
        try {
          try {
            const renderer = createModelMethodRunRenderer(ctx.outputMode, {
              modelName: instanceName,
              methodName: "create",
              quiet: ctx.verbosity === "quiet",
            });

            await consumeStream(
              modelMethodRun(libSwampContextForRepo(repoContext), deps, {
                modelIdOrName: `@${GRANT_MODEL_TYPE.normalized}`,
                methodName: "create",
                inputs: {
                  subject: options.subject as string,
                  effect,
                  actions,
                  resourceKind: resource.kind,
                  resourcePattern: resource.pattern,
                  condition: options.when as string | undefined,
                  methods,
                  source: "method",
                  createdBy: LOCAL_PRINCIPAL,
                },
                lastEvaluated: false,
                typeArg: `@${GRANT_MODEL_TYPE.normalized}`,
                definitionName: instanceName,
                skipAllReports: true,
                swampSha: GIT_SHA || undefined,
              }),
              renderer.handlers(),
            );

            if (renderer.runFailed()) {
              Deno.exitCode = 1;
            }
          } catch (error) {
            if (error instanceof UserError) throw error;
            const message = error instanceof Error
              ? error.message
              : String(error);
            throw new UserError(`Grant creation failed: ${message}`);
          }
        } finally {
          if (!modelLocks && syncService) {
            try {
              await root.stage({ kind: "bulk", reason: "access grant create" });
            } catch (pushError) {
              markFailed = true;
              ctx.logger.warn(
                "Failed to push changes to remote datastore: {error}",
                {
                  error: pushError instanceof Error
                    ? pushError.message
                    : String(pushError),
                },
              );
            }
          }
        }
      },
    );
  });

const accessGrantListCommand = new Command()
  .name("list")
  .description("List authorization grants")
  .example("List all grants", "swamp access grant list")
  .example(
    "Filter by subject",
    "swamp access grant list --subject idp-group:platform-eng",
  )
  .example(
    "Filter by resource",
    "swamp access grant list --on 'workflow:@acme/*'",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option("--subject <subject:string>", "Filter by subject")
  .option("--on <resource:string>", "Filter by resource selector (exact match)")
  .option(
    "--server <url:string>",
    "List grants on a 'swamp serve' server instead of locally (env: SWAMP_SERVE_URL)",
  )
  .option(
    "--token <token:string>",
    "Server token; only applies with --server (falls back to stored credential or SWAMP_SERVER_TOKEN)",
  )
  .option(
    "--token-file <path:string>",
    TOKEN_FILE_DESCRIPTION,
  )
  .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION)
  .action(async function (options: AnyOptions) {
    const server = resolveServeUrl(options.server as string | undefined);

    validateServerRepoExclusivity(
      server,
      options.repoDir as string | undefined,
    );

    if (server) {
      const ctx = createContext(options as GlobalOptions, [
        "access",
        "grant",
        "list",
      ]);
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const response = await requestServerResponse<AccessGrantListResponse>(
        { server, ...(token ? { token } : {}) },
        {
          type: "access.grant.list",
          payload: {
            subject: options.subject as string | undefined,
            // sent in the canonical spelling so a server that predates the
            // behavior spelling still reads it.
            resource: options.on !== undefined
              ? canonicalResourceSelectorString(options.on as string)
              : undefined,
          },
        },
        AccessGrantListReplySchema,
      );
      const grants: Grant[] = [];
      for (const raw of response.grants) {
        const parsed = GrantSchema.safeParse(raw);
        if (parsed.success) {
          grants.push(parsed.data);
        }
      }
      const displayNames = response.subjectDisplayNames as
        | Record<string, string>
        | undefined;
      const renderer = createAccessGrantListRenderer(ctx.outputMode);
      renderer.render(grants, displayNames);
      return;
    }

    const ctx = createContext(options as GlobalOptions, [
      "access",
      "grant",
      "list",
    ]);
    const { repoContext } = await requireInitializedRepoReadOnly({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: ctx.outputMode,
    });

    await modelRegistry.ensureLoaded();

    let results = await queryGrants(repoContext);

    results = results.filter((r) => r.grant.state === "active");

    if (options.subject) {
      const subjectFilter = options.subject as string;
      results = results.filter((r) => {
        const subjectStr = `${r.grant.subject.kind}:${r.grant.subject.name}`;
        return subjectStr === subjectFilter;
      });
    }

    if (options.on) {
      const resource = parseResourceFlag(options.on as string);
      results = results.filter((r) =>
        r.grant.resource.kind === resource.kind &&
        r.grant.resource.pattern === resource.pattern
      );
    }

    const grants = results.map((r) => r.grant);
    const renderer = createAccessGrantListRenderer(ctx.outputMode);
    renderer.render(grants);
  });

const accessGrantRevokeCommand = new Command()
  .name("revoke")
  .description("Revoke an authorization grant")
  .example("Revoke a grant", "swamp access grant revoke 7f3a1b2c-...")
  .arguments("<grant_id:string>")
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--server <url:string>",
    "Revoke a grant on a 'swamp serve' server instead of locally (env: SWAMP_SERVE_URL)",
  )
  .option(
    "--token <token:string>",
    "Server token; only applies with --server (falls back to stored credential or SWAMP_SERVER_TOKEN)",
  )
  .option(
    "--token-file <path:string>",
    TOKEN_FILE_DESCRIPTION,
  )
  .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION)
  .action(async function (options: AnyOptions, grantId: string) {
    const server = resolveServeUrl(options.server as string | undefined);

    validateServerRepoExclusivity(
      server,
      options.repoDir as string | undefined,
    );

    if (server) {
      const ctx = createContext(options as GlobalOptions, [
        "access",
        "grant",
        "revoke",
      ]);
      const token = await resolveServerTokenFromOptions(
        server,
        options,
      );
      const response = await requestServerResponse<AccessGrantListResponse>(
        { server, ...(token ? { token } : {}) },
        { type: "access.grant.list" },
        AccessGrantListReplySchema,
      );
      const allGrants: { grant: Grant; instanceName: string }[] = [];
      for (const raw of response.grants) {
        const parsed = GrantSchema.safeParse(raw);
        if (parsed.success) {
          allGrants.push({
            grant: parsed.data,
            instanceName:
              (raw as Record<string, unknown>).instanceName as string ?? "",
          });
        }
      }
      const matches = allGrants.filter((r) => r.grant.id.startsWith(grantId));
      if (matches.length === 0) {
        throw new UserError(`Grant not found: ${grantId}`);
      }
      if (matches.length > 1) {
        throw new UserError(
          `Ambiguous grant ID prefix "${grantId}" — matches ${matches.length} grants. Use a longer prefix.`,
        );
      }
      const match = matches[0];
      if (match.grant.state === "revoked") {
        ctx.logger.info`Grant ${grantId} is already revoked`;
        return;
      }
      const renderer = createModelMethodRunRenderer(ctx.outputMode, {
        modelName: match.instanceName,
        methodName: "revoke",
        quiet: ctx.verbosity === "quiet",
      });
      await consumeStream(
        runModelMethodOverServer({
          server,
          token,
          payload: {
            modelIdOrName: match.instanceName,
            methodName: "revoke",
            inputs: {},
          },
        }) as AsyncIterable<ModelMethodRunEvent>,
        renderer.handlers(),
      );
      if (renderer.runFailed()) {
        Deno.exitCode = 1;
      }
      return;
    }

    const ctx = createContext(options as GlobalOptions, [
      "access",
      "grant",
      "revoke",
    ]);
    const { repoDir, repoContext, datastoreConfig, syncService, vaultsDir } =
      await requireInitializedRepoUnlocked({
        repoDir: resolveRepoDir(options.repoDir),
        outputMode: ctx.outputMode,
      });

    await Promise.all([
      modelRegistry.ensureLoaded(),
      vaultTypeRegistry.ensureLoaded(),
      reportRegistry.ensureLoaded(),
    ]);

    const allGrants = await queryGrants(repoContext);
    const matches = allGrants.filter((r) => r.grant.id.startsWith(grantId));
    if (matches.length === 0) {
      throw new UserError(`Grant not found: ${grantId}`);
    }
    if (matches.length > 1) {
      throw new UserError(
        `Ambiguous grant ID prefix "${grantId}" — matches ${matches.length} grants. Use a longer prefix.`,
      );
    }
    const match = matches[0];
    if (match.grant.state === "revoked") {
      ctx.logger.info`Grant ${grantId} is already revoked`;
      return;
    }

    const deps = buildModelMethodRunDeps(repoDir, repoContext, false, {
      vaultsDir,
    });

    const preResult = await findDefinitionByIdOrName(
      repoContext.definitionRepo,
      match.instanceName,
    );
    let modelLocks: ModelLockResult | undefined;
    if (preResult) {
      const lockResult = await acquireModelLocks(
        datastoreConfig,
        [
          {
            modelType: preResult.type.normalized,
            modelId: preResult.definition.id,
          },
        ],
        repoDir,
        syncService,
        repoContext.catalogStore,
      );
      if (lockResult.synced) repoContext.catalogStore.invalidate();
      modelLocks = lockResult;
    }

    await runCommandInRootUnit(
      repoContext,
      {
        push: modelLocks?.push,
        release: modelLocks?.release,
        onCleanupError: (releaseError) => {
          ctx.logger.warn(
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
          const renderer = createModelMethodRunRenderer(ctx.outputMode, {
            modelName: match.instanceName,
            methodName: "revoke",
            quiet: ctx.verbosity === "quiet",
          });

          await consumeStream(
            modelMethodRun(libSwampContextForRepo(repoContext), deps, {
              modelIdOrName: match.instanceName,
              methodName: "revoke",
              inputs: {},
              lastEvaluated: false,
              skipAllReports: true,
              swampSha: GIT_SHA || undefined,
            }),
            renderer.handlers(),
          );

          if (renderer.runFailed()) {
            Deno.exitCode = 1;
          }
        } catch (error) {
          if (error instanceof UserError) throw error;
          const message = error instanceof Error
            ? error.message
            : String(error);
          throw new UserError(`Grant revocation failed: ${message}`);
        }
      },
    );
  });

export const accessGrantCommand = new Command()
  .name("grant")
  .alias("policy")
  .description("Manage authorization grants")
  .action(groupCommandAction)
  .command("create", accessGrantCreateCommand)
  .command("list", accessGrantListCommand)
  .command("revoke", accessGrantRevokeCommand);
