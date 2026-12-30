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

import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import { type SwampError, validationFailed } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { modelMethodRun, type ModelMethodRunEvent } from "../models/run.ts";
import type { RepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import type { VaultUnavailableError } from "../../domain/vaults/vault_unavailable_error.ts";
import { createServerTokenRunDeps } from "./run_deps.ts";
import { findDefinitionOfTypeByIdOrName } from "../../domain/models/model_lookup.ts";
import { SERVER_TOKEN_MODEL_TYPE } from "../../domain/models/access/server_token_model.ts";

export interface ServerTokenRotateData {
  name: string;
  principalId: string;
  expiresAt: string;
  vaultRef: { vaultName: string; secretKey: string };
}

export type ServerTokenRotateEvent =
  | { kind: "rotating"; name: string }
  | { kind: "completed"; data: ServerTokenRotateData }
  | { kind: "error"; error: SwampError };

export interface ServerTokenRotateInput {
  name: string;
  durationMs?: number;
  vaultName?: string;
}

export interface ServerTokenRotateDeps {
  listVaultNames: () => Promise<string[]>;
  vaultRefusal?: (requested: string) => VaultUnavailableError | undefined;
  /** by type as well as name or id, so another behavior with the name is never rotated */
  findTokenDefinition: (
    idOrName: string,
  ) => Promise<{ id: string; name: string } | null>;
  runRotate: (
    input: {
      token: { id: string; name: string };
      durationMs?: number;
      vaultName?: string;
    },
  ) => AsyncIterable<ModelMethodRunEvent>;
}

export async function createServerTokenRotateDeps(
  ctx: LibSwampContext,
  repoDir: string,
  repoContext: RepositoryContext,
  options?: { vaultsDir?: string },
): Promise<ServerTokenRotateDeps> {
  const runDeps = await createServerTokenRunDeps(repoDir, repoContext, {
    vaultsDir: options?.vaultsDir,
    definitionType: SERVER_TOKEN_MODEL_TYPE,
  });
  const vaultService = await VaultService.fromRepository(repoDir, {
    vaultsDir: options?.vaultsDir,
  });
  return {
    listVaultNames: () => Promise.resolve(vaultService.getVaultNames()),
    vaultRefusal: (requested) => vaultService.unloadedVaultRefusal(requested),
    findTokenDefinition: async (idOrName) => {
      const definition = await findDefinitionOfTypeByIdOrName(
        repoContext.definitionRepo,
        SERVER_TOKEN_MODEL_TYPE,
        idOrName,
      );
      return definition ? { id: definition.id, name: definition.name } : null;
    },
    // by name through the typed lookup, refused if it no longer resolves to
    // the definition found above; a bare id would be matched as a name first
    runRotate: (input) => {
      const inputs: Record<string, unknown> = {};
      if (input.durationMs !== undefined) inputs.durationMs = input.durationMs;
      if (input.vaultName !== undefined) inputs.vaultName = input.vaultName;
      return modelMethodRun(ctx, runDeps, {
        unmasked: true,
        modelIdOrName: input.token.name,
        lockedDefinitionId: input.token.id,
        methodName: "rotate",
        inputs,
        lastEvaluated: false,
      });
    },
  };
}

const TOKEN_DATA_NAME = "token-main";

function notFoundError(name: string): SwampError {
  return {
    code: "model_not_found",
    message: `Server token '${name}' not found. ` +
      "Use 'swamp access token list' to see existing tokens.",
  };
}

export async function* serverTokenRotate(
  ctx: LibSwampContext,
  deps: ServerTokenRotateDeps,
  input: ServerTokenRotateInput,
): AsyncGenerator<ServerTokenRotateEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.access.token.rotate",
      { "token.name": input.name },
      (async function* () {
        if (input.vaultName !== undefined) {
          const refusal = deps.vaultRefusal?.(input.vaultName);
          if (refusal) {
            yield {
              kind: "error" as const,
              error: {
                code: refusal.code,
                message: refusal.message,
                cause: refusal,
              },
            };
            return;
          }
          const available = await deps.listVaultNames();
          if (!available.includes(input.vaultName)) {
            const hint = available.length > 0
              ? `Available vaults: ${available.join(", ")}`
              : "No vaults are configured. Create one with: swamp vault create <type> <name>";
            yield {
              kind: "error" as const,
              error: validationFailed(
                `Vault '${input.vaultName}' is not configured. ${hint}`,
              ),
            };
            return;
          }
        }

        yield { kind: "rotating" as const, name: input.name };

        const token = await deps.findTokenDefinition(input.name);
        if (token === null) {
          yield { kind: "error" as const, error: notFoundError(input.name) };
          return;
        }

        let tokenRecord: Record<string, unknown> | undefined;
        for await (
          const event of deps.runRotate({
            token,
            durationMs: input.durationMs,
            vaultName: input.vaultName,
          })
        ) {
          if (event.kind === "error") {
            const error = event.error.code === "model_not_found"
              ? notFoundError(input.name)
              : event.error;
            yield { kind: "error" as const, error };
            return;
          }
          if (event.kind === "completed") {
            tokenRecord = event.run.dataArtifacts.find(
              (artifact) => artifact.name === TOKEN_DATA_NAME,
            )?.attributes;
          }
        }

        if (
          tokenRecord === undefined ||
          typeof tokenRecord.expiresAt !== "string" ||
          typeof tokenRecord.secretKey !== "string" ||
          typeof tokenRecord.vaultName !== "string"
        ) {
          yield {
            kind: "error" as const,
            error: {
              code: "token_record_missing",
              message: `Rotate completed but the '${TOKEN_DATA_NAME}' record ` +
                `for token '${input.name}' was not produced`,
            },
          };
          return;
        }

        yield {
          kind: "completed" as const,
          data: {
            name: input.name,
            principalId: typeof tokenRecord.principalId === "string"
              ? tokenRecord.principalId
              : "",
            expiresAt: tokenRecord.expiresAt,
            vaultRef: {
              vaultName: tokenRecord.vaultName,
              secretKey: tokenRecord.secretKey,
            },
          },
        };
      })(),
    ));
}
