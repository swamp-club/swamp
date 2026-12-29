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
import {
  EVENT_SOURCE_CREATE_TIMEOUT_MS,
  type EventSource,
} from "../../domain/event_sources/event_source.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import {
  parseExtensionConfig,
  within,
} from "../../domain/extensions/extension_config.ts";
import { evaluateExtensionTypeTrust } from "../../domain/extensions/extension_type_trust.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { messageOf, readConfigReferences } from "../extension_config.ts";
import { publishBundle } from "../bundle_publisher.ts";
import {
  type VaultSecretResolver,
  WebhookEnvironmentError,
} from "../webhook.ts";
import type { EventSourceConfigEntry } from "./event_source_config.ts";
import {
  type EventSourcePlacement,
  WorkerEventSource,
} from "./worker_event_source.ts";

const SHOWN_ERROR_LENGTH = 200;

export interface EventSourceBuilderDeps {
  /** loads the type, installing the extension that ships it when allowed */
  readonly resolveType: (type: string) => Promise<boolean>;
  /** read on every event, so a revoked collective stops at once */
  readonly trustedCollectives: () => readonly string[];
  /** opened for each build, so a source that starts again reads new secrets */
  readonly openVault: () => Promise<VaultSecretResolver | undefined>;
  readonly createTimeoutMs?: number;
  /** undefined for a source that runs in serve */
  readonly placement?: (
    entry: EventSourceConfigEntry,
  ) => EventSourcePlacement | undefined;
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
  const placement = deps.placement?.(entry);
  const subject = `event source '${type}'`;
  const secrets: string[] = [];
  let given: Record<string, unknown>;
  let config: Record<string, unknown>;
  try {
    given = await readConfigReferences({
      subject,
      config: structuredClone(entry.config ?? {}),
      vault: await deps.openVault(),
      redactor: {
        addSecret: (secret) => {
          secrets.push(secret);
          redactor.addSecret(secret);
        },
      },
    });
    // what the worker gets is JSON, so that is what is checked here
    if (placement !== undefined) given = JSON.parse(JSON.stringify(given));
    config = parseExtensionConfig(subject, configSchema, given, redactor);
  } catch (error) {
    return {
      kind: isOperatorError(error) ? "operator" : "passing",
      message: redactor.redact(messageOf(error)),
    };
  }

  if (placement !== undefined) {
    if (info.bundleSourceFactory === undefined) {
      return {
        kind: "operator",
        message: `${subject} cannot run on a worker: it has no bundle to ship`,
      };
    }
    try {
      const bundleFingerprint = await publishBundle(placement.bundles, {
        type,
        bundleSource: info.bundleSourceFactory,
        filesRoot: info.extensionFilesRoot,
        readDeclaredAssets: info.readExtensionDeclaredAssets,
      });
      const source = new WorkerEventSource({
        name: entry.name,
        type,
        placement,
        bundleFingerprint,
        config: { config: given, secrets },
      });
      return {
        kind: "built",
        built: { source, code: create, untrustedCollective, shownError },
      };
    } catch (error) {
      return passing(`${subject} could not be bundled for a worker`, error);
    }
  }

  const timeoutMs = deps.createTimeoutMs ?? EVENT_SOURCE_CREATE_TIMEOUT_MS;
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
