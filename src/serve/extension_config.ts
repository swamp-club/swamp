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

import type { z } from "zod";
import { parseExtensionConfig } from "../domain/extensions/extension_config.ts";
import type { SecretRedactor } from "../domain/secrets/secret_redactor.ts";
import { resolveSecret, type VaultSecretResolver } from "./webhook.ts";

export interface ExtensionConfigRequest {
  /** how messages name the extension, such as audit sink '@acme/x' */
  readonly subject: string;
  readonly config: Record<string, unknown>;
  readonly schema?: z.ZodTypeAny;
  readonly vault: VaultSecretResolver | undefined;
  /** learns every secret of the config before anything may repeat one */
  readonly redactor: SecretRedactor;
}

/** a serve.yaml config block with its references read, as the extension's schema delivers it */
export async function readExtensionConfig(
  request: ExtensionConfigRequest,
): Promise<Record<string, unknown>> {
  return parseExtensionConfig(
    request.subject,
    request.schema,
    await readConfigReferences(request),
    request.redactor,
  );
}

export async function readConfigReferences(
  { subject, vault, redactor, config }:
    & Omit<ExtensionConfigRequest, "schema" | "redactor">
    & { readonly redactor: Pick<SecretRedactor, "addSecret"> },
): Promise<Record<string, unknown>> {
  return await resolveReferences(config, async (reference) => {
    const secret = await resolveSecret(
      reference,
      vault,
      `${subject[0].toUpperCase()}${subject.slice(1)} config`,
    );
    redactor.addSecret(secret);
    return secret;
  }) as Record<string, unknown>;
}

const REFERENCE = /^@(env|file|vault)=/;

/** whether reading the config opens a vault */
export function readsVault(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith("@vault=");
  return typeof value === "object" && value !== null &&
    Object.values(value).some(readsVault);
}

export async function resolveReferences(
  value: unknown,
  resolve: (reference: string) => Promise<string>,
): Promise<unknown> {
  if (typeof value === "string") {
    return REFERENCE.test(value) ? await resolve(value) : value;
  }
  if (Array.isArray(value)) {
    return await Promise.all(value.map((v) => resolveReferences(v, resolve)));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([key, v]) =>
          [key, await resolveReferences(v, resolve)] as const
        ),
      ),
    );
  }
  return value;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
