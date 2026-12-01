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
export const VAULT_CONFIG_UNREADABLE_CODE = "vault_config_unreadable";

export type VaultUnavailableCode =
  | typeof VAULT_TYPE_UNAVAILABLE_CODE
  | typeof VAULT_LOAD_FAILED_CODE
  | typeof VAULT_CONFIG_UNREADABLE_CODE;

const CONFIG_UNREADABLE_FIX =
  `The process that loaded the vaults logs the cause as a warning; ` +
  `repair the file with 'swamp vault edit <id> --type <type>'.`;

export class UnsupportedVaultTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedVaultTypeError";
  }
}

/** the message reaches serve clients: provider text and paths stay in cause */
export class VaultUnavailableError extends UserError {
  declare readonly code: VaultUnavailableCode;

  private constructor(
    /** undefined when no vault was named */
    readonly vaultName: string | undefined,
    /** undefined when the vault's own file was not read */
    readonly vaultType: string | undefined,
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
        `a mistyped type in the vault's YAML file.`,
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
        `The process that loaded the vault logs the reason as a warning. Check the vault's config with ` +
        `'swamp vault get ${vaultName}' and repair it with ` +
        `'swamp vault edit ${vaultName}'.`,
      cause,
    );
  }

  static configUnreadable(
    vaultName: string,
    cause: unknown,
  ): VaultUnavailableError {
    return new VaultUnavailableError(
      vaultName,
      undefined,
      VAULT_CONFIG_UNREADABLE_CODE,
      `Vault '${vaultName}' is not loaded, and it may be in a vault file ` +
        `that could not be read. ${CONFIG_UNREADABLE_FIX}`,
      cause,
    );
  }

  static noImplicitChoice(cause: unknown): VaultUnavailableError {
    return new VaultUnavailableError(
      undefined,
      undefined,
      VAULT_CONFIG_UNREADABLE_CODE,
      `No vault was named, and none is chosen while a vault file could not ` +
        `be read. Name a vault, set defaultVault in .swamp.yaml to one that ` +
        `loads, or repair the file. ${CONFIG_UNREADABLE_FIX}`,
      cause,
    );
  }

  get reason(): string {
    return this.cause instanceof Error
      ? this.cause.message
      : String(this.cause);
  }
}

export function isVaultUnavailableError(
  error: unknown,
): error is VaultUnavailableError {
  return error instanceof VaultUnavailableError;
}
