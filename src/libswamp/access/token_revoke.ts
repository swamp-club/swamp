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
import { createServerTokenRunDeps } from "./run_deps.ts";
import {
  createServerTokenHolderDeps,
  resolveServerToken,
  serverTokenChangedUnderLock,
  serverTokenNotFound,
  type ServerTokenTarget,
  serverTokenTargetRefusal,
} from "./token_holders.ts";
import { SERVER_TOKEN_MODEL_TYPE } from "../../domain/models/access/server_token_model.ts";

export interface ServerTokenRevokeData {
  name: string;
  definitionId: string;
  /** shadowed when login with the name reaches another token */
  resolution: "current" | "shadowed";
  state: string;
  revokedAt?: string;
  alreadyRevoked: boolean;
}

export type ServerTokenRevokeEvent =
  | { kind: "revoking"; name: string }
  | { kind: "completed"; data: ServerTokenRevokeData }
  | { kind: "error"; error: SwampError };

export interface ServerTokenRevokeInput {
  /** a token name or a definition id */
  name: string;
  /** the definition whose lock the caller holds; another one is refused */
  lockedDefinitionId?: string;
}

export interface ServerTokenRevokeDeps {
  resolveToken: (idOrName: string) => Promise<ServerTokenTarget>;
  runRevoke: (
    token: { id: string; name: string },
  ) => AsyncIterable<ModelMethodRunEvent>;
}

export async function createServerTokenRevokeDeps(
  ctx: LibSwampContext,
  repoDir: string,
  repoContext: RepositoryContext,
): Promise<ServerTokenRevokeDeps> {
  const runDeps = await createServerTokenRunDeps(repoDir, repoContext, {
    definitionType: SERVER_TOKEN_MODEL_TYPE,
  });
  const holderDeps = createServerTokenHolderDeps(repoContext);
  return {
    resolveToken: (idOrName) => resolveServerToken(holderDeps, idOrName),
    // by id, since another definition may have the name
    runRevoke: (token) =>
      modelMethodRun(ctx, runDeps, {
        unmasked: true,
        modelIdOrName: token.id,
        byId: true,
        expectedName: token.name,
        lockedDefinitionId: token.id,
        methodName: "revoke",
        inputs: {},
        lastEvaluated: false,
      }),
  };
}

const TOKEN_DATA_NAME = "token-main";

export async function* serverTokenRevoke(
  ctx: LibSwampContext,
  deps: ServerTokenRevokeDeps,
  input: ServerTokenRevokeInput,
): AsyncGenerator<ServerTokenRevokeEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.access.token.revoke",
      { "token.name": input.name },
      (async function* () {
        yield { kind: "revoking" as const, name: input.name };

        const token = await deps.resolveToken(input.name);
        if (token.kind !== "found") {
          yield {
            kind: "error" as const,
            error: serverTokenTargetRefusal(token, input.name),
          };
          return;
        }
        if (
          input.lockedDefinitionId !== undefined &&
          token.id !== input.lockedDefinitionId
        ) {
          yield {
            kind: "error" as const,
            error: serverTokenChangedUnderLock(input.name),
          };
          return;
        }
        const revoked = {
          name: token.name,
          definitionId: token.id,
          resolution: token.resolution,
        };

        let tokenRecord: Record<string, unknown> | undefined;
        let completed = false;
        for await (const event of deps.runRevoke(token)) {
          if (event.kind === "error") {
            const error = event.error.code === "model_not_found"
              ? serverTokenNotFound(input.name)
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

        if (tokenRecord === undefined) {
          yield {
            kind: "completed" as const,
            data: {
              ...revoked,
              state: "revoked",
              alreadyRevoked: true,
            },
          };
          return;
        }

        yield {
          kind: "completed" as const,
          data: {
            ...revoked,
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
