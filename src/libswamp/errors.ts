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

import { errorPaths, markErrorPaths, UserError } from "../domain/errors.ts";
import type { UnreadableFilesText } from "./unreadable_definitions.ts";
import {
  carryModelWording,
  markModelWording,
  type WordedText,
  wordedText,
} from "../domain/behavior_wording.ts";
import { isLapsedServeRequest } from "../domain/datastore_v3/writer_lease.ts";
import {
  isDatastoreOutage,
  MAX_OUTAGE_CAUSE_DEPTH,
} from "../infrastructure/datastore_v3/datastore_outage.ts";

export interface SwampError {
  readonly code: string;
  readonly message: string;
  readonly cause?: Error;
  readonly details?: unknown;
}

/**
 * some libswamp functions throw a SwampError (a plain object) rather than an
 * Error; this is a shape check, and Error instances are excluded even with a
 * string code, so provider errors keep their own handling
 */
export function isSwampError(value: unknown): value is SwampError {
  return typeof value === "object" && value !== null &&
    !(value instanceof Error) &&
    typeof (value as Record<string, unknown>).code === "string" &&
    typeof (value as Record<string, unknown>).message === "string";
}

export function notAuthenticated(): SwampError {
  return {
    code: "not_authenticated",
    message: "Not authenticated. Run 'swamp auth login' to sign in.",
  };
}

/** stored credentials that hold identity but no key */
export function noStoredLoginKey(): SwampError {
  return {
    code: "not_authenticated",
    message:
      "Not authenticated. auth.json holds identity cached from an earlier " +
      "SWAMP_API_KEY, SWAMP_API_KEY_FILE or --club-api-key-file run, but no " +
      "login key. Run 'swamp auth login' to sign in, set the API key source " +
      "again, or run 'swamp auth logout' to remove the file.",
  };
}

export function invalidApiKey(): SwampError {
  return {
    code: "invalid_api_key",
    message:
      "Stored API key is no longer valid. Run 'swamp auth login' to re-authenticate.",
  };
}

export function cancelled(cause?: Error): SwampError {
  return {
    code: "cancelled",
    message: "Operation was cancelled.",
    cause,
  };
}

export function notFound(entityType: string, idOrName: string): SwampError {
  return {
    code: "not_found",
    message: `${entityType} not found: ${idOrName}`,
    details: { entityType, idOrName },
  };
}

export function wordedSwampError(
  code: string,
  worded: WordedText,
  details?: unknown,
  cause?: Error,
): SwampError {
  const error: SwampError = {
    code,
    message: worded.text,
    ...(details === undefined ? {} : { details }),
    ...(cause === undefined ? {} : { cause }),
  };
  return markModelWording(error, worded.modelText);
}

export function behaviorNotFound(
  idOrName: string,
  modelType?: string,
): SwampError {
  return wordedSwampError(
    "not_found",
    modelType === undefined
      ? wordedText((w) => `${w.Noun} not found: ${idOrName}`)
      : wordedText((w) =>
        `${w.Noun} not found: ${idOrName} of type ${modelType}`
      ),
    {
      entityType: "Model",
      idOrName,
      ...(modelType !== undefined && { modelType }),
    },
  );
}

export function ambiguousBehavior(
  name: string,
  owners: readonly { modelType: string; modelId: string }[],
): SwampError {
  const listed = owners.map((o) => `${o.modelId} (${o.modelType})`).join(", ");
  return wordedSwampError(
    "validation_failed",
    wordedText((w) =>
      `No ${w.noun} definition is named ${name}, and its data is recorded ` +
      `under ${owners.length} ${w.noun} ids: ${listed}. Pass one of the ids ` +
      `instead of the name.`
    ),
    { name, owners: owners.map((o) => ({ ...o })) },
  );
}

export function ambiguousBehaviorType(
  name: string,
  owners: readonly { modelType: string; modelId: string }[],
): SwampError {
  const types = owners.map((o) => o.modelType).join(", ");
  return wordedSwampError(
    "validation_failed",
    wordedText((w) =>
      `${w.Noun}s of several types are named ${name} (${types}). Pass ` +
      "--behavior-type (modelType on serve's data requests) to choose one."
    ),
    { name, owners: owners.map((o) => ({ ...o })) },
  );
}

