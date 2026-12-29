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

import { parse as parseYaml } from "@std/yaml";
import { writeServeConfigText } from "./serve_config.ts";
import { isDeepStrictEqual } from "node:util";
import { UserError } from "../domain/errors.ts";

export type ServeConfigEditRefusal =
  | "not_a_mapping"
  | "other_version"
  | "not_version_2"
  | "already_federated"
  | "would_change_settings";

export class ServeConfigEditRefused extends UserError {
  constructor(readonly reason: ServeConfigEditRefusal, message: string) {
    super(message);
  }
}

function parseMapping(text: string): Record<string, unknown> {
  const parsed = parseYaml(text);
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ServeConfigEditRefused(
      "not_a_mapping",
      "serve.yaml is not a YAML mapping",
    );
  }
  return parsed as Record<string, unknown>;
}

// the edit must change exactly what it says, or nothing is written
function confirm(text: string, expected: Record<string, unknown>): string {
  let same = false;
  try {
    same = isDeepStrictEqual(parseMapping(text), expected);
  } catch {
    same = false;
  }
  if (!same) {
    throw new ServeConfigEditRefused(
      "would_change_settings",
      "serve.yaml could not be edited in place without changing other settings; edit it by hand",
    );
  }
  return text;
}

const TOP_LEVEL_VERSION = /^version[ \t]*:[^\n]*$/m;
const DOCUMENT_START = /^---[ \t]*(#[^\n]*)?$/m;

function insertFirstLine(text: string, line: string): string {
  const marker = DOCUMENT_START.exec(text);
  if (marker !== null) {
    const at = marker.index + marker[0].length;
    return `${text.slice(0, at)}\n${line}${text.slice(at)}`;
  }
  return `${line}\n${text}`;
}

/** version: 2 as the first key, every other byte kept */
export function stampVersion2(text: string): string {
  const before = parseMapping(text);
  const version = before.version;
  if (version === 2) return text;
  if (version !== undefined && version !== 1) {
    throw new ServeConfigEditRefused(
      "other_version",
      "serve.yaml has a version other than 1 or 2",
    );
  }
  const stamped = version === 1
    ? text.replace(TOP_LEVEL_VERSION, "version: 2")
    : insertFirstLine(text, "version: 2");
  return confirm(stamped, { ...before, version: 2 });
}

export function addFederationMember(
  text: string,
  hubUrl: string,
  tokenFile: string,
): string {
  const before = parseMapping(text);
  if (before.version !== 2) {
    throw new ServeConfigEditRefused(
      "not_version_2",
      "serve.yaml must be version 2 first",
    );
  }
  if (before.federation !== undefined) {
    throw new ServeConfigEditRefused(
      "already_federated",
      "serve.yaml already has a federation block",
    );
  }
  const body = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`;
  const block = [
    "federation:",
    `  hub: ${JSON.stringify(hubUrl)}`,
    `  join-token-file: ${JSON.stringify(tokenFile)}`,
    "",
  ].join("\n");
  return confirm(body + block, {
    ...before,
    federation: { hub: hubUrl, "join-token-file": tokenFile },
  });
}

export function newFederationMemberFile(
  hubUrl: string,
  tokenFile: string,
): string {
  return addFederationMember("version: 2\n", hubUrl, tokenFile);
}

/** written through a symlink to its real path, so the rename never replaces the link */
export async function writeServeConfig(
  path: string,
  text: string,
): Promise<void> {
  let target = path;
  try {
    target = await Deno.realPath(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await writeServeConfigText(target, text);
}
