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

import type { WebhookConfigEntry } from "./serve_config.ts";
import {
  diffWebhookEndpoints,
  type WebhookEndpoint,
  type WebhookEndpointDiff,
  webhookEndpointDiffSize,
  WebhookEnvironmentError,
  type WebhookService,
} from "./webhook.ts";
import {
  keepLastGoodRouteFiles,
  type KeptRouteFile,
  mergeWebhookRoutes,
  parseRouteFiles,
  type RefusedRouteFile,
  type RouteFileLoad,
  sameValue,
  type ShadowedRouteFile,
  shadowedRouteFileMessage,
  WebhookRoutesDirPlacementError,
} from "./webhook_route_files.ts";

export interface WebhookReloadResult {
  readonly changed: number;
  readonly warnings: readonly string[];
  /**
   * refused route files, kept stale routes or the routes directory; the other
   * routes still applied
   */
  readonly errors: readonly string[];
  /** a route file or optional route failed on an outage, so applying again may load it */
  readonly retryable?: boolean;
}

export type WebhookApplyTrigger = "startup" | "reload" | "signal" | "poll";

export interface WebhookApplyContext {
  readonly trigger: WebhookApplyTrigger;
  /** who asked, for a reload over the serve socket; absent means system */
  readonly principal?: { readonly kind: string; readonly id: string };
  readonly client?: string;
  readonly sourceIp?: string;
}

export type WebhookUpdater = (
  configs: readonly WebhookConfigEntry[],
  context?: WebhookApplyContext,
) => Promise<WebhookReloadResult>;

export const FLAG_ROUTES_WARNING =
  "Ignored the webhooks list in the serve config: routes come from --webhook " +
  "flags, which are fixed at startup. Move them to webhooks in the serve " +
  "config to change them with 'swamp serve reload', or restart serve.";

export interface WebhookRouteTableDeps {
  /** where operator routes come from; route files merge under either */
  readonly source: "config" | "flag";
  readonly parse: (
    configs: readonly WebhookConfigEntry[],
  ) => Promise<WebhookEndpoint[]>;
  /** the --webhook routes, parsed once at startup */
  readonly flagEndpoints?: readonly WebhookEndpoint[];
  readonly loadRouteFiles?: () => Promise<RouteFileLoad>;
  /** why a kept file route may no longer serve, judged on the live trust list */
  readonly keepRefusal?: (endpoint: WebhookEndpoint) => string | undefined;
}

/** an optional serve.yaml route that did not load; never holds a secret */
export interface SkippedWebhookRoute {
  readonly route: string;
  readonly workflow: string;
  readonly message: string;
  /** the environment failed rather than the entry, so a later reload may load it */
  readonly outage?: boolean;
}

/** what a route-file-only apply reuses instead of parsing serve.yaml again */
export interface LiveOperatorRoutes {
  readonly endpoints: readonly WebhookEndpoint[];
  readonly skipped: readonly SkippedWebhookRoute[];
  readonly retryEntries: readonly WebhookConfigEntry[];
}

export interface WebhookRouteTable {
  readonly endpoints: readonly WebhookEndpoint[];
  readonly skipped: readonly SkippedWebhookRoute[];
  /** optional routes kept live through an outage, unchanged since they loaded */
  readonly keptOptional: readonly string[];
  /** optional entries skipped on an outage, parsed again by a poll; never output */
  readonly retryEntries: readonly WebhookConfigEntry[];
  readonly refused: readonly RefusedRouteFile[];
  readonly kept: readonly KeptRouteFile[];
  readonly shadowed: readonly ShadowedRouteFile[];
  /** the routes directory could not be used, so no new file route loaded */
  readonly directoryError?: string;
  /** a route file or optional route failed on an outage rather than on its content */
  readonly retryable: boolean;
}

function skippedRoute(
  entry: WebhookConfigEntry,
  reason: string,
  outage: boolean,
): SkippedWebhookRoute {
  return {
    route: entry.route,
    workflow: entry.workflow,
    message: `Skipped optional webhook route ${entry.route} ` +
      `(workflow ${entry.workflow}): ${reason}`,
    ...(outage ? { outage: true } : {}),
  };
}

