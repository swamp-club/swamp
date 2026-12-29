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

import { definitionNameViolation } from "../definitions/definition.ts";
import { workflowNameViolation } from "../workflows/workflow.ts";
import { isValidVaultName, VAULT_NAME_RULE } from "../vaults/vault_name.ts";
import type { PromotionItemKind } from "./promotion_item.ts";

/** the rule a serve's create refuses the name by; an edit of an existing item checks none */
export function serverNameViolation(
  kind: PromotionItemKind,
  name: string,
): string | undefined {
  switch (kind) {
    case "behavior":
      return definitionNameViolation(name);
    case "workflow":
      return workflowNameViolation(name);
    case "vault":
      return isValidVaultName(name) ? undefined : VAULT_NAME_RULE;
    case "extension":
      return undefined;
  }
}
