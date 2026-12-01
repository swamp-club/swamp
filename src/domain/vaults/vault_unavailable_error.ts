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

/**
 * a vault that is configured but has no usable provider; its message reaches
 * serve clients and workers, so provider text stays in reason and cause
 */
export class VaultUnavailableError extends UserError {
  declare readonly code: VaultUnavailableCode;

  private constructor(
    readonly vaultName: string,
    readonly vaultType: string,
    code: VaultUnavailableCode,
    message: string,
    cause: unknown,
  ) {
    super(message, code);
    this.name = "VaultUnavailableError";
    this.cause = cause;
  }

  static typeUnavailable(
    vaultName: string,
    vaultType: string,
    cause: unknown,
  ): VaultUnavailableError {
    return new VaultUnavailableError(
      vaultName,
      vaultType,
      VAULT_TYPE_UNAVAILABLE_CODE,
      `Vault '${vaultName}' exists, but its type '${vaultType}' is not available. ` +
        `Pull the extension that provides it (swamp extension pull <extension>), ` +
        `run 'swamp doctor extensions' if it is already installed, or correct ` +
        `the type in the vault's config.`,
      cause,
    );
  }

  static loadFailed(
    vaultName: string,
    vaultType: string,
    cause: unknown,
  ): VaultUnavailableError {
    return new VaultUnavailableError(
      vaultName,
      vaultType,
      VAULT_LOAD_FAILED_CODE,
      `Vault '${vaultName}' exists, but its type '${vaultType}' could not load it. ` +
        `The reason is logged as a warning. Check the vault's config with ` +
        `'swamp vault get ${vaultName}' and repair it with ` +
        `'swamp vault edit ${vaultName}'.`,
      cause,
    );
  }

  get reason(): string {
    return this.cause instanceof Error
      ? this.cause.message
      : String(this.cause);
  }
}

/** by class: a load failure's reason is provider text that may say "not found" */
export function isVaultUnavailableError(
  error: unknown,
): error is VaultUnavailableError {
  return error instanceof VaultUnavailableError;
}
