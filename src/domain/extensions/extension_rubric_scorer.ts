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

import { join, resolve, SEPARATOR } from "@std/path";
import type {
  ExtensionManifest,
  PublishVisibility,
} from "./extension_manifest.ts";
import {
  type DocumentationMeasurement,
  measureDocumentation,
} from "@swamp-club/extension-scoring/documentation";
import {
  type AnalysisFactors,
  composeScore,
  computeAnalysisFactors,
  dependencyTrustEarnedPoints,
  type FactorStatus,
  gradeForPercentage,
  type NotAuditedFix,
  percentageIfProvisionalEarned,
  type PrivateSourceStanding,
  RUBRIC_VERSION,
  type ScoreGrade,
} from "@swamp-club/extension-scoring/rubric";
import {
  docFileLookup,
  EntrypointEscapesRootError,
  entrypointPaths,
  findManifestRoot as findManifestRootIn,
  LICENSE_FILENAMES,
  presentInOrder,
  README_FILENAMES,
} from "@swamp-club/extension-scoring/archive";
import { isValidManifestLicense } from "@swamp-club/extension-scoring/licensing";
import { markErrorPaths } from "../errors.ts";

/**
 * rubric rules live in @swamp-club/extension-scoring, shared with the registry;
 * repository-verified is provisional for a public repo URL (only the registry
 * calls the host API) but earned for an attested private source
 */

export interface RubricFactor {
  id: string;
  label: string;
  earnedPoints: number;
  maxPoints: number;
  status: FactorStatus;
  remediation?: string;
}

export interface RubricScore {
  rubricVersion: number;
  factors: RubricFactor[];
  earnedPoints: number;
  maxEarnablePoints: number;
  /** floor(earned × 100 / maxEarnablePoints): the registry's formula. */
  percentage: number;
  grade: ScoreGrade;
  ifProvisionalEarned: { percentage: number; grade: ScoreGrade } | null;
  allPassed: boolean;
  provisionalPoints: number;
  maxClientEarnablePoints: number;
  /** Why documentation could not be measured, or null; when set, the documentation factors score 0. */
  docAnalysisError: string | null;
}

export interface LocalScoreOptions {
  dependencyTrustBlockerCount?: number;
  dependencyNotAuditedCount?: number;
  dependencyNotAuditedFixes?: readonly NotAuditedFix[];
  dependencyLooseCount?: number;
  secretSafeDocs?: boolean;
  specScopedQueries?: boolean;
  privateSource?: PrivateSourceStanding;
}

/**
 * without a dependency audit, secret-docs or data-query check those factors
 * are unearned, as nothing vouched for them
 */
export function composeLocalScore(
  analysis: AnalysisFactors,
  manifest: ExtensionManifest,
  options: LocalScoreOptions = {},
  docAnalysisError: string | null = null,
): RubricScore {
  const counts = {
    blockerCount: options.dependencyTrustBlockerCount ?? 0,
    notAuditedCount: options.dependencyNotAuditedCount ?? 0,
    looseCount: options.dependencyLooseCount ?? 0,
  };
  const score = composeScore({
    scoredWith: RUBRIC_VERSION,
    analysis,
    licenseDeclared: isValidManifestLicense(manifest.license),
    dependencyTrust: {
      ...counts,
      earnedPoints: options.dependencyTrustBlockerCount === undefined
        ? 0
        : dependencyTrustEarnedPoints(counts),
      notAuditedFixes: options.dependencyNotAuditedFixes ?? [],
    },
    secretSafeDocs: options.secretSafeDocs ?? false,
    specScopedQueries: options.specScopedQueries ?? false,
    description: manifest.description,
    platforms: manifest.platforms,
    repository: {
      kind: "predicted",
      repository: manifest.repository,
      privateSource: options.privateSource ?? { kind: "unknown" },
    },
    docAnalysisError,
  });
  const factors = score.factors.map((f): RubricFactor => ({
    id: f.id,
    label: f.label,
    earnedPoints: f.earnedPoints,
    maxPoints: f.maxPoints,
    status: f.status,
    ...(f.remediation === undefined ? {} : { remediation: f.remediation }),
  }));
  const ifEarned = percentageIfProvisionalEarned(score);
  return {
    rubricVersion: score.rubricVersion,
    factors,
    earnedPoints: score.earnedPoints,
    maxEarnablePoints: score.maxPoints,
    percentage: score.percentage,
    grade: gradeForPercentage(score.percentage),
    ifProvisionalEarned: score.provisionalPoints === 0 ? null : {
      percentage: ifEarned,
      grade: gradeForPercentage(ifEarned),
    },
    allPassed: factors.every((r) =>
      r.status === "earned" || r.status === "provisional"
    ),
    provisionalPoints: score.provisionalPoints,
    maxClientEarnablePoints: score.maxPoints - score.provisionalPoints,
    docAnalysisError,
  };
}

/**
 * mirrors the registry's confirm-push: a republish keeps the stored visibility;
 * a first publish is private when the manifest asks or the collective's
 * namespace is private, whatever the manifest says otherwise
 */
export function predictPublishedPrivate(
  existing: { isPrivate: boolean } | null,
  manifestVisibility: PublishVisibility | undefined,
  privateNamespace: boolean,
): boolean {
  if (existing) return existing.isPrivate;
  return manifestVisibility === "private" || privateNamespace;
}

/**
 * domain owns the port so this module does not reach across layers; libswamp
 * wires the real extractor and tests inject a fake
 */
export type ExtractTarball = (
  source: ReadableStream<Uint8Array>,
  destDir: string,
) => Promise<void>;

