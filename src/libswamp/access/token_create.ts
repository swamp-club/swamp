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
import { SERVER_TOKEN_MODEL_TYPE } from "../../domain/models/access/server_token_model.ts";
import { createServerTokenRunDeps } from "./run_deps.ts";
import {
  createServerTokenHolderDeps,
  findShadowedLiveToken,
} from "./token_holders.ts";
import { isServicePrincipal } from "../../domain/access/service_principal.ts";
import { parsePrincipal } from "../../domain/access/principal.ts";

export interface ServerTokenCreateData {
  name: string;
  principalId: string;
  expiresAt: string;
  vaultRef: { vaultName: string; secretKey: string };
}

export type ServerTokenCreateEvent =
  | { kind: "minting"; name: string; vaultName: string }
  | { kind: "completed"; data: ServerTokenCreateData }
  | { kind: "error"; error: SwampError };

export interface ServerTokenCreateInput {
  name: string;
  principalId: string;
  principalEmail: string;
  durationMs: number;
  vaultName?: string;
}

export interface ServerTokenCreateDeps {
  listVaultNames: () => Promise<string[]>;
  /** undefined when the vault named, or the choice of one, is not in doubt */
  vaultRefusal?: (
    requested: string | undefined,
  ) => VaultUnavailableError | undefined;
  /** the mint method itself refuses a live token under the definition it writes */
  hasShadowedLiveToken: (name: string) => Promise<boolean>;
  runMint: (
    input: {
      name: string;
      principalId: string;
      principalEmail: string;
      durationMs: number;
      vaultName: string;
    },
  ) => AsyncIterable<ModelMethodRunEvent>;
}

export async function createServerTokenCreateDeps(
  ctx: LibSwampContext,
  repoDir: string,
  repoContext: RepositoryContext,
  options?: { vaultsDir?: string },
): Promise<ServerTokenCreateDeps> {
  const runDeps = await createServerTokenRunDeps(repoDir, repoContext, {
    vaultsDir: options?.vaultsDir,
  });
  const vaultService = await VaultService.fromRepository(repoDir, {
    vaultsDir: options?.vaultsDir,
  });
  const holderDeps = createServerTokenHolderDeps(repoContext);
  return {
    hasShadowedLiveToken: async (name) =>
      await findShadowedLiveToken(holderDeps, name) !== undefined,
    listVaultNames: () => Promise.resolve(vaultService.getVaultNames()),
    vaultRefusal: (requested) =>
      requested === undefined
        ? vaultService.implicitVaultRefusal()
        : vaultService.unloadedVaultRefusal(requested),
    runMint: (input) =>
      modelMethodRun(ctx, runDeps, {
        unmasked: true,
        modelIdOrName: input.name,
        methodName: "mint",
        inputs: {
          principalId: input.principalId,
          principalEmail: input.principalEmail,
          durationMs: input.durationMs,
          vaultName: input.vaultName,
        },
        lastEvaluated: false,
        typeArg: SERVER_TOKEN_MODEL_TYPE.normalized,
        definitionName: input.name,
      }),
  };
}

async function resolveVaultName(
  deps: ServerTokenCreateDeps,
  requested: string | undefined,
): Promise<
  | { ok: true; vaultName: string }
  | { ok: false; message: string; refusal?: VaultUnavailableError }
> {
  const refusal = deps.vaultRefusal?.(requested);
  if (refusal) return { ok: false, message: refusal.message, refusal };
  const available = await deps.listVaultNames();
  if (requested !== undefined) {
    if (!available.includes(requested)) {
      const hint = available.length > 0
        ? `Available vaults: ${available.join(", ")}`
        : "No vaults are configured. Create one with: swamp vault create <type> <name>";
      return {
        ok: false,
        message: `Vault '${requested}' is not configured. ${hint}`,
      };
    }
    return { ok: true, vaultName: requested };
  }
  if (available.length === 0) {
    return {
      ok: false,
      message: "No vaults are configured — the token plaintext must be " +
        "stored in a vault. Create one with: swamp vault create <type> <name>",
    };
  }
  if (available.length > 1) {
    return {
      ok: false,
      message: `Multiple vaults are configured (${
        available.join(", ")
      }). Pass --vault <name> to choose one.`,
    };
  }
  return { ok: true, vaultName: available[0] };
}

const TOKEN_DATA_NAME = "token-main";

/**
 * True when the request names a service principal. Other malformed principals
 * fall through to the mint method, which reports the parse error itself.
 */
function isServiceTokenRequest(principalId: string): boolean {
  try {
    return isServicePrincipal(parsePrincipal(principalId));
  } catch {
    return false;
  }
}

export async function* serverTokenCreate(
  ctx: LibSwampContext,
  deps: ServerTokenCreateDeps,
  input: ServerTokenCreateInput,
): AsyncGenerator<ServerTokenCreateEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.access.token.create",
      { "token.name": input.name },
      (async function* () {
        if (isServiceTokenRequest(input.principalId)) {
          yield {
            kind: "error" as const,
            error: validationFailed(
              `Principal "${input.principalId}" is a built-in service principal and cannot hold a credential`,
            ),
          };
          return;
        }
        const resolved = await resolveVaultName(deps, input.vaultName);
        if (!resolved.ok) {
          yield {
            kind: "error" as const,
            error: resolved.refusal
              ? {
                code: resolved.refusal.code,
                message: resolved.message,
                cause: resolved.refusal,
              }
              : validationFailed(resolved.message),
          };
          return;
        }
        const vaultName = resolved.vaultName;

        yield { kind: "minting" as const, name: input.name, vaultName };

        if (await deps.hasShadowedLiveToken(input.name)) {
          yield {
            kind: "error" as const,
            error: validationFailed(
              `Server token '${input.name}' already exists — revoke it or wait for expiry before re-minting`,
            ),
          };
          return;
        }

        let tokenRecord: Record<string, unknown> | undefined;
        for await (
          const event of deps.runMint({
            name: input.name,
            principalId: input.principalId,
            principalEmail: input.principalEmail,
            durationMs: input.durationMs,
            vaultName,
          })
        ) {
          if (event.kind === "error") {
            yield { kind: "error" as const, error: event.error };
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
          typeof tokenRecord.secretKey !== "string"
        ) {
          yield {
            kind: "error" as const,
            error: {
              code: "token_record_missing",
              message: `Mint completed but the '${TOKEN_DATA_NAME}' record ` +
                `for token '${input.name}' was not produced`,
            },
          };
          return;
        }

        const secretKey = tokenRecord.secretKey;

        yield {
          kind: "completed" as const,
          data: {
            name: input.name,
            principalId: input.principalId,
            expiresAt: tokenRecord.expiresAt as string,
            vaultRef: { vaultName, secretKey },
          },
        };
      })(),
    ));
}
