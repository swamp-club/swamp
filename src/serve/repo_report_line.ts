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

import { HostedRepoFacts } from "../domain/serve/hosted_repo_facts.ts";

/** the host cuts a child's longer output line here, so a longer report would not parse */
export const MAX_CHILD_LINE_CHARS = 8_192;

const REPORT_START = '{"status":"repo",';

/** names as many extensions as fit one line */
export function formatRepoReportLine(facts: HostedRepoFacts): string {
  let count = facts.toJSON().extensions.length;
  let line = lineOf(facts);
  while (line.length > MAX_CHILD_LINE_CHARS && count > 0) {
    line = lineOf(facts.withExtensionsUpTo(--count));
  }
  return line;
}

function lineOf(facts: HostedRepoFacts): string {
  return JSON.stringify({ status: "repo", repo: facts });
}

/** null for any line that is not a well-formed repo report */
export function parseRepoReportLine(line: string): HostedRepoFacts | null {
  // every log line of a child passes here, and is parsed again as a log record
  if (!line.startsWith(REPORT_START)) return null;
  try {
    return HostedRepoFacts.parse(JSON.parse(line).repo);
  } catch {
    return null;
  }
}
