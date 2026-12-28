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

import type { Environment } from "cel-js";
import {
  assertDataQueryArguments,
  createQueryEnvironment,
} from "../../domain/data/data_query_service.ts";
import { dataQueryCalls } from "../../domain/expressions/data_query_calls.ts";
import { analyzeVaultCalls } from "../../domain/expressions/vault_call_syntax.ts";
import { queryViewEnvironment } from "./query_view.ts";

let environment: Environment | undefined;

/** the reason a data.query() in the expression fails whatever data it reads */
export function checkDataQueries(expression: string): string | undefined {
  let calls;
  try {
    calls = dataQueryCalls(analyzeVaultCalls(expression).ast);
  } catch {
    return undefined;
  }
  environment ??= queryViewEnvironment(createQueryEnvironment());
  for (const call of calls) {
    try {
      assertDataQueryArguments(environment, call);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return undefined;
}
