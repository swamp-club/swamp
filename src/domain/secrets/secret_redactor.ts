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
  type SecretBagRegistry,
  SENTINEL_MARK,
  SENTINEL_SOURCE,
} from "../vaults/secret_bag_registry.ts";

export class SecretRedactor {
  private secrets: Set<string> = new Set();
  private logOnly?: SecretRedactor;
  private shownOnly?: SecretRedactor;
  private readonly containers = new WeakSet<object>();
  private readonly scalars = new Set<number | boolean | string>();

  // Log-only values must never enter the matcher used for resource writes.
  registerSensitiveJson(value: object): void {
    const log = this.logOnly ??= new SecretRedactor();
    const pending: unknown[] = [value];
    while (pending.length) {
      const next = pending.pop();
      if (next !== null && typeof next === "object") {
        if (this.containers.has(next)) continue;
        this.containers.add(next);
        for (const child of Object.values(next)) pending.push(child);
      } else if (typeof next === "string" && next.length > 0) {
        this.scalars.add(next);
        log.addSecret(next);
      } else if (typeof next === "number" || typeof next === "boolean") {
        this.scalars.add(next);
      }
    }
  }

  get hasSensitiveJson(): boolean {
    return this.logOnly !== undefined;
  }

  maskLogValue(value: unknown, maskScalars = true): unknown {
    if (!this.logOnly) return value;
    return maskedLogValue(
      value,
      this.containers,
      maskScalars ? this.scalars : undefined,
      new WeakMap(),
      0,
    );
  }

  redactLog(text: string): string {
    return this.maskText(text, this.shownOnly, this.logOnly);
  }

  /**
   * for a value a method read itself: masked in all a run shows, but left in
   * stored data, whose names and identifiers later runs act on
   */
  addShownSecret(value: string): void {
    (this.shownOnly ??= new SecretRedactor()).addSecret(value);
  }

  /** also's values are masked in the same pass, so an overlap never splits */
  redactStored(text: string, also?: SecretRedactor): string {
    return this.maskText(text, also);
  }

  /** the shown-only values that text holds, for one writer to mask itself */
  shownSecretsIn(text: string): string[] {
    return [...this.shownOnly?.secrets ?? []].filter((form) =>
      text.includes(form)
    );
  }

  isStoredSecret(text: string): boolean {
    return this.secrets.has(text);
  }

  get hasStoredSecrets(): boolean {
    return this.secrets.size > 0 || this.masksSentinels;
  }

  get hasShownSecrets(): boolean {
    return this.shownOnly !== undefined;
  }

  /** a number is matched whole, as its digits can sit in an unrelated one */
  leavesShownSecretIn(value: string | number): boolean {
    const shown = this.shownOnly?.secrets;
    if (!shown) return false;
    if (typeof value === "number") {
      return shown.has(String(value)) && !this.secrets.has(String(value));
    }
    const holds = (text: string) => {
      for (const form of shown) if (text.includes(form)) return true;
      return false;
    };
    return holds(value) && holds(this.redactStored(value));
  }

  private readonly indentedSecrets = new Map<string, RegExp>();
  private readonly sentinels = new Set<SecretBagRegistry>();
  private readonly sentinelPattern = new RegExp(SENTINEL_SOURCE, "g");

  /**
   * reads the registry, never a value, so nothing loads; registries add up so a
   * nested run sharing this redactor keeps the outer run's sentinels masked
   */
  maskSentinelsOf(registry: SecretBagRegistry): void {
    this.sentinels.add(registry);
  }

  private get masksSentinels(): boolean {
    for (const registry of this.sentinels) {
      if (!registry.isEmpty) return true;
    }
    return false;
  }

  private isMaskedSentinel(sentinel: string): boolean {
    for (const registry of this.sentinels) {
      if (registry.entryOf(sentinel) !== undefined) return true;
    }
    return false;
  }

  /**
   * values under 3 characters are ignored to avoid false positives; the
   * CRLF-normalised form is also registered because captured PowerShell output
   * is normalised before redaction
   */
  addSecret(value: string): void {
    if (value.length < 3) return;
    this.addForm(value);
    const lineEndingsNormalised = value.replace(/\r(?=\n|$)/g, "");
    if (
      lineEndingsNormalised !== value && lineEndingsNormalised.length >= 3
    ) {
      this.addForm(lineEndingsNormalised);
    }
  }

  private addForm(value: string): void {
    this.secrets.add(value);
    if (value.includes("\n")) {
      // Nested Error inspection indents the raw message/stack at every line.
      // Permit that added horizontal whitespace without matching fragments of
      // a secret on their own or changing the original value.
      this.indentedSecrets.set(
        value,
        new RegExp(
          value.split("\n").map((line) =>
            line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          ).join("\n[\\t ]*"),
          "g",
        ),
      );
    }
    const jsonEscaped = JSON.stringify(value).slice(1, -1);
    if (jsonEscaped !== value) {
      this.secrets.add(jsonEscaped);
    }
    // LogTape and console.dir inspect strings instead of JSON-encoding them.
    // Inspection can choose any quote style and uses escapes such as \x00.
    // Enclosing text can change the chosen quotes, so register all styles.
    const inspected = Deno.inspect(value, {
      colors: false,
      strAbbreviateSize: Infinity,
      breakLength: Infinity,
    });
    const quote = inspected[0];
    const body = inspected.slice(1, -1).replaceAll(`\\${quote}`, quote);
    this.secrets.add(body);
    for (const delimiter of ['"', "'", "`", "${"]) {
      this.secrets.add(body.replaceAll(delimiter, `\\${delimiter}`));
    }
  }

