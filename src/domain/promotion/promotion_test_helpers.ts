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

import fc from "fast-check";

// Deno 2.9.8's V8 JSON.parse can misread a key holding a backslash, and asStored parses every item
export function arbStorableJson(): fc.Arbitrary<fc.JsonValue> {
  return fc.jsonValue().map((value) =>
    withoutBackslashKeys(value) as fc.JsonValue
  );
}

export function storableKey(key: string): string {
  return key.replaceAll("\\", "/");
}

function withoutBackslashKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBackslashKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map((
      [key, inner],
    ) => [storableKey(key), withoutBackslashKeys(inner)]),
  );
}
