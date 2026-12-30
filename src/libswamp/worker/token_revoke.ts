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
import type { SwampError } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { modelMethodRun, type ModelMethodRunEvent } from "../models/run.ts";
import type { RepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { createWorkerModelRunDeps } from "./run_deps.ts";
import { ENROLLMENT_TOKEN_MODEL_TYPE } from "../../domain/models/worker/enrollment_token_model.ts";

export interface WorkerTokenRevokeData {
  name: string;
  state: string;
  revokedAt?: string;
  alreadyRevoked: boolean;
  /**
   * Workers the orchestrator disconnected because they were enrolled on the
   * token. Set only when the revoke ran through `swamp serve`; a local
   * revoke cannot see the live pool.
   */
  disconnectedWorkers?: string[];
}

export type WorkerTokenRevokeEvent =
  | { kind: "revoking"; name: string }
  | { kind: "completed"; data: WorkerTokenRevokeData }
  | { kind: "error"; error: SwampError };

export interface WorkerTokenRevokeInput {
  name: string;
}

export interface WorkerTokenRevokeDeps {
  /** by type as well as name, so another behavior with the name is never revoked */
  findTokenDefinition: (
    name: string,
  ) => Promise<{ id: string; name: string } | null>;
  runRevoke: (
    token: { id: string; name: string },
  ) => AsyncIterable<ModelMethodRunEvent>;
}

export async function createWorkerTokenRevokeDeps(
  ctx: LibSwampContext,
  repoDir: string,
  repoContext: RepositoryContext,
  options?: { vaultsDir?: string },
): Promise<WorkerTokenRevokeDeps> {
  const runDeps = await createWorkerModelRunDeps(repoDir, repoContext, {
    vaultsDir: options?.vaultsDir,
    definitionType: ENROLLMENT_TOKEN_MODEL_TYPE,
  });
  return {
    findTokenDefinition: async (name) => {
      const definition = await repoContext.definitionRepo.findByName(
        ENROLLMENT_TOKEN_MODEL_TYPE,
        name,
      );
      return definition ? { id: definition.id, name: definition.name } : null;
    },
    // by name through the typed lookup, refused if it no longer resolves to
    // the definition found above; a bare id would be matched as a name first
    runRevoke: (token) =>
      modelMethodRun(ctx, runDeps, {
        unmasked: true,
        modelIdOrName: token.name,
        lockedDefinitionId: token.id,
        methodName: "revoke",
        inputs: {},
        lastEvaluated: false,
      }),
  };
}

const TOKEN_DATA_NAME = "token-main";

function notFoundError(name: string): SwampError {
  return {
    code: "model_not_found",
    message: `Enrollment token '${name}' not found. ` +
      "Use 'swamp worker token list' to see existing tokens.",
  };
}

export async function* workerTokenRevoke(
  ctx: LibSwampContext,
  deps: WorkerTokenRevokeDeps,
  input: WorkerTokenRevokeInput,
): AsyncGenerator<WorkerTokenRevokeEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.worker.token.revoke",
      { "token.name": input.name },
      (async function* () {
        yield { kind: "revoking" as const, name: input.name };

        const token = await deps.findTokenDefinition(input.name);
        if (token === null) {
          yield {
            kind: "error" as const,
            error: notFoundError(input.name),
          };
          return;
        }

        let tokenRecord: Record<string, unknown> | undefined;
        let completed = false;
        for await (const event of deps.runRevoke(token)) {
          if (event.kind === "error") {
            const error = event.error.code === "model_not_found"
              ? notFoundError(input.name)
              : event.error;
            yield { kind: "error" as const, error };
            return;
          }
          if (event.kind === "completed") {
            completed = true;
            tokenRecord = event.run.dataArtifacts.find(
              (artifact) => artifact.name === TOKEN_DATA_NAME,
            )?.attributes;
          }
        }

        if (!completed) {
          yield {
            kind: "error" as const,
            error: {
              code: "revoke_incomplete",
              message:
                `Revoke of token '${input.name}' ended without completing`,
            },
          };
          return;
        }

        // The revoke method skips the write when the token is already
        // revoked — no token-main artifact means a no-op revocation.
        if (tokenRecord === undefined) {
          yield {
            kind: "completed" as const,
            data: {
              name: input.name,
              state: "revoked",
              alreadyRevoked: true,
            },
          };
          return;
        }

        yield {
          kind: "completed" as const,
          data: {
            name: input.name,
            state: typeof tokenRecord.state === "string"
              ? tokenRecord.state
              : "revoked",
            revokedAt: typeof tokenRecord.revokedAt === "string"
              ? tokenRecord.revokedAt
              : undefined,
            alreadyRevoked: false,
          },
        };
      })(),
    ));
}