// an optional entry parses alone, so its failure skips only that route; an
// outage keeps its live endpoint while the entry is unchanged
async function parseOperatorRoutes(
  parse: WebhookRouteTableDeps["parse"],
  configs: readonly WebhookConfigEntry[],
  previous: readonly WebhookEndpoint[],
): Promise<{
  endpoints: WebhookEndpoint[];
  skipped: SkippedWebhookRoute[];
  keptOptional: string[];
  retryEntries: WebhookConfigEntry[];
}> {
  const required = configs.filter((entry) => entry.optional !== true);
  const parsedRequired = required.length > 0 ? await parse(required) : [];
  const optionalResults = await Promise.allSettled(
    configs.map((entry) =>
      entry.optional === true ? parse([entry]) : Promise.resolve([])
    ),
  );
  const endpoints: WebhookEndpoint[] = [];
  const skipped: SkippedWebhookRoute[] = [];
  const keptOptional: string[] = [];
  const retryEntries: WebhookConfigEntry[] = [];
  let requiredIndex = 0;
  configs.forEach((entry, i) => {
    if (entry.optional !== true) {
      endpoints.push({ ...parsedRequired[requiredIndex++], source: "config" });
      return;
    }
    const result = optionalResults[i];
    if (result.status === "fulfilled") {
      endpoints.push({
        ...result.value[0],
        source: "config",
        optionalEntry: entry,
      });
      return;
    }
    const error = result.reason;
    const reason = error instanceof Error ? error.message : String(error);
    const outage = error instanceof WebhookEnvironmentError;
    const live = outage
      ? previous.find((e) =>
        (e.source ?? "config") === "config" && e.route === entry.route &&
        e.optionalEntry !== undefined && sameValue(e.optionalEntry, entry)
      )
      : undefined;
    if (live) {
      endpoints.push(live);
      keptOptional.push(
        `Kept the live endpoint for optional webhook route ${entry.route}, ` +
          `unchanged since it last loaded: ${reason}`,
      );
      return;
    }
    skipped.push(skippedRoute(entry, reason, outage));
    if (outage) retryEntries.push(entry);
  });
  return { endpoints, skipped, keptOptional, retryEntries };
}

/**
 * operator routes are parsed, or reused as live when a poll passes them;
 * route files are refused one at a time
 */
export async function buildWebhookRouteTable(
  deps: WebhookRouteTableDeps,
  configs: readonly WebhookConfigEntry[],
  previous: readonly WebhookEndpoint[] = [],
  live?: LiveOperatorRoutes,
): Promise<WebhookRouteTable> {
  let operator: WebhookEndpoint[];
  let skipped: readonly SkippedWebhookRoute[] = [];
  let keptOptional: readonly string[] = [];
  let retryEntries: readonly WebhookConfigEntry[] = [];
  if (live !== undefined) {
    // only outage-skipped entries are parsed again: an answer stands until a reload
    const retried = await parseOperatorRoutes(
      deps.parse,
      live.retryEntries,
      previous,
    );
    const retriedRoutes = new Set(live.retryEntries.map((e) => e.route));
    operator = [...live.endpoints, ...retried.endpoints];
    skipped = [
      ...live.skipped.filter((s) => !retriedRoutes.has(s.route)),
      ...retried.skipped,
    ];
    retryEntries = retried.retryEntries;
  } else if (deps.source === "flag") {
    operator = (deps.flagEndpoints ?? []).map((e) => ({
      ...e,
      source: "flag",
    }));
  } else {
    const parsed = await parseOperatorRoutes(deps.parse, configs, previous);
    operator = parsed.endpoints;
    skipped = parsed.skipped;
    keptOptional = parsed.keptOptional;
    retryEntries = parsed.retryEntries;
  }
  let load: RouteFileLoad = { files: [], refused: [] };
  let directoryError: string | undefined;
  let directoryUnreadable = false;
  if (deps.loadRouteFiles) {
    try {
      load = await deps.loadRouteFiles();
    } catch (error) {
      // a bad routes directory never stops serve or the operator routes
      directoryError = error instanceof Error ? error.message : String(error);
      directoryUnreadable = !(error instanceof WebhookRoutesDirPlacementError);
    }
  }
  const parsed = await parseRouteFiles(load.files, deps.parse, previous);
  const fileRoutes = await keepLastGoodRouteFiles({
    previous,
    files: load.files,
    parsed,
    loaderRefused: load.refused,
    directoryUnreadable,
    parse: deps.parse,
    ...(deps.keepRefusal ? { keepRefusal: deps.keepRefusal } : {}),
  });
  const { endpoints, shadowed } = mergeWebhookRoutes(
    operator,
    fileRoutes.endpoints,
    skipped.map((s) => s.route),
  );
  return {
    endpoints,
    skipped,
    keptOptional,
    retryEntries,
    refused: fileRoutes.refused,
    kept: fileRoutes.kept,
    shadowed,
    ...(directoryError !== undefined ? { directoryError } : {}),
    retryable: parsed.refused.some((r) => r.outage === true) ||
      retryEntries.length > 0,
  };
}

