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
 * The per-version analysis factors: what the README and the documentation
 * measure say about one version of an extension. Pure; the caller reads the
 * README and runs the measure.
 */

import type { DocumentationMeasurement } from "../documentation/measure.ts";

/** True if the markdown text contains a fenced code block. */
export function hasFencedCodeBlock(md: string): boolean {
  return /^```[\w-]*\s*\n[\s\S]*?\n```/m.test(md);
}

/** Count fenced code blocks; non-overlapping, same regex as the boolean check. */
export function countFencedCodeBlocks(md: string): number {
  const matches = md.match(/^```[\w-]*\s*\n[\s\S]*?\n```/gm);
  return matches ? matches.length : 0;
}

/** What the README and the documentation measure say about one version. */
export interface AnalysisFactors {
  hasReadme: boolean;
  hasReadmeExamples: boolean;
  allEntrypointsDocs: boolean;
  percentageDocumentedSymbols: number;
  allFastCheck: boolean;
  readmeLength: number | null;
  readmeCodeBlockCount: number | null;
  hasLicenseFile: boolean;
}

/** Compose the per-version analysis factors. Pure — no I/O. */
export function computeAnalysisFactors(input: {
  readme: string | null;
  hasLicenseFile: boolean;
  documentation: DocumentationMeasurement;
}): AnalysisFactors {
  const { readme, hasLicenseFile, documentation } = input;
  const docFailed = documentation.failure !== null;
  const entrypoints = docFailed ? [] : documentation.entrypoints;

  let totalSymbols = 0;
  let documentedSymbols = 0;
  for (const ep of entrypoints) {
    totalSymbols += ep.exportedSymbols;
    documentedSymbols += ep.documentedSymbols;
  }

  const hasReadmeFile = readme !== null;
  const hasReadme = hasReadmeFile || entrypoints.some((e) => e.hasModuleDoc);
  const hasReadmeExamples = readme ? hasFencedCodeBlock(readme) : false;
  const allEntrypointsDocs = entrypoints.length > 0 &&
    entrypoints.every((e) => e.hasModuleDoc);
  // an unmeasured source documents nothing; no symbols would otherwise read as 100%
  const ratio = docFailed
    ? 0
    : totalSymbols === 0
    ? 1
    : documentedSymbols / totalSymbols;
  const percentageDocumentedSymbols = Number(ratio.toFixed(4));

  const readmeLength = readme === null ? null : readme.length;
  const readmeCodeBlockCount = readme === null
    ? null
    : countFencedCodeBlocks(readme);

  return {
    hasReadme,
    hasReadmeExamples,
    allEntrypointsDocs,
    percentageDocumentedSymbols,
    // the slow-types check is retired; its row always earns
    allFastCheck: true,
    readmeLength,
    readmeCodeBlockCount,
    hasLicenseFile,
  };
}