  /**
   * sentinels go first so a value that is a fragment of a sentinel cannot break
   * it apart; longer secrets go first to handle substring overlap
   */
  redact(text: string): string {
    return this.maskText(text, this.shownOnly);
  }

  private maskText(
    text: string,
    ...extras: (SecretRedactor | undefined)[]
  ): string {
    let result = text;
    if (this.masksSentinels && result.includes(SENTINEL_MARK)) {
      result = result.replace(
        this.sentinelPattern,
        (sentinel) => this.isMaskedSentinel(sentinel) ? "***" : sentinel,
      );
    }
    if (this.secrets.size > 0 || extras.some((extra) => extra?.secrets.size)) {
      const sorted = Array.from(this.secrets);
      for (const extra of extras) {
        for (const form of extra?.secrets ?? []) sorted.push(form);
      }
      sorted.sort((a, b) => b.length - a.length);
      for (const secret of sorted) {
        let indented = this.indentedSecrets.get(secret);
        for (const extra of extras) {
          indented ??= extra?.indentedSecrets.get(secret);
        }
        if (indented) result = result.replace(indented, "***");
        result = result.split(secret).join("***");
      }
    }
    return result;
  }

  /**
   * a JSON value as a run shows it. A number is matched whole and becomes text;
   * booleans stay. Keys that mask to the same text are numbered, so no field is
   * lost
   */
  maskShown<T>(value: T): T {
    return (this.hasSecrets ? this.maskedShown(value) : value) as T;
  }

  private maskedShown(value: unknown): unknown {
    if (typeof value === "string") return this.redact(value);
    if (typeof value === "number") {
      return this.isSecret(String(value)) ? "***" : value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.maskedShown(item));
    }
    if (value === null || typeof value !== "object") return value;
    if ("toJSON" in value && typeof value.toJSON === "function") {
      return this.maskedShown(value.toJSON());
    }
    const entries = Object.entries(value);
    const taken = new Set(
      entries.map(([key]) => key).filter((key) => this.redact(key) === key),
    );
    const result: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      let shown = this.redact(key);
      if (shown !== key) {
        const base = shown;
        for (let n = 2; taken.has(shown); n++) shown = `${base} (${n})`;
        taken.add(shown);
      }
      result[shown] = this.maskedShown(item);
    }
    return result;
  }

  /**
   * matches whole, for writers that emit a value unquoted such as a number,
   * where masking a substring would break the syntax
   */
  isSecret(text: string): boolean {
    return this.secrets.has(text) ||
      this.shownOnly?.secrets.has(text) === true;
  }

  /**
   * callers gate on this before redact, so it must answer true before any value
   * is loaded in a typed run
   */
  get hasSecrets(): boolean {
    return this.hasStoredSecrets || this.shownOnly?.hasSecrets === true;
  }
}

function maskedLogValue(
  value: unknown,
  containers: WeakSet<object>,
  scalars: Set<number | boolean | string> | undefined,
  seen: WeakMap<object, unknown>,
  depth: number,
): unknown {
  if (
    typeof value === "number" || typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return scalars?.has(value) ? "***" : value;
  }
  if (!value || typeof value !== "object") return value;
  if (containers.has(value) || depth >= 64) return "***";
  if (seen.has(value)) return seen.get(value);
  seen.set(value, "***");
  const mask = (child: unknown) =>
    maskedLogValue(child, containers, scalars, seen, depth + 1);
  try {
    if (value instanceof Map) {
      for (const [k, v] of value) {
        if (!Object.is(k, mask(k)) || !Object.is(v, mask(v))) return "***";
      }
    } else if (value instanceof Set) {
      for (const v of value) if (!Object.is(v, mask(v))) return "***";
    }
    if (ArrayBuffer.isView(value)) return value;
    const array = Array.isArray(value);
    const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(
      value,
    );
    let changed = false;
    for (const key of Reflect.ownKeys(descriptors)) {
      if (array && key === "length") continue;
      const descriptor = descriptors[key];
      // Accessors could return a marked object when the formatter reads them.
      if (!("value" in descriptor)) return "***";
      const masked = mask(descriptor.value);
      if (Object.is(masked, descriptor.value)) continue;
      descriptor.value = masked;
      changed = true;
    }
    let result = value;
    if (changed) {
      const proto = Object.getPrototypeOf(value);
      if (!array && proto !== Object.prototype && proto !== null) return "***";
      result = Object.defineProperties(
        array ? [] : Object.create(proto),
        descriptors,
      );
    }
    seen.set(value, result);
    return result;
  } catch {
    return "***";
  }
}
