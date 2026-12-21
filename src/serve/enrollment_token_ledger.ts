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
  createResourceReader,
  createResourceWriter,
} from "../domain/models/data_writer.ts";
import {
  ENROLLMENT_TOKEN_MODEL_TYPE,
  type EnrollmentToken,
  enrollmentTokenModel,
  parseStoredToken,
  type RedeemArgs,
  redeemedToken,
  TOKEN_DATA_NAME,
} from "../domain/models/worker/enrollment_token_model.ts";
import { withoutVaultAccess } from "../domain/vaults/run_vault_access.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { withSpan } from "../infrastructure/tracing/mod.ts";

export type RedeemResult =
  | { readonly token: EnrollmentToken }
  | { readonly refused: unknown };

export interface EnrollmentTokenRedeemer {
  /**
   * redeems in order and answers each in its place; a refusal does not affect
   * the others, and only a fault that stops them all throws
   */
  redeem(
    tokenName: string,
    definitionId: string,
    redeems: readonly RedeemArgs[],
  ): Promise<RedeemResult[]>;
}

/** redeems without a method run; the caller holds the token write ordering */
export class EnrollmentTokenLedger implements EnrollmentTokenRedeemer {
  readonly #repoContext: Pick<
    RepositoryContext,
    "definitionRepo" | "unifiedDataRepo" | "markDirty" | "commitLog"
  >;
  readonly #readSecret: (
    vaultName: string,
    secretKey: string,
  ) => Promise<string>;

  constructor(
    repoContext: Pick<
      RepositoryContext,
      "definitionRepo" | "unifiedDataRepo" | "markDirty" | "commitLog"
    >,
    readSecret: (vaultName: string, secretKey: string) => Promise<string>,
  ) {
    this.#repoContext = repoContext;
    this.#readSecret = readSecret;
  }

  redeem(
    tokenName: string,
    definitionId: string,
    redeems: readonly RedeemArgs[],
  ): Promise<RedeemResult[]> {
    return withSpan(
      "swamp.serve.enrollment_token.redeem",
      { "swamp.enrollment.redeems": redeems.length },
      () =>
        withoutVaultAccess(() =>
          this.#redeem(tokenName, definitionId, redeems)
        ),
    );
  }

  async #redeem(
    tokenName: string,
    definitionId: string,
    redeems: readonly RedeemArgs[],
  ): Promise<RedeemResult[]> {
    const definition = await this.#repoContext.definitionRepo.findByName(
      ENROLLMENT_TOKEN_MODEL_TYPE,
      tokenName,
    );
    if (definition === null || definition.id !== definitionId) {
      throw new Error(
        `The definition of enrollment token '${tokenName}' changed while it was redeemed`,
      );
    }
    const repo = this.#repoContext.unifiedDataRepo;
    const resources = enrollmentTokenModel.resources!;
    // committed before this returns, so it is inside the caller's turn
    return await runInRootUnitOfWork(
      this.#repoContext,
      { flush: undefined },
      async () => {
        const read = createResourceReader(
          repo,
          ENROLLMENT_TOKEN_MODEL_TYPE,
          definition.id,
          undefined,
          undefined,
          resources,
        );
        const token = parseStoredToken(tokenName, await read(TOKEN_DATA_NAME));
        const secrets = new Map<string, Promise<string>>();
        const readSecret = (secretKey: string) => {
          let secret = secrets.get(secretKey);
          if (secret === undefined) {
            secret = this.#readSecret(token.vaultName, secretKey);
            secrets.set(secretKey, secret);
          }
          return secret;
        };
        let next = token;
        const results: RedeemResult[] = [];
        for (const args of redeems) {
          try {
            next = await redeemedToken(
              tokenName,
              next,
              args,
              new Date(),
              readSecret,
            ) ?? next;
            results.push({ token: next });
          } catch (refused) {
            results.push({ refused });
          }
        }
        if (next === token) return results;
        const { writeResource } = createResourceWriter(
          repo,
          ENROLLMENT_TOKEN_MODEL_TYPE,
          definition.id,
          resources,
          undefined,
          undefined,
          definition.tags,
          undefined,
          definition.name,
        );
        await writeResource("token", TOKEN_DATA_NAME, next);
        return results;
      },
    );
  }
}
