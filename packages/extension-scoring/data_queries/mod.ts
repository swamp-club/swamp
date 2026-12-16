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

/**
 * The spec-scoped-queries check: `queryData` calls whose literal predicate
 * picks records by `modelType` and `name` without `specName`, which files
 * it reads, and how acceptances and caps decide the `spec-scoped-queries`
 * factor.
 *
 * @module
 */

export {
  type DataQueryAcceptance,
  dataQueryAcceptanceMatcher,
  type DataQueryAccepted,
  type DataQueryFinding,
  type DataQueryLocatedFinding,
  type DataQueryResult,
  dataQueryTargets,
  detectUnscopedDataQueries,
  isUnscopedPredicate,
  MAX_DATA_QUERY_FILE_BYTES,
  MAX_DATA_QUERY_FILES,
  MAX_SCANNED_DATA_QUERY_FINDINGS,
  MAX_STORED_DATA_QUERY_FINDINGS,
  summarizeDataQueries,
  UNSCOPED_DATA_QUERY_RULE,
} from "./detector.ts";
export { SPEC_SCOPED_QUERIES_REMEDIATION } from "../rubric/score.ts";
