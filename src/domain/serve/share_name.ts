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

import { isScopedExtensionName } from "../extensions/extension_name.ts";
import type { InstanceId } from "./instance_id.ts";

export const MAX_SHARE_NAME_LENGTH = 200;
export const MAX_SHARE_SLUG_LENGTH = 32;
export const SHARE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const DEFAULT_SHARE_MAX_BYTES = 8 * 1024 * 1024;
/** no declaration may raise a share's cap past this */
export const SHARE_MAX_BYTES_CEILING = 32 * 1024 * 1024;
/** bounds a check-in body well under the hub's 64 KiB cap */
export const MAX_SHARES_PER_CHECK_IN = 32;

export const INSTANCE_ID_PLACEHOLDER = "{instanceId}";

export class ShareNameError extends Error {
  constructor(readonly reason: string) {
    super(`Invalid share name: ${reason}`);
    this.name = "ShareNameError";
  }
}

/** the rule a share slug breaks, or undefined when it is valid */
export function shareSlugProblem(input: unknown): string | undefined {
  if (typeof input !== "string") return "expected a string";
  if (input === "") return "must not be empty";
  if (input.length > MAX_SHARE_SLUG_LENGTH) {
    return `must be at most ${MAX_SHARE_SLUG_LENGTH} characters`;
  }
  if (!SHARE_SLUG_PATTERN.test(input)) {
    return "may contain only lower-case letters, digits and '-', and starts with a letter or digit";
  }
  return undefined;
}

/** <extension name>/<share>, e.g. @swamp/instance-sbom/sbom; never echoes the refused value */
export class ShareName {
  private constructor(
    readonly extension: string,
    readonly share: string,
  ) {}

  get value(): string {
    return `${this.extension}/${this.share}`;
  }

  static problem(input: unknown): string | undefined {
    if (typeof input !== "string") return "expected a string";
    if (input.length > MAX_SHARE_NAME_LENGTH) {
      return `must be at most ${MAX_SHARE_NAME_LENGTH} characters`;
    }
    const slash = input.lastIndexOf("/");
    if (slash <= 0) return "expected <extension>/<share>";
    if (!isScopedExtensionName(input.slice(0, slash))) {
      return "the extension part must be a scoped extension name, @collective/name";
    }
    const slug = shareSlugProblem(input.slice(slash + 1));
    return slug === undefined ? undefined : `the share part ${slug}`;
  }

  static parse(input: unknown): ShareName {
    const reason = ShareName.problem(input);
    if (reason !== undefined) throw new ShareNameError(reason);
    const value = input as string;
    const slash = value.lastIndexOf("/");
    return new ShareName(value.slice(0, slash), value.slice(slash + 1));
  }

  equals(other: ShareName): boolean {
    return this.value === other.value;
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** SHA-256 of the exact bytes a member uploads, as 64 lower-case hex characters */
export class ShareDigest {
  private constructor(readonly value: string) {}

  static isValid(input: unknown): input is string {
    return typeof input === "string" && DIGEST_PATTERN.test(input);
  }

  static parse(input: unknown): ShareDigest {
    if (!ShareDigest.isValid(input)) {
      throw new Error("A share digest is 64 lower-case hex characters");
    }
    return new ShareDigest(input);
  }

  static async of(bytes: Uint8Array): Promise<ShareDigest> {
    const hash = await crypto.subtle.digest(
      "SHA-256",
      bytes as Uint8Array<ArrayBuffer>,
    );
    return new ShareDigest(
      Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0"))
        .join(""),
    );
  }

  equals(other: ShareDigest): boolean {
    return this.value === other.value;
  }

  toString(): string {
    return this.value;
  }
}

/** what an extension declares it can share, and the swamp data each instance reads it from */
export interface ShareDeclaration {
  readonly name: ShareName;
  readonly dataType: string;
  /** may hold {instanceId}, filled with the reading instance's own id */
  readonly dataName: string;
  readonly maxBytes: number;
}

export function shareDataNameFor(
  declaration: Pick<ShareDeclaration, "dataName">,
  instanceId: InstanceId,
): string {
  return declaration.dataName.replaceAll(
    INSTANCE_ID_PLACEHOLDER,
    instanceId.value,
  );
}

const DATA_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
export const MAX_SHARE_DATA_NAME_LENGTH = 200;
const SAMPLE_INSTANCE_ID = "00000000-0000-4000-8000-000000000000";

/** the rule a declared data name breaks once {instanceId} is filled, or undefined */
export function shareDataNameProblem(input: unknown): string | undefined {
  if (typeof input !== "string") return "expected a string";
  const filled = input.replaceAll(INSTANCE_ID_PLACEHOLDER, SAMPLE_INSTANCE_ID);
  if (filled === "") return "must not be empty";
  if (filled.length > MAX_SHARE_DATA_NAME_LENGTH) {
    return `must be at most ${MAX_SHARE_DATA_NAME_LENGTH} characters`;
  }
  if (!DATA_NAME_PATTERN.test(filled)) {
    return "may contain only letters, digits, '.', '-', '_' and {instanceId}";
  }
  return undefined;
}