export function behaviorOrphaned(
  idOrName: string,
  owners: readonly { modelType: string; modelId: string; modelName: string }[],
  // reconnect refuses a v3 datastore, so there only the prune is named
  reconnectable = true,
  // the definition may be on a datastore this checkout could not reach, so
  // nothing that deletes data is suggested
  datastoreUnchecked = false,
  // one of these files may hold the definition, so nothing that deletes data
  // is suggested
  unreadable?: UnreadableFilesText,
): SwampError {
  const byId = owners.some((o) => o.modelId === idOrName);
  const name = owners[0]?.modelName ?? idOrName;
  const listed = owners.map((o) => `${o.modelId} (${o.modelType})`).join(", ");
  return wordedSwampError(
    "behavior_orphaned",
    wordedText((w) =>
      (byId
        ? `No ${w.noun} definition holds id ${idOrName}, but data for ` +
          `${name} (${owners[0].modelType}) is recorded under it. `
        : `No ${w.noun} definition is named ${idOrName}, but its data is ` +
          `recorded under ${listed}, which no definition holds. `) +
      (unreadable !== undefined
        ? `The definition may be in a file that could not be read: ` +
          `${unreadable.text}. Fix or restore each file, then run the ` +
          `command again.`
        : datastoreUnchecked
        ? `This checkout could not reach the datastore, so the definition ` +
          `may be there: run the command again once the datastore is reachable.`
        : reconnectable
        ? `Run 'swamp ${w.noun} reconnect ${name}${
          owners.length > 1 ? " --id <id>" : ""
        }' to bind the name to that id, or 'swamp data prune' to delete ` +
          `that data and start afresh.`
        : `Do not run 'swamp data prune' until you know whose data this is. ` +
          `With --include-others, or without a team, it deletes data that ` +
          `has no definition, for everyone, and this may be a teammate's ` +
          `work or your own whose definition was refused. ` +
          `'swamp datastore status' lists offline work still kept in this ` +
          `checkout, but not a definition refused while online, and ` +
          `'swamp data prune --dry-run --json' lists what a prune would ` +
          `delete, what it would leave out, and who recorded it where a team ` +
          `shares the datastore. If it is a teammate's, ask whoever ran it: they may be ` +
          `able to bring the ${w.noun} back. To start afresh without ` +
          `deleting it, use another name.`)
    ),
    {
      idOrName,
      owners: owners.map((o) => ({ ...o })),
      ...(datastoreUnchecked ? { datastoreUnchecked } : {}),
    },
    unreadable &&
      markErrorPaths(new UserError(unreadable.text), unreadable.paths),
  );
}

export function behaviorTypeNotFound(type: string): SwampError {
  return wordedSwampError(
    "not_found",
    wordedText((w) => `${w.Noun} type not found: ${type}`),
    { entityType: "Model type", idOrName: type },
  );
}

export function alreadyExists(entityType: string, name: string): SwampError {
  return {
    code: "already_exists",
    message: `${entityType} already exists: ${name}`,
    details: { entityType, name },
  };
}

export function forbidden(message: string): SwampError {
  return {
    code: "forbidden",
    message,
  };
}

// non-enumerable, so JSON output and serve replies never see it
const DATA_SERVICE_FALLBACK = Symbol("swamp.dataServiceFallback");

/** a data service's refusal; only the lifecycle reservation keeps its own code */
export function dataServiceError(error: unknown): SwampError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof UserError && error.code === "lifecycle_reserved") {
    return { code: error.code, message };
  }
  return Object.defineProperty(
    validationFailed(message),
    DATA_SERVICE_FALLBACK,
    {
      value: true,
      enumerable: false,
    },
  );
}

/** a dataServiceError code that names no stable cause, so the CLI prints none */
export function isDataServiceFallback(error: SwampError): boolean {
  return Object.hasOwn(error, DATA_SERVICE_FALLBACK);
}

export function validationFailed(
  message: string,
  details?: unknown,
): SwampError {
  return {
    code: "validation_failed",
    message,
    details,
  };
}

/** the outages v3 teardown reads as storage it could not reach */
function hasOutageCode(error: Error): error is Error & { code: string } {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" &&
    (code.startsWith("datastore_v3_") || code.startsWith("serve_"));
}

/**
 * when the chain holds a datastore or serve outage, its outermost error coded
 * as one, whose code a wrapper of the chain reports
 */
export function datastoreOutageOf(
  error: unknown,
): (Error & { code: string }) | undefined {
  const chain: Error[] = [];
  let current = error;
  for (
    let depth = 0;
    depth < MAX_OUTAGE_CAUSE_DEPTH && current instanceof Error;
    depth++
  ) {
    chain.push(current);
    current = current.cause;
  }
  if (!chain.some(isDatastoreOutage)) return undefined;
  return chain.find(hasOutageCode);
}

/**
 * paths marked on the SwampError's cause carry over, so telemetry can still
 * remove them exactly. A datastore or serve outage in the cause is kept, so
 * teardown and the exit code see it, and its code is reported
 */
export function userErrorFromSwampError(error: SwampError): UserError {
  const outage = datastoreOutageOf(error.cause);
  const userError = new UserError(error.message, outage?.code ?? error.code);
  if (outage !== undefined) {
    userError.cause = error.cause;
    // the wrapper exits and is hinted as the lapsed request it carries
    if (isLapsedServeRequest(outage)) {
      Object.defineProperty(userError, "lapsedServeRequest", { value: true });
    }
  }
  return carryModelWording(
    error,
    markErrorPaths(userError, errorPaths(error.cause)),
  );
}
