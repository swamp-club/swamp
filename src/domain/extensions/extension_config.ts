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
import { UserError } from "../errors.ts";
import {
  extractDeliveredSensitiveValues,
  extractSensitiveFieldValues,
  maskRefusedIssues,
  schemaThrowMessage,
} from "../models/sensitive_field_extractor.ts";
import type { SecretRedactor } from "../secrets/secret_redactor.ts";

export function parseExtensionConfig(
  subject: string,
  schema: z.ZodTypeAny | undefined,
  config: Record<string, unknown>,
  redactor: SecretRedactor,
): Record<string, unknown> {
  if (!schema) return config;
  // a secret may be typed into serve.yaml rather than referenced
  for (const secret of extractSensitiveFieldValues(schema, config)) {
    redactor.addSecret(secret);
  }
  let reason: string;
  try {
    const parsed = schema.safeParse(config);
    if (parsed.success) {
      for (
        const secret of extractDeliveredSensitiveValues(
          schema,
          config,
          parsed.data,
        )
      ) {
        redactor.addSecret(secret);
      }
      return parsed.data as Record<string, unknown>;
    }
    reason = maskRefusedIssues(schema, config, parsed.error.issues)
      .map(({ path, message }) =>
        path.length > 0 ? `${path.join(".")}: ${message}` : message
      )
      .join("; ");
  } catch (error: unknown) {
    reason = schemaThrowMessage(error, schema, "config value");
  }
  throw new UserError(
    `Invalid config for ${subject}: ${redactor.redact(reason)}`,
  );
}

/** the call itself goes on: a caller whose late answer holds something open closes it */
export async function within<T>(
  promise: Promise<T>,
  ms: number,
  call: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${call} did not finish within ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
