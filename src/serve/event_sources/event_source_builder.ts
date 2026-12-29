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

import { UserError } from "../../domain/errors.ts";
import type { EventSource } from "../../domain/event_sources/event_source.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import { within } from "../../domain/extensions/extension_config.ts";
import { evaluateExtensionTypeTrust } from "../../domain/extensions/extension_type_trust.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { messageOf, readExtensionConfig } from "../extension_config.ts";
import {
  type VaultSecretResolver,
  WebhookEnvironmentError,
} from "../webhook.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";

const DEFAULT_CREATE_TIMEOUT_MS = 5_000;
const SHOWN_ERROR_LENGTH = 200;

export interface EventSourceBuilderDeps {
  /** loads the type, installing the extension that ships it when allowed */
  readonly resolveType: (type: string) => Promise<boolean>;
  /** read on every event, so a revoked collective stops at once */
  readonly trustedCollectives: () => readonly string[];
  /** opened for each build, so a source that starts again reads new secrets */
  readonly openVault: () => Promise<VaultSecretResolver | undefined>;
  readonly createTimeoutMs?: number;
}

export interface BuiltEventSource {
  readonly source: EventSource;
  /** the loaded create function: another one means the extension's code changed */
  readonly code: unknown;
  /** the collective that is no longer trusted, if any */
  readonly untrustedCollective: () => string | undefined;
  /** one short line of an error the extension raised, without the config's secrets */
  readonly shownError: (error: unknown) => string;
}

export type EventSourceBuild =
  | { readonly kind: "built"; readonly built: BuiltEventSource }
  /** operator: only a change by someone helps, so it is not tried again */
  | { readonly kind: "operator"; readonly message: string }
  | { readonly kind: "passing"; readonly message: string };

export function untrustedMessage(type: string, collective: string): string {
  return `event source '${type}' is from collective '${collective}', which this ` +
    `repository does not trust. Run 'swamp extension trust add ${collective}', ` +
    `then 'swamp serve reload'`;
}

/** the code a source of this type would run now; undefined when none is loaded */
export function currentEventSourceCode(type: string): unknown {
  return eventSourceTypeRegistry.get(type)?.create;
}

export async function buildEventSource(
  entry: EventSourceConfigEntry,
  deps: EventSourceBuilderDeps,
): Promise<EventSourceBuild> {
  const { type } = entry;
  let info: ReturnType<typeof eventSourceTypeRegistry.get>;
  try {
    info = await deps.resolveType(type)
      ? eventSourceTypeRegistry.get(type)
      : undefined;
  } catch (error) {
    return passing(`event source '${type}' could not be loaded`, error);
  }
  if (info === undefined) {
    return {
      kind: "operator",
      message: `event source '${type}' is not provided by any installed ` +
        `extension. Pull the extension that ships it, then run 'swamp serve reload'`,
    };
  }
  const { origin, create, configSchema } = info;
  const untrustedCollective = (): string | undefined => {
    const trust = evaluateExtensionTypeTrust(
      type,
      origin,
      deps.trustedCollectives(),
    );
    return trust.trusted ? undefined : trust.collective;
  };
  const collective = untrustedCollective();
  if (collective !== undefined) {
    return { kind: "operator", message: untrustedMessage(type, collective) };
  }

  const redactor = new SecretRedactor();
  const shownError = (error: unknown) =>
    shownLine(redactor.redact(messageOf(error)));
  let config: Record<string, unknown>;
  try {
    config = await readExtensionConfig({
      subject: `event source '${type}'`,
      config: structuredClone(entry.config ?? {}),
      schema: configSchema,
      vault: await deps.openVault(),
      redactor,
    });
  } catch (error) {
    return {
      kind: isOperatorError(error) ? "operator" : "passing",
      message: redactor.redact(messageOf(error)),
    };
  }

  const timeoutMs = deps.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
  try {
    const source = await within(
      (async () => await create(config))(),
      timeoutMs,
      "create",
    );
    if (typeof source?.run !== "function") {
      return {
        kind: "operator",
        message:
          `event source '${type}' is broken: its create must return an object with a run function`,
      };
    }
    return {
      kind: "built",
      built: { source, code: create, untrustedCollective, shownError },
    };
  } catch (error) {
    return {
      kind: "passing",
      message: `event source '${type}' could not be created: ${
        shownError(error)
      }`,
    };
  }
}

// a vault that could not answer keeps its own code on the error
function isOperatorError(error: unknown): boolean {
  return error instanceof UserError &&
    !(error instanceof WebhookEnvironmentError) &&
    !error.code?.startsWith("vault_");
}

function passing(message: string, error: unknown): EventSourceBuild {
  return {
    kind: "passing",
    message: `${message}: ${shownLine(messageOf(error))}`,
  };
}

function shownLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0].replace(/\p{C}/gu, "?");
  return line.length > SHOWN_ERROR_LENGTH
    ? `${line.slice(0, SHOWN_ERROR_LENGTH)}...`
    : line;
}
