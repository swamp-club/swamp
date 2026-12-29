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

const SEQUENCE_DIGITS = 16;

// The whole shape is matched: a bare UUID can itself start with decimal digits.
const SEQUENCED_NAME =
  /^(\d{16})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl$/;

export function auditDayPrefix(date: string): string {
  return `events/${date}/`;
}

/** sequences is null when an event has none; the name then carries no sequence */
export function auditEventKey(
  date: string,
  sequences: readonly number[] | null,
): string {
  const highest = (sequences ?? []).reduce((a, b) => Math.max(a, b), -1);
  const usable = sequences?.every((s) => Number.isSafeInteger(s) && s >= 0) &&
    highest >= 0;
  const prefix = usable
    ? `${String(highest).padStart(SEQUENCE_DIGITS, "0")}-`
    : "";
  return `${auditDayPrefix(date)}${prefix}${crypto.randomUUID()}.jsonl`;
}

export function sequenceOfAuditKey(key: string): number | null {
  const match = SEQUENCED_NAME.exec(key.slice(key.lastIndexOf("/") + 1));
  if (match === null) return null;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : null;
}
