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

import { join } from "@std/path";
import { loadInstalledExtensionManifest } from "../../domain/extensions/installed_extension_lookup.ts";
import {
  type ExtensionManifest,
  parseExtensionManifest,
} from "../../domain/extensions/extension_manifest.ts";
import {
  discoverManifestPaths,
  MANIFEST_MAX_BYTES,
} from "../../domain/extensions/manifest_cross_kind_discovery.ts";
import { isControlPlaneModelType } from "../../domain/models/control_plane_types.ts";
import {
  DEFAULT_SHARE_MAX_BYTES,
  shareCollectTypeProblem,
} from "../../domain/extensions/manifest_share.ts";
import {
  type ShareDeclaration,
  ShareName,
} from "../../domain/serve/share_name.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { readInstalledEntries } from "../../infrastructure/persistence/installed_entries.ts";
import { resolvePulledExtensionsRoot } from "../../infrastructure/persistence/paths.ts";
import { resolveMountedSources } from "../../infrastructure/persistence/swamp_sources_repository.ts";

const logger = getSwampLogger(["serve", "federation"]);

/** a pull or removal is seen within this long, without a read per request */
export const DECLARED_SHARES_TTL_MS = 30_000;

export type DeclaredShares = () => Promise<
  ReadonlyMap<string, ShareDeclaration>
>;

export interface ShareDeclarationSources {
  readonly repoDir: string;
  readonly lockfilePath: string;
  /** the repo's own extension dirs, as the loader resolves them */
  readonly localDirs: readonly string[];
}

export interface InstalledShareOptions extends ShareDeclarationSources {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly read?: (
    sources: ShareDeclarationSources,
  ) => Promise<ShareDeclarationRead>;
}

export interface ShareDeclarationWarning {
  readonly message: string;
  readonly properties: Record<string, string>;
}

export interface ShareDeclarationRead {
  readonly declared: Map<string, ShareDeclaration>;
  readonly warnings: readonly ShareDeclarationWarning[];
}

interface Declared {
  readonly declaration: ShareDeclaration;
  readonly origin: string;
}

function errorText(error: unknown): string {
  return escapeControlCharacters(
    error instanceof Error ? error.message : String(error),
  );
}

// one bad declaration is skipped; it never stops the node's other shares
function sharesOf(
  manifest: ExtensionManifest,
  origin: string,
  warnings: ShareDeclarationWarning[],
): ShareDeclaration[] {
  const name = escapeControlCharacters(manifest.name);
  const out: ShareDeclaration[] = [];
  for (const share of manifest.shares ?? []) {
    // a control-plane type's methods handle secrets and serve's own records
    if (isControlPlaneModelType(share.collect.type)) {
      warnings.push({
        message:
          "Extension {name} at {origin} declares share {share} over a control-plane type; it is ignored",
        properties: { name, origin, share: share.name },
      });
      continue;
    }
    const fullName = `${manifest.name}/${share.name}`;
    const nameProblem = ShareName.problem(fullName);
    if (nameProblem !== undefined) {
      warnings.push({
        message:
          "Extension {name} at {origin} declares a share whose name {problem}; it is ignored",
        properties: { name, origin, problem: nameProblem },
      });
      continue;
    }
    const typeProblem = shareCollectTypeProblem(
      manifest.name,
      share.collect.type,
    );
    if (typeProblem !== undefined) {
      warnings.push({
        message:
          "Extension {name} at {origin} declares share {share} whose collect type {problem}; it is ignored",
        properties: { name, origin, share: share.name, problem: typeProblem },
      });
      continue;
    }
    out.push({
      name: ShareName.parse(fullName),
      collect: share.collect,
      maxBytes: share.maxBytes ?? DEFAULT_SHARE_MAX_BYTES,
    });
  }
  return out;
}

async function readManifestFile(path: string): Promise<ExtensionManifest> {
  const stat = await Deno.stat(path);
  if (stat.size > MANIFEST_MAX_BYTES) {
    throw new Error(`the manifest is larger than ${MANIFEST_MAX_BYTES} bytes`);
  }
  return parseExtensionManifest(await Deno.readTextFile(path));
}

/** a kind dir, walked as the loader's manifest discovery walks it, or a root, of which only the manifest file is read */
interface ManifestSearch {
  readonly dir: string;
  readonly rootOnly?: boolean;
}

// manifest.yaml wins over manifest.yml, so one root never declares twice
const ROOT_MANIFEST_NAMES = ["manifest.yaml", "manifest.yml"] as const;

