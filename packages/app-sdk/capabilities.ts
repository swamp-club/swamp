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
  decideFileRequest,
  FILE_LIST_REQUEST,
  FILE_READ_REQUEST,
  FILES_CAPABILITY,
} from "./repo_files.ts";

/** A read an app can ask an operator for. */
export const APP_READ_CAPABILITIES = [
  "runs:read",
  "data:read",
  "catalog:read",
  "health:read",
  "workers:read",
  "federation:read",
  "files:read",
] as const;

export type AppReadCapability = typeof APP_READ_CAPABILITIES[number];

/** A browser device the dashboard uses for an app; none maps to a serve request. */
export const APP_DEVICE_CAPABILITIES = [
  "microphone",
  "clipboard:write",
  "downloads:write",
] as const;

export type AppDeviceCapability = typeof APP_DEVICE_CAPABILITIES[number];

export type AppCapability = AppReadCapability | AppDeviceCapability;

/**
 * @deprecated No read is gated any more; `federation:read` is in
 * `APP_READ_CAPABILITIES` from platform 1.6. Kept so the platform surface only adds.
 */
export const GATED_APP_READ_CAPABILITIES = [] as const;

/** @deprecated See `GATED_APP_READ_CAPABILITIES`. */
export type GatedAppReadCapability = never;

/** Requests each capability lets through; anything absent is refused. */
export const CAPABILITY_REQUESTS: Readonly<
  Record<AppReadCapability, readonly string[]>
> = {
  "runs:read": [
    "workflow.run.search",
    "workflow.run.summary",
    "workflow.history.get",
    "workflow.history.logs",
    "workflow.history.search",
    "model.usage.summary",
    // live events of a run serve already lets the viewer start
    "run.attach",
  ],
  "data:read": [
    "data.get",
    "data.query",
    "data.search",
    "data.versions",
    // the behavior's _lifecycle versions, so the same grant as data.versions
    "model.lifecycle.history",
    "model.output.search",
    // only changes to data the viewer could read anyway, never content
    "data.subscribe",
  ],
  "catalog:read": [
    "workflow.search",
    "workflow.get",
    "model.search",
    "model.get",
  ],
  "health:read": [],
  "workers:read": ["worker.list"],
  "federation:read": ["federation.member.list", "federation.member.get"],
  // only paths the app's files: patterns match; see decideFileRequest
  "files:read": [FILE_READ_REQUEST, FILE_LIST_REQUEST],
};

/** The one write an app can be granted, for the workflows it names. */
export const RUN_REQUEST = "workflow.run";

/** The other write: methods of the behaviors it names. */
export const METHOD_REQUEST = "model.method.run";

/** Stops following a request, not the run; allowed for an app's own requests. */
export const CANCEL_REQUEST = "cancel";

/** Answers the version handshake, which names nothing. */
export const ALWAYS_ALLOWED_REQUESTS: readonly string[] = ["server.version"];

/** The type is pinned: a request can name its own type, and `command/shell` under a listed name would run anything. */
export interface AppMethodGrant {
  /** Absent: every behavior of `type` (from platform 1.10). */
  readonly behavior?: string;
  readonly type: string;
  readonly methods: readonly string[];
}

export interface AppGrant {
  readonly capabilities: readonly string[];
  readonly run: readonly string[];
  readonly methods: readonly AppMethodGrant[];
  /** The `files:` patterns; absent reads as none. */
  readonly files?: readonly string[];
}

/**
 * the viewer's health snapshot as this app may see it: workers only with
 * workers:read, since the viewer's own grant may now carry them
 */
export function healthForGrant(
  grant: Pick<AppGrant, "capabilities">,
  snapshot: unknown,
): unknown {
  if (
    grant.capabilities.includes("workers:read") ||
    typeof snapshot !== "object" || snapshot === null ||
    !("workers" in snapshot)
  ) return snapshot;
  return { ...snapshot, workers: [] };
}

export type RequestDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export function isAppReadCapability(
  value: string,
): value is AppReadCapability {
  return (APP_READ_CAPABILITIES as readonly string[]).includes(value);
}

export function isAppDeviceCapability(
  value: string,
): value is AppDeviceCapability {
  return (APP_DEVICE_CAPABILITIES as readonly string[]).includes(value);
}

/** Anything app.yaml may list under `capabilities`. */
export function isAppCapability(value: string): value is AppCapability {
  return isAppReadCapability(value) || isAppDeviceCapability(value);
}

/** @deprecated Always false: no read is gated. */
export function isGatedAppReadCapability(
  _value: string,
): _value is GatedAppReadCapability {
  return false;
}