/** what health reports about route files; written only by the applier */
export interface WebhookRouteFileStatus {
  readonly lastApplied: {
    readonly at: string;
    readonly trigger: WebhookApplyTrigger;
  } | null;
  readonly skipped: readonly SkippedWebhookRoute[];
  readonly refused: readonly RefusedRouteFile[];
  readonly kept: readonly KeptRouteFile[];
  readonly shadowed: readonly ShadowedRouteFile[];
  readonly directoryError?: string;
}

/** one applied change to the live routes or to their refusals */
export interface WebhookRouteApplyRecord {
  readonly context: WebhookApplyContext;
  readonly diff: WebhookEndpointDiff;
  readonly skipped: readonly SkippedWebhookRoute[];
  readonly refused: readonly RefusedRouteFile[];
  readonly kept: readonly KeptRouteFile[];
  readonly directoryError?: string;
  readonly outcome: "success" | "failure";
}

export interface WebhookUpdaterDeps extends WebhookRouteTableDeps {
  readonly service: Pick<
    WebhookService,
    "updateEndpoints" | "currentEndpoints"
  >;
  /** the table serve started with, so health reports it before any reload */
  readonly initialTable?: WebhookRouteTable;
  /** runs after an apply that changed routes or refusals; must not throw */
  readonly onApplied?: (record: WebhookRouteApplyRecord) => void;
  readonly now?: () => Date;
}

export interface WebhookRouteApplier {
  readonly update: WebhookUpdater;
  /** re-reads route files only; the live operator routes are kept as they are */
  reapplyRouteFiles(context: WebhookApplyContext): Promise<WebhookReloadResult>;
  /** audits the initial table once when it skipped optional routes */
  announceStartup(): void;
  /** optional routes skipped on an outage wait for a route-file apply to retry them */
  retryPending(): boolean;
  status(): WebhookRouteFileStatus;
}

// by file and route, not message text: a vault error that varies between
// retried polls must not audit each poll
function refusalSignature(
  status: Pick<
    WebhookRouteFileStatus,
    "skipped" | "refused" | "kept" | "directoryError"
  >,
): string {
  return JSON.stringify([
    status.skipped.map((s) => `${s.route}|${!!s.outage}`).sort(),
    status.refused.map((r) => `${r.file}|${r.route ?? ""}|${!!r.outage}`)
      .sort(),
    status.kept.map((k) => `${k.file}|${k.route}|${k.reason}`).sort(),
    status.directoryError !== undefined,
  ]);
}

