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
  type EventSignalMappingData,
  eventSignalMappingProblems,
} from "../../domain/event_sources/event_signal_mapping.ts";
import type { SourcePlacement } from "../../domain/remote/source_placement.ts";
import { EVENT_SOURCE_TYPE_PATTERN } from "../../domain/event_sources/event_source_type_registry.ts";

/** one entry of event-sources in serve.yaml; config may hold a secret as typed */
export interface EventSourceConfigEntry extends SourcePlacement {
  /** part of every event's idempotency key, so a new name sends old events again */
  readonly name: string;
  readonly type: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly signal: EventSignalMappingData;
}

export interface EventSourceConfigChecks {
  /** the config file's own error, to throw */
  readonly refused: (message: string) => Error;
  readonly checkKeys: (
    value: Record<string, unknown>,
    known: ReadonlySet<string>,
    prefix: string,
  ) => void;
}

const SOURCE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENTRY_KEYS = new Set([
  "name",
  "type",
  "target",
  "labels",
  "platform",
  "config",
  "signal",
]);
const SIGNAL_KEYS = new Set(["workflow", "key", "filter", "scope", "payload"]);

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** checks everything that needs neither the extension nor the repository */
export function validateEventSources(
  value: unknown,
  { refused, checkKeys }: EventSourceConfigChecks,
): asserts value is EventSourceConfigEntry[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw refused(
      `Invalid event-sources: expected an array, got ${typeof value}`,
    );
  }
  const names = new Set<string>();
  value.forEach((entry: unknown, i: number) => {
    const at = `event-sources[${i}]`;
    if (!isMapping(entry)) throw refused(`Invalid ${at}: expected a mapping`);
    checkKeys(entry, ENTRY_KEYS, `${at}.`);
    const { name, type, config, signal } = entry;
    if (typeof name !== "string" || !SOURCE_NAME.test(name)) {
      throw refused(
        `Invalid ${at}.name: expected 1 to 64 lowercase letters, digits, hyphens or underscores, starting with a letter or digit`,
      );
    }
    if (names.has(name)) {
      throw refused(
        `Invalid ${at}.name: "${name}" is already the name of a source`,
      );
    }
    names.add(name);
    if (typeof type !== "string" || !EVENT_SOURCE_TYPE_PATTERN.test(type)) {
      throw refused(
        `Invalid ${at}.type: expected an event source extension type (@collective/name)`,
      );
    }
    checkPlacement(entry, at, refused);
    if (config !== undefined) {
      if (!isMapping(config)) {
        throw refused(`Invalid ${at}.config: expected a mapping`);
      }
      // a YAML anchor can make a mapping hold itself
      if (!isJson(config)) {
        throw refused(`Invalid ${at}.config: expected plain data`);
      }
    }
    if (!isMapping(signal)) {
      throw refused(`Invalid ${at}.signal: expected a mapping`);
    }
    checkKeys(signal, SIGNAL_KEYS, `${at}.signal.`);
    for (const field of ["workflow", "key"] as const) {
      if (typeof signal[field] !== "string") {
        throw refused(`Invalid ${at}.signal.${field}: expected a string`);
      }
    }
    for (const field of ["filter", "scope"] as const) {
      if (signal[field] !== undefined && typeof signal[field] !== "string") {
        throw refused(
          `Invalid ${at}.signal.${field}: expected one \${{ ... }} expression`,
        );
      }
    }
    if (signal.payload !== undefined && !isMapping(signal.payload)) {
      throw refused(`Invalid ${at}.signal.payload: expected a mapping`);
    }
    const problems = eventSignalMappingProblems(
      signal as unknown as EventSignalMappingData,
    );
    if (problems.length > 0) {
      throw refused(
        `Invalid ${at}.signal of source "${name}": ${problems.join("; ")}`,
      );
    }
  });
}

/** an empty value on a step means none; here it would move a source into serve */
function checkPlacement(
  { target, labels, platform }: Record<string, unknown>,
  at: string,
  refused: EventSourceConfigChecks["refused"],
): void {
  const isText = (value: unknown) =>
    typeof value === "string" && value.trim() !== "";
  if (target !== undefined && !isText(target)) {
    throw refused(`Invalid ${at}.target: expected the name of a worker`);
  }
  if (platform !== undefined && !isText(platform)) {
    throw refused(
      `Invalid ${at}.platform: expected an operating system, such as linux or linux/x86_64`,
    );
  }
  if (labels === undefined) return;
  if (!isMapping(labels) || Object.keys(labels).length === 0) {
    throw refused(
      `Invalid ${at}.labels: expected a mapping with at least one label`,
    );
  }
  for (const [key, value] of Object.entries(labels)) {
    if (!isText(key) || !isText(value)) {
      throw refused(
        `Invalid ${at}.labels.${key}: expected text that is not empty; quote a number or true`,
      );
    }
  }
}

function isJson(value: unknown): boolean {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}

/** what may be shown of a source: never config, filter, scope or payload */
export function shownEventSource(
  entry: EventSourceConfigEntry,
): { name: string; type: string; workflow: string; key: string } {
  return {
    name: entry.name,
    type: entry.type,
    workflow: entry.signal.workflow,
    key: entry.signal.key,
  };
}

/** none while event sources are turned off */
export function configuredEventSources(
  settings: {
    readonly eventSources?: readonly EventSourceConfigEntry[];
    readonly eventSourcesEnabled: boolean;
  },
): readonly EventSourceConfigEntry[] {
  return settings.eventSourcesEnabled ? settings.eventSources ?? [] : [];
}