export interface RubricScoreDeps {
  extractTarball: ExtractTarball;
}

export function createRubricScoreDeps(
  extractTarball: ExtractTarball,
): RubricScoreDeps {
  return { extractTarball };
}

/** Largest entrypoint or re-exported module, in bytes, the scorer reads. */
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

export async function scoreExtensionTarball(
  tarballBytes: Uint8Array,
  manifest: ExtensionManifest,
  deps: RubricScoreDeps,
  options?: LocalScoreOptions,
): Promise<RubricScore> {
  const tmpDir = await Deno.makeTempDir({ prefix: "swamp_quality_" });
  try {
    const extractDir = join(tmpDir, "extract");
    await Deno.mkdir(extractDir);

    try {
      await deps.extractTarball(
        ReadableStream.from([tarballBytes]),
        extractDir,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to extract tarball for scoring: ${message}`);
    }

    // Swamp CLI's archives put everything under `extension/`, so the
    // common case is extractDir/extension/manifest.yaml.
    const logicalRoot = await findManifestRoot(extractDir);

    const rootAbs = resolve(logicalRoot);
    const entrypoints = collectEntrypoints(logicalRoot, rootAbs, manifest);

    const realRoot = await Deno.realPath(rootAbs);
    const manifestFields = manifest as unknown as Record<string, unknown>;
    const readme = await findReadme(logicalRoot, realRoot, manifestFields);
    const hasLicenseFile = await findLicenseFile(
      logicalRoot,
      realRoot,
      manifestFields,
    );

    const documentation: DocumentationMeasurement = await measureDocumentation(
      entrypoints,
      await confinedReader(rootAbs),
    );
    const docAnalysisError = documentation.failure;

    const analysis = computeAnalysisFactors({
      readme,
      hasLicenseFile,
      documentation,
    });

    return composeLocalScore(
      analysis,
      manifest,
      options,
      docAnalysisError,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

// the archive may hold symlinks: a file whose real path leaves the root's real
// path, or is not a regular file, answers null
async function confinedFile(
  realRoot: string,
  path: string,
): Promise<{ real: string; size: number } | null> {
  try {
    const real = await Deno.realPath(path);
    if (!real.startsWith(realRoot + SEPARATOR)) return null;
    const info = await Deno.stat(real);
    return info.isFile ? { real, size: info.size } : null;
  } catch {
    return null;
  }
}

async function confinedReader(
  rootAbs: string,
): Promise<(path: string) => Promise<string | null>> {
  const realRoot = await Deno.realPath(rootAbs);
  return async (path) => {
    const file = await confinedFile(
      realRoot,
      join(rootAbs, ...path.split("/")),
    );
    if (file === null || file.size > MAX_SOURCE_BYTES) return null;
    try {
      return await Deno.readTextFile(file.real);
    } catch {
      return null;
    }
  };
}

export async function findManifestRoot(extractDir: string): Promise<string> {
  const found = await findManifestRootIn({
    hasManifest: async (dir) => {
      try {
        return (await Deno.stat(join(extractDir, dir, "manifest.yaml")))
          .isFile;
      } catch {
        return false;
      }
    },
    subdirectories: async (dir) => {
      const names: string[] = [];
      for await (const entry of Deno.readDir(join(extractDir, dir))) {
        if (entry.isDirectory) names.push(entry.name);
      }
      return names;
    },
  });
  if (found === null) {
    throw markErrorPaths(
      new Error(
        `No manifest.yaml found in extracted tarball at ${extractDir}`,
      ),
      [extractDir],
    );
  }
  return found === "" ? extractDir : join(extractDir, ...found.split("/"));
}

/** The manifest's entrypoints, archive-relative with forward slashes. */
export function collectEntrypoints(
  root: string,
  rootAbs: string,
  manifest: ExtensionManifest,
): string[] {
  let paths: string[];
  try {
    paths = entrypointPaths(manifest as unknown as Record<string, unknown>);
  } catch (err) {
    if (err instanceof EntrypointEscapesRootError) {
      throw markErrorPaths(new Error(err.message), [err.entry]);
    }
    throw err;
  }
  for (const p of paths) {
    const entryAbs = resolve(root, ...p.split("/"));
    if (entryAbs !== rootAbs && !entryAbs.startsWith(rootAbs + SEPARATOR)) {
      throw markErrorPaths(
        new Error(`Entrypoint escapes extraction root: ${p}`),
        [p],
      );
    }
  }
  return paths;
}

async function listNames(dir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
  } catch {
    // no such directory
  }
  return names;
}

async function findReadme(
  root: string,
  realRoot: string,
  manifest: Record<string, unknown>,
): Promise<string | null> {
  for (const { dir, names } of docFileLookup(manifest, README_FILENAMES)) {
    const abs = join(root, ...dir.split("/"));
    for (const name of presentInOrder(names, await listNames(abs))) {
      const file = await confinedFile(realRoot, join(abs, name));
      if (file === null) continue;
      try {
        return await Deno.readTextFile(file.real);
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

async function findLicenseFile(
  root: string,
  realRoot: string,
  manifest: Record<string, unknown>,
): Promise<boolean> {
  for (const { dir, names } of docFileLookup(manifest, LICENSE_FILENAMES)) {
    const abs = join(root, ...dir.split("/"));
    for (const name of presentInOrder(names, await listNames(abs))) {
      const file = await confinedFile(realRoot, join(abs, name));
      if (file !== null && file.size > 0) return true;
    }
  }
  return false;
}