export function createWebhookRouteApplier(
  deps: WebhookUpdaterDeps,
): WebhookRouteApplier {
  const now = deps.now ?? (() => new Date());
  let status: WebhookRouteFileStatus = deps.initialTable
    ? {
      lastApplied: { at: now().toISOString(), trigger: "startup" },
      skipped: deps.initialTable.skipped,
      refused: deps.initialTable.refused,
      kept: deps.initialTable.kept,
      shadowed: deps.initialTable.shadowed,
      ...(deps.initialTable.directoryError !== undefined
        ? { directoryError: deps.initialTable.directoryError }
        : {}),
    }
    : { lastApplied: null, skipped: [], refused: [], kept: [], shadowed: [] };
  // kept out of status: an entry may hold a literal secret
  let retryEntries: readonly WebhookConfigEntry[] =
    deps.initialTable?.retryEntries ?? [];
  // a reload and a poll both read the live table as the previous one
  let tail: Promise<void> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = tail.then(fn);
    tail = result.then(() => {}, () => {});
    return result;
  };

  // configs null re-reads route files only, so a vault outage on an operator
  // route can never fail a poll
  const apply = async (
    configs: readonly WebhookConfigEntry[] | null,
    context: WebhookApplyContext,
  ): Promise<WebhookReloadResult> => {
    const previous = deps.service.currentEndpoints();
    const table = await buildWebhookRouteTable(
      deps,
      configs ?? [],
      previous,
      configs === null
        ? {
          endpoints: previous.filter((e) => (e.source ?? "config") !== "file"),
          skipped: status.skipped,
          retryEntries,
        }
        : undefined,
    );
    const diff = diffWebhookEndpoints(previous, table.endpoints);
    const changed = deps.service.updateEndpoints(table.endpoints);
    const errors = [
      ...(table.directoryError !== undefined ? [table.directoryError] : []),
      ...table.refused.map((refused) => refused.message),
      ...table.kept.map((kept) => kept.message),
    ];
    const next: WebhookRouteFileStatus = {
      lastApplied: { at: now().toISOString(), trigger: context.trigger },
      skipped: table.skipped,
      refused: table.refused,
      kept: table.kept,
      shadowed: table.shadowed,
      ...(table.directoryError !== undefined
        ? { directoryError: table.directoryError }
        : {}),
    };
    const refusalsChanged = refusalSignature(next) !==
      refusalSignature(status);
    status = next;
    retryEntries = table.retryEntries;
    if (
      deps.onApplied &&
      (webhookEndpointDiffSize(diff) > 0 || refusalsChanged)
    ) {
      deps.onApplied({
        context,
        diff,
        skipped: table.skipped,
        refused: table.refused,
        kept: table.kept,
        ...(table.directoryError !== undefined
          ? { directoryError: table.directoryError }
          : {}),
        outcome: errors.length > 0 ? "failure" : "success",
      });
    }
    const warnings = [
      ...(deps.source === "flag" && configs !== null && configs.length > 0
        ? [FLAG_ROUTES_WARNING]
        : []),
      ...(configs !== null
        ? [
          ...table.skipped.map((skipped) => skipped.message),
          ...table.keptOptional,
        ]
        : []),
      ...table.shadowed.map(shadowedRouteFileMessage),
    ];
    return {
      changed,
      warnings,
      errors,
      ...(table.retryable ? { retryable: true } : {}),
    };
  };

  return {
    update: (configs, context) =>
      serialized(() => apply(configs, context ?? { trigger: "reload" })),
    reapplyRouteFiles: (context) => serialized(() => apply(null, context)),
    announceStartup: () => {
      const initial = deps.initialTable;
      if (!deps.onApplied || !initial || initial.skipped.length === 0) return;
      deps.onApplied({
        context: { trigger: "startup" },
        diff: { added: [], changed: [], removed: [] },
        skipped: initial.skipped,
        refused: initial.refused,
        kept: initial.kept,
        ...(initial.directoryError !== undefined
          ? { directoryError: initial.directoryError }
          : {}),
        outcome: initial.refused.length > 0 || initial.kept.length > 0 ||
            initial.directoryError !== undefined
          ? "failure"
          : "success",
      });
    },
    retryPending: () => retryEntries.length > 0,
    status: () => status,
  };
}

export function createWebhookUpdater(deps: WebhookUpdaterDeps): WebhookUpdater {
  return createWebhookRouteApplier(deps).update;
}
