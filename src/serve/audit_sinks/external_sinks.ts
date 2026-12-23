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
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { AuditSink } from "../../domain/serve_audit/audit_sink.ts";
import { closeAuditSinks } from "../../domain/serve_audit/audit_sink_hot_reloader.ts";
import { parseSinkFilter } from "../../domain/serve_audit/sink_filter.ts";
import type { AuditSinkConfigEntry } from "../serve_config.ts";
import { resolveSecret, type VaultSecretResolver } from "../webhook.ts";
import {
  buildExtensionAuditSink,
  type ExtensionSinkHost,
} from "./extension_sink.ts";
import { SyslogSink } from "./syslog_sink.ts";
import { WebhookSink } from "./webhook_sink.ts";

const logger = getSwampLogger(["serve"]);

export interface ExternalAuditSinkOptions {
  /** called only when there are sinks to build */
  readonly openVault: () => Promise<VaultSecretResolver | undefined>;
  readonly signal: AbortSignal;
  readonly namespace?: string;
  readonly extensions: ExtensionSinkHost;
  /** skips an entry that cannot be built instead of refusing them all */
  readonly skipFailed?: boolean;
}

interface SinkContext {
  readonly vault: VaultSecretResolver | undefined;
  readonly signal: AbortSignal;
  readonly namespace: string | undefined;
  readonly extensions: ExtensionSinkHost;
}

export async function buildExternalAuditSinks(
  entries: readonly AuditSinkConfigEntry[],
  options: ExternalAuditSinkOptions,
): Promise<AuditSink[]> {
  if (entries.length === 0) return [];
  const context: SinkContext = {
    vault: await options.openVault(),
    signal: options.signal,
    namespace: options.namespace,
    extensions: options.extensions,
  };
  const sinks: AuditSink[] = [];
  for (const entry of entries) {
    try {
      sinks.push(await buildSink(entry, context));
    } catch (error: unknown) {
      if (!options.skipFailed) {
        await closeAuditSinks(sinks);
        throw error;
      }
      logger.warn("Failed to create audit sink, skipping: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return sinks;
}

function buildSink(
  entry: AuditSinkConfigEntry,
  context: SinkContext,
): Promise<AuditSink> {
  switch (entry.type) {
    case "webhook":
      return buildWebhookSink(entry.config, context);
    case "syslog":
      return buildSyslogSink(entry.config, context);
    default:
      return buildExtensionAuditSink(entry, context.vault, context.extensions);
  }
}

async function buildWebhookSink(
  cfg: Record<string, unknown>,
  context: SinkContext,
): Promise<AuditSink> {
  const authCfg = cfg.auth as Record<string, unknown> | undefined;
  const auth = authCfg
    ? {
      type: authCfg.type as "bearer" | "basic" | "header",
      value: await resolveSecret(
        (authCfg.token ?? authCfg.value ?? authCfg.password ?? "") as string,
        context.vault,
      ),
      headerName: authCfg["header-name"] as string | undefined,
    }
    : undefined;
  const batchCfg = cfg.batch as Record<string, unknown> | undefined;
  const retryCfg = cfg.retry as Record<string, unknown> | undefined;
  return new WebhookSink({
    url: cfg.url as string,
    format: (cfg.format as "json" | "cef") ?? "json",
    auth,
    filter: parseSinkFilter(cfg),
    batchSize: batchCfg?.size as number | undefined,
    batchIntervalMs: batchCfg?.["interval-ms"] as number | undefined,
    maxAttempts: retryCfg?.["max-attempts"] as number | undefined,
    backoffMs: retryCfg?.["backoff-ms"] as number | undefined,
    maxPending: cfg["max-pending"] as number | undefined,
    signal: context.signal,
    namespace: context.namespace,
  });
}

async function buildSyslogSink(
  cfg: Record<string, unknown>,
  context: SinkContext,
): Promise<AuditSink> {
  const transport = (cfg.transport as "tcp" | "tcp+tls" | "udp" | undefined) ??
    "tcp";
  const caCert = transport === "tcp+tls" && cfg["ca-cert"]
    ? await resolveSecret(cfg["ca-cert"] as string, context.vault)
    : undefined;
  return new SyslogSink({
    host: cfg.host as string,
    port: cfg.port as number,
    transport,
    hostname: cfg.hostname as string | undefined,
    filter: parseSinkFilter(cfg),
    caCert,
    signal: context.signal,
  });
}
