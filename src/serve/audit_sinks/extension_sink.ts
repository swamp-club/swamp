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

import type { AuditEvent } from "../../domain/serve_audit/audit_event.ts";
import type { AuditSink } from "../../domain/serve_audit/audit_sink.ts";
import type { AuditSinkWriter } from "../../domain/serve_audit/audit_sink_writer.ts";
import { auditSinkTypeRegistry } from "../../domain/serve_audit/audit_sink_type_registry.ts";
import {
  matchesSinkFilter,
  parseSinkFilter,
  type SinkFilterConfig,
} from "../../domain/serve_audit/sink_filter.ts";
import { evaluateExtensionTypeTrust } from "../../domain/extensions/extension_type_trust.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { UserError } from "../../domain/errors.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import type { AuditSinkConfigEntry } from "../serve_config.ts";
import type { VaultSecretResolver } from "../webhook.ts";
import { within } from "../../domain/extensions/extension_config.ts";
import { messageOf, readExtensionConfig } from "../extension_config.ts";

const logger = getSwampLogger(["serve", "audit", "extension-sink"]);

const DEFAULT_CALL_TIMEOUT_MS = 5_000;

export interface ExtensionSinkHost {
  /** loads the type, installing the extension that ships it when allowed */
  readonly resolveType: (type: string) => Promise<boolean>;
  /** read on every delivery, so a revoked collective stops at once */
  readonly trustedCollectives: () => readonly string[];
  /** bounds createSink, flush and close; the emitter bounds write */
  readonly callTimeoutMs?: number;
}

export interface ExtensionAuditSinkOptions {
  readonly type: string;
  readonly writer: AuditSinkWriter;
  readonly filter: SinkFilterConfig;
  /** the collective that is no longer trusted, if any */
  readonly untrustedCollective: () => string | undefined;
  readonly redact: (text: string) => string;
  readonly controller: AbortController;
  readonly callTimeoutMs?: number;
}

/** keeps serve's own rules outside third-party sink code */
export class ExtensionAuditSink implements AuditSink {
  readonly name: string;
  // serve refuses requests while a durable sink is stuck, which is not an extension's call
  readonly durable = false;

  readonly #options: ExtensionAuditSinkOptions;
  readonly #timeoutMs: number;
  #flushing = false;
  #closed = false;

  constructor(options: ExtensionAuditSinkOptions) {
    this.name = options.type;
    this.#options = options;
    this.#timeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  async write(events: readonly AuditEvent[]): Promise<void> {
    if (this.#closed) return;
    const collective = this.#options.untrustedCollective();
    if (collective !== undefined) {
      logger.warn(
        "Audit sink {sink} is closed: this repository no longer trusts its collective. Run {trustCommand}, then {reloadCommand}",
        {
          sink: this.name,
          trustCommand: `swamp extension trust add ${collective}`,
          reloadCommand: "swamp serve reload",
        },
      );
      await this.close();
      return;
    }
    const matching = events.filter((event) =>
      matchesSinkFilter(event, this.#options.filter)
    );
    if (matching.length === 0) return;
    // a copy: the emitter hands the same objects to every other sink
    const copies = structuredClone(matching);
    await this.#guard(async () => await this.#options.writer.write(copies));
  }

  async flush(): Promise<void> {
    const { writer } = this.#options;
    if (this.#closed || !writer.flush) return;
    if (this.#flushing) throw new Error("the previous flush is still running");
    this.#flushing = true;
    const flushed = (async () => await writer.flush?.())().finally(() => {
      this.#flushing = false;
    });
    await this.#guard(() => within(flushed, this.#timeoutMs, "flush"));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const { writer, controller } = this.#options;
    try {
      const closed = (async () => await writer.close?.())();
      await this.#guard(() => within(closed, this.#timeoutMs, "close"));
    } finally {
      controller.abort();
    }
  }

  async #guard(call: () => Promise<void>): Promise<void> {
    try {
      await call();
    } catch (error: unknown) {
      // no cause: it would carry the unredacted message
      throw new Error(this.#options.redact(messageOf(error)));
    }
  }
}

export async function buildExtensionAuditSink(
  entry: AuditSinkConfigEntry,
  vault: VaultSecretResolver | undefined,
  host: ExtensionSinkHost,
): Promise<AuditSink> {
  const { type } = entry;
  const info = await host.resolveType(type)
    ? auditSinkTypeRegistry.get(type)
    : undefined;
  if (!info) {
    throw new UserError(
      `Audit sink '${type}' is not provided by any installed extension. ` +
        `Pull the extension that ships it; find it with ` +
        `'swamp extension search --content-type audit-sinks'.`,
    );
  }
  const untrustedCollective = (): string | undefined => {
    const trust = evaluateExtensionTypeTrust(
      type,
      info.origin,
      host.trustedCollectives(),
    );
    return trust.trusted ? undefined : trust.collective;
  };
  const collective = untrustedCollective();
  if (collective !== undefined) {
    throw new UserError(
      `Audit sink '${type}' is from collective '${collective}', which this ` +
        `repository does not trust. Run 'swamp extension trust add ` +
        `${collective}', then restart serve or run 'swamp serve reload'.`,
    );
  }

  const redactor = new SecretRedactor();
  const redact = (text: string) => redactor.redact(text);
  const config = await readExtensionConfig({
    subject: `audit sink '${type}'`,
    config: (entry.config.config ?? {}) as Record<string, unknown>,
    schema: info.configSchema,
    vault,
    redactor,
  });

  const controller = new AbortController();
  const timeoutMs = host.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const created =
    (async () =>
      await info.createSink(config, { signal: controller.signal }))();
  let writer: AuditSinkWriter;
  try {
    writer = await within(created, timeoutMs, "createSink");
    if (typeof writer?.write !== "function") {
      throw new Error("createSink must return an object with a write function");
    }
  } catch (error: unknown) {
    controller.abort();
    // one that finishes starting after its timeout would otherwise stay open
    created.then((late) => late?.close?.()).catch(() => {});
    throw new UserError(
      `Audit sink '${type}' could not be created: ${redact(messageOf(error))}`,
    );
  }
  return new ExtensionAuditSink({
    type,
    writer,
    filter: parseSinkFilter(entry.config),
    untrustedCollective,
    redact,
    controller,
    callTimeoutMs: timeoutMs,
  });
}
