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

import type { InputsSchema } from "../definitions/definition.ts";
import { coerceInputTypes } from "../inputs/input_coercion.ts";
import {
  type InputValidationError,
  InputValidationService,
} from "../inputs/input_validation_service.ts";
import { containsExpression } from "../expressions/expression_parser.ts";

export type RunInputCheck =
  | { readonly valid: true; readonly inputs: Record<string, unknown> }
  | { readonly valid: false; readonly errors: InputValidationError[] };

/**
 * the one check a run's inputs pass before the run exists, shared by a run
 * and by a signal deciding whether it may start one, so the two never disagree
 */
export function checkRunInputs(
  inputs: Record<string, unknown>,
  schema: InputsSchema,
): RunInputCheck {
  const coerced = coerceInputTypes(inputs, schema);
  const service = new InputValidationService();
  const withDefaults = service.applyDefaults(coerced, schema);
  const result = service.validate(
    service.defaultsForCheck(coerced, schema, containsExpression),
    schema,
  );
  return result.valid
    ? { valid: true, inputs: withDefaults }
    : { valid: false, errors: result.errors };
}