async function rootManifestPath(dir: string): Promise<string | undefined> {
  for (const name of ROOT_MANIFEST_NAMES) {
    const path = join(dir, name);
    try {
      if ((await Deno.stat(path)).isFile) return path;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return undefined;
}

// sorted within a dir only: the order of dirs is the loader's precedence
async function manifestPathsOf(search: ManifestSearch): Promise<string[]> {
  if (search.rootOnly) {
    const path = await rootManifestPath(search.dir);
    return path === undefined ? [] : [path];
  }
  return (await discoverManifestPaths([search.dir])).sort();
}

function rootAndDirs(root: string, dirs: readonly string[]): ManifestSearch[] {
  return [{ dir: root, rootOnly: true }, ...dirs.map((dir) => ({ dir }))];
}

// a manifest already read, as when a source sits inside the repo's own dirs, is read once
async function manifestsUnder(
  searches: readonly ManifestSearch[],
  label: string,
  seen: Set<string>,
  warnings: ShareDeclarationWarning[],
): Promise<Array<{ manifest: ExtensionManifest; origin: string }>> {
  const out: Array<{ manifest: ExtensionManifest; origin: string }> = [];
  for (const search of searches) {
    let paths: string[];
    try {
      paths = await manifestPathsOf(search);
    } catch (error) {
      warnings.push({
        message: "Extension manifests not searched for shares: {error}",
        properties: { error: errorText(error) },
      });
      continue;
    }
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      const origin = `${label} ${escapeControlCharacters(path)}`;
      try {
        out.push({ manifest: await readManifestFile(path), origin });
      } catch (error) {
        warnings.push({
          message: "The manifest of {origin} is not read for shares: {error}",
          properties: { origin, error: errorText(error) },
        });
      }
    }
  }
  return out;
}

// a flat source's dirs include its root, so its root is walked as a kind dir
async function sourcedSearches(
  repoDir: string,
  warnings: ShareDeclarationWarning[],
): Promise<ManifestSearch[]> {
  try {
    return (await resolveMountedSources(repoDir))
      .filter((source) => source.kinds.includes("models"))
      .flatMap((source) => rootAndDirs(source.root, source.dirs));
  } catch (error) {
    warnings.push({
      message: "Mounted extension sources are not read for shares: {error}",
      properties: { error: errorText(error) },
    });
    return [];
  }
}

async function pulledManifests(
  repoDir: string,
  lockfilePath: string,
): Promise<Array<{ manifest: ExtensionManifest; origin: string }>> {
  const { entries } = await readInstalledEntries(lockfilePath);
  const pulledRoot = resolvePulledExtensionsRoot(repoDir);
  const out: Array<{ manifest: ExtensionManifest; origin: string }> = [];
  for (const name of Object.keys(entries).sort()) {
    let manifest;
    try {
      manifest = await loadInstalledExtensionManifest(pulledRoot, name);
    } catch (error) {
      logger.debug("Skipping the manifest of {name}: {error}", {
        name: escapeControlCharacters(name),
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (manifest === null || manifest.name !== name) continue;
    out.push({
      manifest,
      origin: `pulled extension ${escapeControlCharacters(name)}`,
    });
  }
  return out;
}

/** the repo's own extensions win over mounted sources, which win over pulled ones, as the loader does */
export async function readShareDeclarations(
  sources: ShareDeclarationSources,
): Promise<ShareDeclarationRead> {
  const warnings: ShareDeclarationWarning[] = [];
  const seen = new Set<string>();
  const local = await manifestsUnder(
    rootAndDirs(sources.repoDir, sources.localDirs),
    "the repo's extension at",
    seen,
    warnings,
  );
  const sourced = await manifestsUnder(
    await sourcedSearches(sources.repoDir, warnings),
    "the mounted source extension at",
    seen,
    warnings,
  );
  const pulled = await pulledManifests(sources.repoDir, sources.lockfilePath);
  const kept = new Map<string, Declared>();
  for (const { manifest, origin } of [...local, ...sourced, ...pulled]) {
    for (const declaration of sharesOf(manifest, origin, warnings)) {
      const share = declaration.name.value;
      const winner = kept.get(share);
      if (winner !== undefined) {
        warnings.push({
          message:
            "Share {share} is declared by {kept} and by {shadowed}; the one from {kept} is used",
          properties: { share, kept: winner.origin, shadowed: origin },
        });
        continue;
      }
      kept.set(share, { declaration, origin });
    }
  }
  return {
    declared: new Map(
      [...kept].map(([share, { declaration }]) => [share, declaration]),
    ),
    warnings,
  };
}

// sorted, so the same warnings in another order are not logged again
function warningsKey(warnings: readonly ShareDeclarationWarning[]): string {
  return JSON.stringify(warnings.map((w) => JSON.stringify(w)).sort());
}

/**
 * read at most once per TTL, one read at a time; a failed read is retried on
 * the next call, and warnings are logged again only once they change
 */
export function installedShareDeclarations(
  options: InstalledShareOptions,
): DeclaredShares {
  const ttlMs = options.ttlMs ?? DECLARED_SHARES_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { at: number; value: Map<string, ShareDeclaration> } | undefined;
  let pending: Promise<Map<string, ShareDeclaration>> | undefined;
  let logged: string | undefined;
  return async () => {
    if (cached !== undefined && now() - cached.at < ttlMs) return cached.value;
    pending ??= (options.read ?? readShareDeclarations)(options).then(
      ({ declared, warnings }) => {
        const key = warningsKey(warnings);
        if (key !== logged) {
          logged = key;
          for (const warning of warnings) {
            logger.warn(warning.message, warning.properties);
          }
        }
        cached = { at: now(), value: declared };
        return declared;
      },
    ).finally(() => {
      pending = undefined;
    });
    return await pending;
  };
}

export function acceptedShareCaps(
  declared: DeclaredShares,
): () => Promise<ReadonlyMap<string, number>> {
  return async () =>
    new Map(
      [...(await declared()).values()].map((d) => [d.name.value, d.maxBytes]),
    );
}
