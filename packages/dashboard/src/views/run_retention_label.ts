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

import { pluralize } from "../lib/format.ts";

export interface RunRetentionLabel {
  text: string;
  /** set when no automatic pass applies the retention */
  note?: string;
}

const UNITS: Record<string, string> = {
  m: "minute",
  h: "hour",
  d: "day",
  w: "week",
  mo: "month",
  y: "year",
};

const SOURCES: Record<string, string> = {
  workflow: "workflow override",
  repo: "inherited from repo",
  default: "run gc default",
};

/**
 * Translate a workflow.get reply's runRetention into the label the workflow
 * view shows, e.g. "14 days · workflow override". Returns null when the reply
 * has none or its shape is unexpected, so an older serve shows nothing.
 */
export function runRetentionLabel(value: unknown): RunRetentionLabel | null {
  if (typeof value !== "object" || value === null) return null;
  const { duration, source, enforced } = value as Record<string, unknown>;
  if (typeof duration !== "string" || typeof source !== "string") return null;
  const match = duration.match(/^(\d+)(mo|y|h|m|d|w)$/);
  const sourceText = SOURCES[source];
  if (!match || sourceText === undefined) return null;
  const text = `${
    pluralize(Number(match[1]), UNITS[match[2]])
  } · ${sourceText}`;
  if (enforced === true) return { text };
  return {
    text,
    note: "Applied only by swamp run gc, never by an automatic pass",
  };
}
