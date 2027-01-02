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

/** What a refusal was about, for a gate, a workflow or a person to act on. */
export type FactoryErrorCode =
  | "subject_invalid"
  | "subject_not_current"
  | "subject_other_item"
  | "note_name_invalid"
  | "note_source_refused"
  | "process_missing"
  | "item_call_failed"
  | "rule_invalid"
  | "settings_invalid"
  | "already_open"
  | "runner_exists"
  | "schema_unsupported"
  | "data_invalid"
  | "by_invalid"
  | "item_not_open"
  | "answer_invalid"
  | "answer_unreadable"
  | "finding_unknown"
  | "not_allowed"
  | "receipt_invalid";

/**
 * Only at the end, where FactoryError puts it: a message may quote a subject,
 * and a digest can hold text that looks like a code.
 */
const CODE_PATTERN = /\s*\[factory:([a-z_]+)\]$/;

/**
 * The one error shape of the kit. The code is part of the message because
 * runModel hands a caller only the message of a failed call.
 */
export class FactoryError extends Error {
  readonly code: FactoryErrorCode;

  constructor(code: FactoryErrorCode, message: string) {
    super(`${message} [factory:${code}]`);
    this.name = "FactoryError";
    this.code = code;
  }
}

/** The factory code inside a message, also after it crossed a runModel call. */
export function errorCodeOf(message: string): string | undefined {
  return message.match(CODE_PATTERN)?.[1];
}

/** The message without its code, to quote inside another FactoryError. */
export function withoutErrorCode(message: string): string {
  return message.replace(CODE_PATTERN, "");
}
