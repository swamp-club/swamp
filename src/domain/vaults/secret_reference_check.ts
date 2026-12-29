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

import type {
  SecretBagRegistry,
  SecretReference,
} from "./secret_bag_registry.ts";
import { VaultAccessDeniedError } from "./run_vault_access.ts";
import { isSecretNotFoundError } from "./secret_not_found_error.ts";
import {
  oneLineReason,
  secretReferenceError,
  SecretReferenceUnavailableError,
  SecretReferenceUncheckedError,
} from "./secret_reference_errors.ts";
import type { VaultService } from "./vault_service.ts";

export const PROBE_PURPOSE = "expression:vault-check";

export interface ProbeRedactor {
  addSecret(value: string): void;
  addShownSecret(value: string): void;
}

/**
 * every call authorizes a read under the run's vault access; the provider is
 * asked once per run tree via the registry memo, with has() where offered so no
 * value is read, else one probe whose value goes to the redactor and is kept
 * for the reference's first load
 */
export async function checkSecretReference(
  vaultService: VaultService,
  reference: SecretReference,
  options: {
    registry: SecretBagRegistry;
    redactor?: ProbeRedactor;
    call: string;
    location: string;
  },
): Promise<void> {
  const { vaultName, key } = reference;
  const context =
    `Failed to resolve vault expression ${options.call} (at ${options.location})`;
  try {
    await vaultService.authorizeRead(vaultName, key);
    const configured = vaultService.getVaultNames().includes(vaultName);
    await options.registry.confirmExists(reference, async () => {
      try {
        if (vaultService.supportsExistenceCheck(vaultName)) {
          if (!await vaultService.has(vaultName, key)) {
            throw new SecretReferenceUnavailableError(
              reference,
              options.call,
              options.location,
            );
          }
          return;
        }
        const probed = await vaultService.get(vaultName, key, PROBE_PURPOSE);
        // the load that delivers it knows whether stored data must mask it too
        options.redactor?.addShownSecret(probed);
        options.registry.holdProbedValue(reference, probed);
      } catch (error) {
        // A store's not-found is an answer; only a provider failing to answer is unchecked.
        if (
          !configured || error instanceof SecretReferenceUnavailableError ||
          error instanceof VaultAccessDeniedError ||
          isSecretNotFoundError(error)
        ) {
          throw error;
        }
        throw new SecretReferenceUncheckedError(
          reference,
          options.location,
          oneLineReason(error),
          context,
        );
      }
    });
  } catch (error) {
    if (error instanceof SecretReferenceUncheckedError) throw error;
    throw secretReferenceError(context, error, reference);
  }
}
