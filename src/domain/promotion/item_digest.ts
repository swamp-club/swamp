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

import { createHash } from "node:crypto";
import { UserError } from "../errors.ts";
import { canonicalJson } from "../expressions/expression_references.ts";
import type { PromotionItem, PromotionItemKind } from "./promotion_item.ts";

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** what each machine keeps for itself */
const IGNORED_FIELDS: Readonly<Record<PromotionItemKind, readonly string[]>> = {
  extension: [],
  vault: [],
  behavior: ["id", "typeVersion"],
  workflow: ["id"],
};

export class ItemDigest {
  private constructor(readonly value: string) {}

  static of(item: PromotionItem): ItemDigest {
    const ignored = IGNORED_FIELDS[item.kind];
    const covered = Object.fromEntries(
      Object.entries(item.content).filter(([field]) =>
        !ignored.includes(field)
      ),
    );
    return new ItemDigest(
      createHash("sha256").update(canonicalJson(covered)).digest("hex"),
    );
  }

  static parse(text: string): ItemDigest {
    if (!DIGEST_PATTERN.test(text)) {
      throw new UserError(
        "An item digest must be 64 lowercase hexadecimal characters.",
      );
    }
    return new ItemDigest(text);
  }

  equals(other: ItemDigest): boolean {
    return this.value === other.value;
  }

  toString(): string {
    return this.value;
  }
}