/** Every request type some capability can reach, for the fitness tests. */
export function exposedRequestTypes(
  /** @deprecated ignored: no read is gated */
  _options: { readonly gated?: boolean } = {},
): ReadonlySet<string> {
  return new Set([
    ...APP_READ_CAPABILITIES.flatMap((capability) =>
      CAPABILITY_REQUESTS[capability]
    ),
    ...ALWAYS_ALLOWED_REQUESTS,
    RUN_REQUEST,
    METHOD_REQUEST,
  ]);
}

/** `${{` starts an expression, which serve evaluates as the viewer. */
// iterative, so input nested past the stack cannot throw instead of refusing
export function holdsExpression(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string") {
      if (next.includes("${{")) return true;
    } else if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (next !== null && typeof next === "object") {
      for (const [key, entry] of Object.entries(next)) {
        pending.push(key, entry);
      }
    }
  }
  return false;
}

interface MethodRunFields {
  readonly modelIdOrName?: unknown;
  readonly methodName?: unknown;
  readonly typeArg?: unknown;
  readonly definitionName?: unknown;
}

/**
 * The types a method run may act on, as the grant pins them, or null when no
 * entry covers it. The decision and the broker's type pin both read this, so
 * what is allowed and what serve is told to enforce cannot drift apart.
 */
export function methodRunTypes(
  grant: Pick<AppGrant, "methods">,
  payload: unknown,
): readonly string[] | null {
  const { modelIdOrName, methodName, typeArg, definitionName } =
    (payload ?? {}) as MethodRunFields;
  if (typeof methodName !== "string") return null;
  // a named entry decides alone; it never widens to a type-wide entry
  const named = grant.methods.find((entry) =>
    entry.behavior !== undefined && entry.behavior === modelIdOrName
  );
  if (named !== undefined) {
    return (typeArg === undefined || typeArg === named.type) &&
        (definitionName === undefined ||
          definitionName === named.behavior) &&
        named.methods.includes(methodName)
      ? [named.type]
      : null;
  }
  const types = grant.methods
    .filter((entry) =>
      entry.behavior === undefined &&
      (typeArg === undefined || typeArg === entry.type) &&
      entry.methods.includes(methodName)
    )
    .map((entry) => entry.type);
  return types.length > 0 ? types : null;
}

function decideMethod(grant: AppGrant, payload: unknown): RequestDecision {
  if (methodRunTypes(grant, payload) !== null) return { allowed: true };
  const { modelIdOrName, methodName } = (payload ?? {}) as MethodRunFields;
  const listed = grant.methods.some((entry) =>
    entry.behavior === undefined || entry.behavior === modelIdOrName
  );
  return {
    allowed: false,
    reason: listed
      ? `This app may not run ${String(methodName)} on ${
        String(modelIdOrName)
      }.`
      : `This app may not run methods of ${String(modelIdOrName)}.`,
  };
}

/** Decides one request an app sent, against what the operator approved. */
export function decideAppRequest(
  grant: AppGrant,
  type: string,
  payload: unknown,
): RequestDecision {
  if (ALWAYS_ALLOWED_REQUESTS.includes(type)) return { allowed: true };
  if (type === METHOD_REQUEST) return decideMethod(grant, payload);
  if (type === FILE_READ_REQUEST || type === FILE_LIST_REQUEST) {
    if (!grant.capabilities.includes(FILES_CAPABILITY)) {
      return {
        allowed: false,
        reason: `This app has no capability that allows ${type}.`,
      };
    }
    const decision = decideFileRequest(grant.files ?? [], type, payload);
    return decision.allowed ? { allowed: true } : decision;
  }
  if (type === RUN_REQUEST) {
    const { inputs } = (payload ?? {}) as { inputs?: unknown };
    if (holdsExpression(inputs)) {
      return {
        allowed: false,
        reason: "An app may not send expressions in a workflow's inputs.",
      };
    }
    const target = (payload as { workflowIdOrName?: unknown } | undefined)
      ?.workflowIdOrName;
    if (typeof target === "string" && grant.run.includes(target)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `This app may not start the workflow ${String(target)}.`,
    };
  }
  for (const capability of grant.capabilities) {
    // own keys only, so a name like __proto__ reaches nothing
    if (
      Object.hasOwn(CAPABILITY_REQUESTS, capability) &&
      CAPABILITY_REQUESTS[capability as keyof typeof CAPABILITY_REQUESTS]
        .includes(type)
    ) {
      return { allowed: true };
    }
  }
  return {
    allowed: false,
    reason: `This app has no capability that allows ${type}.`,
  };
}
