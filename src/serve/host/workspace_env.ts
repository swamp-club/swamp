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

import { isHostControlledEnvName } from "./child_env.ts";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXPORT_PREFIX = /^export\s+/;

export type WorkspaceEnvParse =
  | { readonly ok: true; readonly env: WorkspaceEnv }
  | { readonly ok: false; readonly reason: string };

/**
 * a workspace's own environment variables, laid over what it inherits from
 * the host; a refusal names a line and a variable, never a value
 */
export class WorkspaceEnv {
  static readonly EMPTY = new WorkspaceEnv({});

  private constructor(
    private readonly values: Readonly<Record<string, string>>,
  ) {}

  /**
   * blank lines, # comments and NAME=value, optionally after export; a value
   * wholly in single or double quotes loses them, and nothing is expanded
   */
  static parse(
    text: string,
    os: typeof Deno.build.os = Deno.build.os,
  ): WorkspaceEnvParse {
    const values: Record<string, string> = {};
    const seen = new Set<string>();
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const lineNumber = index + 1;
      const line = lines[index].trim();
      if (line === "" || line.startsWith("#")) continue;
      const assignment = line.replace(EXPORT_PREFIX, "");
      const equals = assignment.indexOf("=");
      const name = equals === -1 ? "" : assignment.slice(0, equals);
      if (!NAME.test(name)) {
        return refused(`line ${lineNumber} is not NAME=value`);
      }
      const value = unquoted(assignment.slice(equals + 1));
      if (value === null) {
        return refused(
          `line ${lineNumber} sets ${name} with a quote that is not closed`,
        );
      }
      if (value.includes("\0")) {
        return refused(
          `line ${lineNumber} sets ${name} with a NUL character, which no environment variable can hold`,
        );
      }
      if (isHostControlledEnvName(name)) {
        return refused(
          `line ${lineNumber} sets ${name}, which the host sets for every workspace; a serve setting belongs in the workspace's serve.yaml`,
        );
      }
      // Windows spells names in any case, so Foo and FOO are one variable
      const key = os === "windows" ? name.toUpperCase() : name;
      if (seen.has(key)) {
        return refused(`line ${lineNumber} sets ${name} a second time`);
      }
      seen.add(key);
      values[name] = value;
    }
    return { ok: true, env: new WorkspaceEnv(values) };
  }

  entries(): Readonly<Record<string, string>> {
    return { ...this.values };
  }

  isEmpty(): boolean {
    return Object.keys(this.values).length === 0;
  }

  equals(other: WorkspaceEnv): boolean {
    const names = Object.keys(this.values);
    return names.length === Object.keys(other.values).length &&
      names.every((name) =>
        Object.hasOwn(other.values, name) &&
        other.values[name] === this.values[name]
      );
  }
}

function refused(reason: string): WorkspaceEnvParse {
  return { ok: false, reason };
}

/** null for a value that opens a quote it does not close */
function unquoted(raw: string): string | null {
  const first = raw[0];
  if (first !== '"' && first !== "'") return raw;
  if (raw.length < 2 || raw[raw.length - 1] !== first) return null;
  return raw.slice(1, -1);
}
