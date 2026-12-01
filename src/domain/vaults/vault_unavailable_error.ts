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

import { UserError } from "../errors.ts";

export const VAULT_TYPE_UNAVAILABLE_CODE = "vault_type_unavailable";
export const VAULT_LOAD_FAILED_CODE = "vault_load_failed";

export type VaultUnavailableCode =
  | typeof VAULT_TYPE_UNAVAILABLE_CODE
  | typeof VAULT_LOAD_FAILED_CODE;

/** the factory has no provider for a vault's type */
export class UnsupportedVaultTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedVaultTypeError";
  }
}

/** a vault that is configured but has no usable provider */
export class VaultUnavailableError extends UserError {
  declare readonly code: VaultUnavailableCode;

  private constructor(
    readonly vaultName: string,
    readonly vaultType: string,
    /** safe to send to a serve client: holds no provider text */
    readonly clientMessage: string,
    code: VaultUnavailableCode,
    message: string,
    cause: unknown,
  ) {
    super(message, code);
    this.name = "VaultUnavailableError";
    this.cause = cause;
  }

  static fromLoadFailure(
    vaultName: string,
    vaultType: string,
    cause: unknown,
  ): VaultUnavailableError {
    if (cause instanceof UnsupportedVaultTypeError) {
      const message =
        `Vault '${vaultName}' exists, but its type '${vaultType}' is not available. ` +
        `Pull the extension that provides it (swamp extension pull <extension>), ` +
        `or run 'swamp doctor extensions' if it is already installed.`;
      return new VaultUnavailableError(
        vaultName,
        vaultType,
        message,
        VAULT_TYPE_UNAVAILABLE_CODE,
        message,
        cause,
      );
    }
    const summary =
      `Vault '${vaultName}' exists, but its type '${vaultType}' could not load it`;
    const fix =
      `Check its config with 'swamp vault get ${vaultName}' and repair it with ` +
      `'swamp vault edit ${vaultName}'.`;
    const reason = cause instanceof Error ? cause.message : String(cause);
    return new VaultUnavailableError(
      vaultName,
      vaultType,
      `${summary}. ${fix}`,
      VAULT_LOAD_FAILED_CODE,
      `${summary}: ${reason}\n${fix}`,
      cause,
    );
  }
}

/**
 * callers classify by class, never by message: a load failure's reason is
 * provider text that may say "not found"
 */
export function isVaultUnavailableError(
  error: unknown,
): error is VaultUnavailableError {
  return error instanceof VaultUnavailableError;
}
