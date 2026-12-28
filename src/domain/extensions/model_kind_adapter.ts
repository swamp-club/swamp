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

import { z } from "zod";
import { dirname, join, resolve } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { isZodSchemaLike } from "../zod_compat.ts";
import { bundleExtension } from "../models/bundle.ts";
import { ModelType } from "../models/model_type.ts";
import { isControlPlaneModelType } from "../models/control_plane_types.ts";
import { CalVer } from "../models/calver.ts";
import {
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
  type LifecycleSelect,
  LifecycleSelectSchema,
  unknownLifecycleFields,
  validateLifecycle,
} from "../models/lifecycle.ts";
import {
  type CheckDefinition,
  type CheckResult,
  type DataHandle,
  type DeclaredExtensionAssets,
  type ExpectedLifecycleAttacher,
  type ExtensionMemberSet,
  FileOutputSpecSchema,
  type MethodContext,
  type MethodDefinition,
  type MethodKind,
  type MethodResult,
  type ModelDefinition,
  modelRegistry,
  type ResourceOutputSpec,
  ResourceOutputSpecSchema,
  type VersionUpgrade,
} from "../models/model.ts";
import type {
  ExtensionCatalogStore,
  ExtensionTypeRow,
} from "../../infrastructure/persistence/extension_catalog_store.ts";
import {
  bundleNamespace,
  SWAMP_DATA_DIR,
  SWAMP_SUBDIRS,
} from "../../infrastructure/persistence/paths.ts";
import type {
  AddOnSource,
  CatalogLifecycleDeclarations,
  ExtensionLoadResult,
  KindAdapter,
  LifecycleDeclaration,
  RegistrationContext,
  ValidationResult,
} from "./kind_adapter.ts";
import { primaryExport } from "./kind_adapter.ts";
import {
  declaresExport,
  EXPORT_DECLARATION_PATTERNS,
  findExportDeclaration,
  sourceFromExportDeclaration,
} from "./export_declaration.ts";
import { stripCommentsAndStrings } from "./extension_quality_checker.ts";
import { emitExtensionLoadWarning } from "../../infrastructure/logging/extension_load_warnings.ts";
import { parseExtensionManifest } from "./extension_manifest.ts";
import { hasBehaviorDefinition } from "./extension_content_extractor.ts";
import {
  compareExtensionPrecedence,
  contributorTier,
  type ExtensionContributor,
} from "./extension_precedence.ts";
import { evictRemovedBundles } from "./bundle_eviction.ts";
import {
  sourceSnapshotChanged,
  StaleExtensionSourceError,
} from "./source_snapshot.ts";
import { realCanonicalPath } from "../../infrastructure/persistence/canonicalize_path.ts";
import { markErrorPaths } from "../errors.ts";
import { findLoaderDenoConfig } from "./dependency_resolution/extension_project.ts";
import {
  BEHAVIOR_EXPORT_NAME,
  MODEL_EXPORT_NAME,
} from "../terminology/behavior_aliases.ts";

const logger = getLogger(["swamp", "models", "loader"]);

/**
 * rows whose source is gone are deleted with their bundles: a surviving bundle
 * would attach old code, and a missing one fails with ENOENT on rebuild
 */
function liveExtensionRows(
  catalog: ExtensionCatalogStore,
  typeNormalized: string,
): ExtensionTypeRow[] {
  const live: ExtensionTypeRow[] = [];
  const removed: ExtensionTypeRow[] = [];
  const rows = catalog.findExtensionsForType(typeNormalized);
  // an extension listing several types is catalogued under its first one;
  // its other types find it through the attachers the catalog expects
  const seen = new Set(rows.map((row) => row.source_path));
  const { expected } = modelRegistry.lifecycleAttachmentsOf(typeNormalized);
  for (const attacher of expected.values()) {
    const path = attacher.catalogSourcePath;
    if (path === undefined || seen.has(path)) continue;
    const row = catalog.findBySourcePath(path);
    if (row?.kind !== "extension" || (row.state ?? "Indexed") !== "Indexed") {
      continue;
    }
    seen.add(path);
    rows.push(row);
  }
  for (const row of rows) {
    try {
      Deno.statSync(row.source_path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        catalog.removeByRawSourcePath(row.source_path);
        removed.push(row);
        continue;
      }
    }
    live.push(row);
  }
  evictRemovedBundles(removed, catalog);
  return live;
}

const attachedExtensions: Map<string, Map<string, string>> = new Map();

export type ExtensionMemberKind = "method" | "check" | "resource";

/**
 * the definition reference tells an extension member from a base-model member
 * sharing its name: one whose current definition is not the recorded one did
 * not come from the recorded extension
 */
interface MemberProvenance {
  readonly contributor: ExtensionContributor;
  readonly definition: unknown;
  /** absent when the attach path gave no source, so the member cannot ship */
  readonly bundleSource?: () => Promise<string>;
}

const memberProvenance: Map<string, Map<string, MemberProvenance>> = new Map();

/** two extensions attaching lifecycles to one type are reported as this member */
const LIFECYCLE_MEMBER_KEY = "lifecycle:attached";

/**
 * A member name that more than one source provides for one model type, as
 * currently resolved. `winner` is the winning extension's canonical source
 * path, or null when a base-model member wins.
 */
export interface ExtensionMemberCollision {
  readonly type: string;
  readonly memberKind: ExtensionMemberKind | "lifecycle";
  readonly name: string;
  readonly winner: string | null;
  readonly losers: readonly string[];
}

interface CollisionState {
  winner: string | null;
  losers: Set<string>;
}

const memberCollisions: Map<string, Map<string, CollisionState>> = new Map();

export function clearAttachedExtensions(): void {
  attachedExtensions.clear();
  memberProvenance.clear();
  memberCollisions.clear();
  modelRegistry.clearLifecycleAttachments();
}

export function removeAttachedExtensionsForType(
  typeNormalized: string,
): void {
  attachedExtensions.delete(typeNormalized);
  memberProvenance.delete(typeNormalized);
  memberCollisions.delete(typeNormalized);
  modelRegistry.removeLifecycleAttachments(typeNormalized);
}

/**
 * frees members a removed source had won: that extension loses its attached
 * mark so the next pass claims the name; isRemoved is asked for both the
 * catalog spelling and the symlink-resolved one
 */
export function detachExtensionSources(
  typeNormalized: string,
  isRemoved: (sourcePath: string) => boolean,
): boolean {
  let changed = false;

  // a removed attacher ungates every type it targets; records stay for a
  // re-attach
  modelRegistry.removeLifecycleAttachmentsBySource(isRemoved);

  const provenance = memberProvenance.get(typeNormalized);
  if (provenance) {
    const members: ExtensionMemberSet = {};
    const sets: Record<ExtensionMemberKind, keyof ExtensionMemberSet> = {
      method: "methods",
      check: "checks",
      resource: "resources",
    };
    for (const [key, prov] of provenance) {
      if (!isRemoved(prov.contributor.sourcePath)) continue;
      const sep = key.indexOf(":");
      const set = sets[key.slice(0, sep) as ExtensionMemberKind];
      const bucket = (members[set] ??= {}) as Record<string, unknown>;
      bucket[key.slice(sep + 1)] = prov.definition;
      provenance.delete(key);
      changed = true;
    }
    modelRegistry.removeExtensionMembers(typeNormalized, members);
  }

  const freedLosers = new Set<string>();
  const collisions = memberCollisions.get(typeNormalized);
  if (collisions) {
    for (const [key, state] of collisions) {
      for (const loser of state.losers) {
        if (!isRemoved(loser)) continue;
        state.losers.delete(loser);
        changed = true;
      }
      if (state.winner !== null && isRemoved(state.winner)) {
        for (const loser of state.losers) freedLosers.add(loser);
        collisions.delete(key);
        changed = true;
      } else if (state.losers.size === 0) {
        collisions.delete(key);
      }
    }
  }

  // a source listing several types was marked attached on each of them
  for (const [type, paths] of attachedExtensions) {
    if (type === typeNormalized) continue;
    for (const sourcePath of [...paths.keys()]) {
      if (isRemoved(sourcePath)) paths.delete(sourcePath);
    }
  }

  const attached = attachedExtensions.get(typeNormalized);
  if (attached) {
    for (const sourcePath of [...attached.keys()]) {
      if (
        isRemoved(sourcePath) ||
        freedLosers.has(realCanonicalPath(sourcePath))
      ) {
        attached.delete(sourcePath);
        changed = true;
      }
    }
  }

  return changed;
}

/** reflects attach state, so it does not depend on warnings being re-emitted */
export function getExtensionMemberCollisions(): ExtensionMemberCollision[] {
  const out: ExtensionMemberCollision[] = [];
  for (const [type, members] of memberCollisions) {
    for (const [key, state] of members) {
      if (state.losers.size === 0) continue;
      const sep = key.indexOf(":");
      out.push({
        type,
        memberKind: key.slice(0, sep) as ExtensionMemberKind | "lifecycle",
        name: key.slice(sep + 1),
        winner: state.winner,
        losers: [...state.losers].sort(),
      });
    }
  }
  // Code-unit order, like compareExtensionPrecedence, so the listing is the
  // same on every host and locale.
  const byCodeUnit = (x: string, y: string) => x < y ? -1 : x > y ? 1 : 0;
  return out.sort((a, b) =>
    byCodeUnit(a.type, b.type) ||
    byCodeUnit(a.memberKind, b.memberKind) ||
    byCodeUnit(a.name, b.name)
  );
}

/** members are the ones the file wins now, not every one it declares */
export interface ShippableExtension {
  readonly sourcePath: string;
  readonly bundleSource: () => Promise<string>;
  readonly methods: readonly string[];
  readonly resources: readonly string[];
}

/**
 * checks are left out since a placed step skips them; a member whose attach
 * gave no source is left out too, so a worker reports it missing
 */
export function shippableExtensionMembers(
  typeNormalized: string,
): ShippableExtension[] {
  const provenance = memberProvenance.get(typeNormalized);
  const current = modelRegistry.get(typeNormalized);
  if (!provenance || !current) return [];
  const byFile = new Map<string, {
    contributor: ExtensionContributor;
    bundleSource: () => Promise<string>;
    methods: string[];
    resources: string[];
  }>();
  for (const [key, prov] of provenance) {
    if (prov.bundleSource === undefined) continue;
    const sep = key.indexOf(":");
    const kind = key.slice(0, sep) as ExtensionMemberKind;
    const name = key.slice(sep + 1);
    const live = kind === "method"
      ? current.methods[name]
      : kind === "resource"
      ? current.resources?.[name]
      : undefined;
    if (live === undefined || live !== prov.definition) continue;
    let entry = byFile.get(prov.contributor.sourcePath);
    if (!entry) {
      entry = {
        contributor: prov.contributor,
        bundleSource: prov.bundleSource,
        methods: [],
        resources: [],
      };
      byFile.set(prov.contributor.sourcePath, entry);
    }
    (kind === "method" ? entry.methods : entry.resources).push(name);
  }
  return [...byFile.values()]
    .sort((a, b) => compareExtensionPrecedence(a.contributor, b.contributor))
    .map(({ contributor, bundleSource, methods, resources }) => ({
      sourcePath: contributor.sourcePath,
      bundleSource,
      methods: methods.sort(),
      resources: resources.sort(),
    }));
}

function collisionState(type: string, key: string): CollisionState {
  let members = memberCollisions.get(type);
  if (!members) {
    members = new Map();
    memberCollisions.set(type, members);
  }
  let state = members.get(key);
  if (!state) {
    state = { winner: null, losers: new Set() };
    members.set(key, state);
  }
  return state;
}

function recordCollision(
  type: string,
  key: string,
  winner: string | null,
  loser: string,
): void {
  const state = collisionState(type, key);
  if (state.winner !== null && state.winner !== winner) {
    state.losers.add(state.winner);
  }
  state.winner = winner;
  state.losers.add(loser);
  if (winner !== null) state.losers.delete(winner);
}

/** like writesAfterDeclaration, through any chain of properties, so model.lifecycle.timers = ... counts */
function writesThroughDeclaration(source: string, name: string): boolean {
  const code = stripCommentsAndStrings(source);
  return new RegExp(
    `(?<![.\\w$])${name}(?:\\s*(?:\\.\\s*[A-Za-z_$][\\w$]*|\\[[^\\]]*\\]))+\\s*=(?!=)` +
      `|Object\\.(?:assign|defineProperty|defineProperties)\\(\\s*${name}\\b`,
  ).test(code);
}

function objectShapeAt(
  source: string,
  code: string,
  open: number,
): { keys: string[]; opaque: boolean } {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  let opaque = false;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (depth === 1 && expectKey && (c === "[" || c === ".")) opaque = true;
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      if (depth === 0) break;
      continue;
    }
    if (depth !== 1) continue;
    if (c === ",") {
      expectKey = true;
      continue;
    }
    if (!expectKey) continue;
    // a quoted key is blanked in code, so it is read from the source
    const quote = source[i];
    if (/\s/.test(c) && quote !== '"' && quote !== "'") continue;
    expectKey = false;
    if (quote === '"' || quote === "'") {
      const end = source.indexOf(quote, i + 1);
      if (end !== -1) keys.push(source.slice(i + 1, end));
      continue;
    }
    const name = /^[A-Za-z_$][\w$]*/.exec(code.slice(i));
    if (name) keys.push(name[0]);
  }
  return { keys, opaque };
}

/** a property write or Object.assign on the export may add keys the literal lacks; an alias is not seen */
function writesAfterDeclaration(source: string, name: string): boolean {
  const code = stripCommentsAndStrings(source);
  return new RegExp(
    `(?<![.\\w$])${name}\\s*(?:\\.\\s*[A-Za-z_$][\\w$]*|\\[[^\\]]*\\])\\s*=(?!=)` +
      `|Object\\.(?:assign|defineProperty|defineProperties)\\(\\s*${name}\\b`,
  ).test(code);
}

/**
 * the keys topLevelObjectEntries reads, and whether some key cannot be read:
 * a spread, a computed key, or an export that is not an object literal
 */
function topLevelObjectShape(
  source: string,
  declaration: number,
): { keys: Array<{ name: string; end: number }>; opaque: boolean } {
  const code = stripCommentsAndStrings(source);
  const assign = code.indexOf("=", declaration);
  const open = assign === -1 ? -1 : code.indexOf("{", assign);
  // anything between = and { (a call, a ternary, a name) hides the real keys
  if (open === -1 || code.slice(assign + 1, open).trim() !== "") {
    return { keys: [], opaque: true };
  }
  let depth = 0;
  let expectKey = false;
  let opaque = false;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (depth === 1 && expectKey && (c === "[" || c === ".")) opaque = true;
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      if (depth === 0) break;
      continue;
    }
    if (depth !== 1) continue;
    if (c === ",") {
      expectKey = true;
      continue;
    }
    if (expectKey && !/\s/.test(c)) expectKey = false;
  }
  return { keys: topLevelObjectEntries(source, declaration), opaque };
}

/** the keys of the object literal a declaration assigns, read past comments and strings */
function topLevelObjectKeys(source: string, declaration: number): string[] {
  return topLevelObjectEntries(source, declaration).map((entry) => entry.name);
}

/** each top-level key and the offset just past it, read past comments and strings */
function topLevelObjectEntries(
  source: string,
  declaration: number,
): Array<{ name: string; end: number }> {
  const code = stripCommentsAndStrings(source);
  const assign = code.indexOf("=", declaration);
  if (assign === -1) return [];
  const open = code.indexOf("{", assign);
  // an export assigned a name declared elsewhere cannot be read statically
  if (open === -1 || code.slice(assign, open).includes(";")) return [];
  const keys: Array<{ name: string; end: number }> = [];
  let depth = 0;
  let expectKey = false;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "{" || c === "[" || c === "(") {
      depth++;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      if (depth === 0) break;
      continue;
    }
    if (depth !== 1) continue;
    if (c === ",") {
      expectKey = true;
      continue;
    }
    if (!expectKey) continue;
    // a quoted key is blanked in code, so it is read from the source
    const quote = source[i];
    if (/\s/.test(c) && quote !== '"' && quote !== "'") continue;
    expectKey = false;
    if (quote === '"' || quote === "'") {
      const end = source.indexOf(quote, i + 1);
      if (end !== -1) {
        keys.push({ name: source.slice(i + 1, end), end: end + 1 });
      }
      continue;
    }
    const name = /^[A-Za-z_$][\w$]*/.exec(code.slice(i));
    if (name) keys.push({ name: name[0], end: i + name[0].length });
  }
  return keys;
}

/** the type names a top-level type key holds as a literal string or list */
function topLevelTypeNames(source: string, declaration: number): string[] {
  const entry = topLevelObjectEntries(source, declaration).find((e) =>
    e.name === "type"
  );
  if (entry === undefined) return [];
  const code = stripCommentsAndStrings(source);
  const colon = /^\s*:/.exec(code.slice(entry.end));
  if (colon === null) return [];
  // a string is blanked in code, so whitespace is skipped in the source
  let at = entry.end + colon[0].length;
  while (at < source.length && /\s/.test(source[at])) at++;
  const quoted = (text: string) =>
    [...text.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]);
  if (code[at] === "[") {
    const close = code.indexOf("]", at);
    return close === -1 ? [] : quoted(source.slice(at, close + 1));
  }
  const quote = source[at];
  if (quote !== '"' && quote !== "'") return [];
  const end = source.indexOf(quote, at + 1);
  return end === -1 ? [] : [source.slice(at + 1, end)];
}

function warnUnknownLifecycleFields(exported: unknown, file: string): void {
  if (typeof exported !== "object" || exported === null) return;
  const lifecycle = (exported as { lifecycle?: unknown }).lifecycle;
  if (lifecycle === undefined) return;
  for (const issue of unknownLifecycleFields(lifecycle)) {
    emitExtensionLoadWarning({
      kind: "extension",
      file,
      error: issue.message,
      category: "LifecycleUnknownField",
    });
  }
}

/**
 * records what one extension attaches, so resolveLifecycle sees it: a type's
 * own lifecycle wins, validity is checked here, and a second
 * attacher is a collision that refuses the type until one is removed
 */
function recordLifecycleAttachment(
  typeKey: string,
  lifecycle: LifecycleDefinition | undefined,
  contributor: ExtensionContributor,
  owner: string,
  target: ModelDefinition | undefined,
  ownTypes: readonly string[],
  select?: LifecycleSelect,
): void {
  const sourcePath = contributor.sourcePath;
  if (lifecycle === undefined) {
    modelRegistry.recordLifecycleAttachment(typeKey, { sourcePath, owner });
    return;
  }
  // a listed type not loaded yet is checked when it loads; resolveLifecycle
  // lets an own lifecycle win either way
  if (target?.lifecycle !== undefined) {
    // recorded as not attaching, so the catalog's expectation does not refuse
    modelRegistry.recordLifecycleAttachment(typeKey, { sourcePath, owner });
    emitExtensionLoadWarning({
      kind: "extension",
      file: sourcePath,
      error:
        `'${typeKey}' declares its own lifecycle, which wins; the lifecycle ` +
        `attached by ${owner} is ignored`,
      category: "MemberCollision",
    });
    return;
  }
  let refusal: string | undefined;
  const issues = validateLifecycle(lifecycle, {
    ownTypes,
  });
  if (issues.length > 0) {
    refusal = `Extension "${owner}" attaches an invalid lifecycle to ` +
      `behavior type "${typeKey}": ` +
      issues.map((issue) => issue.message).join(" ");
  }
  modelRegistry.recordLifecycleAttachment(typeKey, {
    sourcePath,
    owner,
    lifecycle,
    ...(refusal === undefined ? {} : { refusal }),
    ...(select === undefined ? {} : { select }),
  });
  // selected lifecycles overlap per definition, so only two without a select
  // collide on the whole type
  if (select !== undefined) return;
  const others = [
    ...modelRegistry.lifecycleAttachmentsOf(typeKey).applied.values(),
  ].filter((a) =>
    a.sourcePath !== sourcePath && a.lifecycle !== undefined &&
    a.select === undefined
  );
  for (const other of others) {
    recordCollision(typeKey, LIFECYCLE_MEMBER_KEY, null, other.sourcePath);
    recordCollision(typeKey, LIFECYCLE_MEMBER_KEY, null, sourcePath);
    emitExtensionLoadWarning({
      kind: "extension",
      file: sourcePath,
      error: `lifecycle on '${typeKey}' is also attached by ${other.owner}; ` +
        `its mutating methods are refused until one is removed`,
      category: "MemberCollision",
    });
  }
}

function attachLifecycleToTypes(
  file: string,
  types: readonly string[],
  ext: {
    lifecycle?: LifecycleDefinition;
    select?: LifecycleSelect;
    methods?: unknown[];
    checks?: unknown[];
    resources?: Record<string, unknown>;
  },
  result: ExtensionLoadResult,
  contributor: ExtensionContributor,
  owner: string,
  attach: AttachRecord | undefined,
): void {
  const members = (ext.methods?.length ?? 0) + (ext.checks?.length ?? 0) +
    Object.keys(ext.resources ?? {}).length;
  if (ext.lifecycle === undefined || members > 0) {
    result.failed.push({
      file,
      error: "An extension listing several types attaches only a lifecycle; " +
        "methods, checks and resources take a single type",
    });
    return;
  }
  // every name is checked before any is attached, so a refusal leaves none
  const typeKeys: string[] = [];
  for (const type of types) {
    if (isControlPlaneModelType(type)) {
      result.failed.push({
        file,
        error: `Cannot extend control-plane behavior type: ${type}`,
      });
      return;
    }
    try {
      typeKeys.push(ModelType.create(type).normalized);
    } catch (error) {
      result.failed.push({ file, error: String(error) });
      return;
    }
  }
  for (const typeKey of typeKeys) {
    recordLifecycleAttachment(
      typeKey,
      ext.lifecycle,
      contributor,
      owner,
      modelRegistry.get(typeKey),
      typeKeys,
      ext.select,
    );
    if (attach !== undefined) {
      markExtensionAttached(typeKey, attach.sourcePath, attach.fingerprint);
    }
  }
  result.extended.push(file);
}

function precedenceReason(
  winner: ExtensionContributor,
  loser: ExtensionContributor,
): string {
  return winner.pulled !== loser.pulled
    ? `${contributorTier(winner)} beats ${contributorTier(loser)}`
    : "same origin; the alphabetically first path wins";
}

type MemberResolution =
  | { readonly action: "add" }
  | { readonly action: "base" }
  | { readonly action: "replace-self" }
  | { readonly action: "override"; readonly prior: ExtensionContributor }
  | { readonly action: "refuse"; readonly winner: ExtensionContributor };

/**
 * base-model members always win; between extensions compareExtensionPrecedence
 * decides, so the outcome does not depend on attach order
 */
function resolveMember(
  type: string,
  key: string,
  existing: unknown,
  contributor: ExtensionContributor,
): MemberResolution {
  if (existing === undefined) return { action: "add" };
  const prov = memberProvenance.get(type)?.get(key);
  if (!prov || prov.definition !== existing) return { action: "base" };
  if (prov.contributor.sourcePath === contributor.sourcePath) {
    return { action: "replace-self" };
  }
  if (compareExtensionPrecedence(contributor, prov.contributor) < 0) {
    return { action: "override", prior: prov.contributor };
  }
  return { action: "refuse", winner: prov.contributor };
}

function markExtensionAttached(
  typeNormalized: string,
  sourcePath: string,
  fingerprint: string,
): void {
  let paths = attachedExtensions.get(typeNormalized);
  if (!paths) {
    paths = new Map();
    attachedExtensions.set(typeNormalized, paths);
  }
  paths.set(sourcePath, fingerprint);
}

/**
 * sourcePath is the path as the catalog spells it, which can differ from the
 * contributor's symlink-resolved identity
 */
export interface AttachRecord {
  readonly sourcePath: string;
  readonly fingerprint: string;
}

function recordAttached(
  result: ExtensionLoadResult,
  file: string,
  typeNormalized: string,
  attach: AttachRecord | undefined,
): void {
  result.extended.push(file);
  if (attach !== undefined) {
    markExtensionAttached(
      typeNormalized,
      attach.sourcePath,
      attach.fingerprint,
    );
  }
}

export function sortByPrecedence(
  rows: readonly ExtensionTypeRow[],
  contributorFor: (sourcePath: string) => ExtensionContributor,
): Array<{ entry: ExtensionTypeRow; contributor: ExtensionContributor }> {
  return rows
    .map((entry) => ({ entry, contributor: contributorFor(entry.source_path) }))
    .sort((a, b) => compareExtensionPrecedence(a.contributor, b.contributor));
}

function isExtensionAttached(
  typeNormalized: string,
  sourcePath: string,
  fingerprint: string | undefined,
): boolean {
  const recorded = attachedExtensions.get(typeNormalized)?.get(sourcePath);
  if (recorded === undefined) return false;
  if (fingerprint === undefined) return true;
  return recorded === fingerprint;
}

interface UserMethodResult {
  dataHandles?: DataHandle[];
  [key: string]: unknown;
}

type UserExecuteFn = (
  args: Record<string, unknown>,
  context: MethodContext,
) => Promise<UserMethodResult | void>;

const MethodKindSchema = z.enum([
  "create",
  "read",
  "update",
  "delete",
  "list",
  "action",
]);

const UserMethodSchema = z.object({
  description: z.string(),
  kind: MethodKindSchema.optional(),
  arguments: z.custom<z.ZodTypeAny>(isZodSchemaLike),
  execute: z.custom<UserExecuteFn>((val) => typeof val === "function"),
}).passthrough();

const UserUpgradeSchema = z.object({
  toVersion: z.string().refine(CalVer.isValid, {
    message: "toVersion must be valid CalVer (YYYY.MM.DD.MICRO)",
  }),
  description: z.string(),
  upgradeAttributes: z.custom<
    (old: Record<string, unknown>) => Record<string, unknown>
  >((val) => typeof val === "function"),
});

const UserCheckSchema = z.object({
  description: z.string(),
  labels: z.array(z.string()).optional(),
  appliesTo: z.array(z.string()).optional(),
  execute: z.custom<(context: MethodContext) => Promise<CheckResult>>(
    (val) => typeof val === "function",
  ),
});

const UserModelSchema = z.object({
  type: z.string(),
  version: z.string().refine(CalVer.isValid, {
    message: "version must be valid CalVer (YYYY.MM.DD.MICRO)",
  }),
  globalArguments: z.custom<z.ZodTypeAny>(isZodSchemaLike).optional(),
  resources: z.record(z.string(), ResourceOutputSpecSchema).optional(),
  files: z.record(z.string(), FileOutputSpecSchema).optional(),
  methods: z.record(z.string(), UserMethodSchema),
  checks: z.record(z.string(), UserCheckSchema).optional(),
  upgrades: z.array(UserUpgradeSchema).optional(),
  reports: z.array(z.string()).optional(),
  lifecycle: LifecycleDefinitionSchema.optional(),
  // any value loads, since an extension may already have a field of this name
  definedBy: z.unknown().optional(),
}).superRefine((model, ctx) => {
  if (!model.upgrades || model.upgrades.length === 0) return;
  const last = model.upgrades[model.upgrades.length - 1];
  if (last.toVersion !== model.version) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        `Last upgrade toVersion "${last.toVersion}" does not match behavior ` +
        `version "${model.version}". ` +
        `The upgrade chain must terminate at the current version.`,
    });
  }
});

const UserExtensionSchema = z.object({
  // a list attaches one lifecycle to each type; refused with methods, checks
  // or resources, which stay single-type
  type: z.union([z.string(), z.array(z.string()).min(1)]),
  select: LifecycleSelectSchema.optional(),
  resources: z.record(z.string(), ResourceOutputSpecSchema).optional(),
  // optional, so an extension can attach only a lifecycle
  methods: z.array(z.record(z.string(), UserMethodSchema)).optional(),
  checks: z.array(z.record(z.string(), UserCheckSchema)).optional(),
  lifecycle: LifecycleDefinitionSchema.optional(),
});

function formatUserModelError(error: z.ZodError): string {
  const issues = error.issues;

  const dataOutputSpecsIssue = issues.find(
    (i) => i.path[0] === "dataOutputSpecs" && i.code === "invalid_type",
  );
  if (dataOutputSpecsIssue) {
    return (
      "Missing required 'dataOutputSpecs' field. " +
      "Add dataOutputSpecs to declare what data your behavior produces.\n\n" +
      "Example:\n" +
      "  dataOutputSpecs: {\n" +
      "    result: {\n" +
      '      specType: "result",\n' +
      '      contentType: "application/json",\n' +
      '      lifetime: { type: "persistent" },\n' +
      '      garbageCollection: { type: "keep_latest", count: 10 },\n' +
      "      tags: {},\n" +
      "    },\n" +
      "  },"
    );
  }

  const methodArgsIssue = issues.find(
    (i) =>
      i.path[0] === "methods" && i.path.length >= 3 &&
      String(i.path[i.path.length - 1]) === "arguments",
  );
  if (methodArgsIssue) {
    const methodName = String(
      methodArgsIssue.path[methodArgsIssue.path.length - 2],
    );
    return (
      `Missing or invalid 'arguments' on method '${methodName}'. ` +
      "Add a Zod schema to validate method arguments.\n\n" +
      "Example:\n" +
      "  arguments: z.object({\n" +
      '    name: z.string().describe("Resource name"),\n' +
      "  }),"
    );
  }

  const methodExecuteIssue = issues.find(
    (i) =>
      i.path[0] === "methods" && i.path.length >= 3 &&
      String(i.path[i.path.length - 1]) === "execute",
  );
  if (methodExecuteIssue) {
    const methodName = String(
      methodExecuteIssue.path[methodExecuteIssue.path.length - 2],
    );
    return (
      `Missing or invalid 'execute' on method '${methodName}'. ` +
      "'execute' must be an async function.\n\n" +
      "Example:\n" +
      "  execute: async (args, context) => {\n" +
      "    // Your logic here\n" +
      "    return { dataHandles: [] };\n" +
      "  },"
    );
  }

  const methodKindIssue = issues.find(
    (i) =>
      i.path[0] === "methods" && i.path.length >= 3 &&
      String(i.path[i.path.length - 1]) === "kind",
  );
  if (methodKindIssue) {
    const methodName = String(
      methodKindIssue.path[methodKindIssue.path.length - 2],
    );
    return (
      `Invalid 'kind' value on method '${methodName}'. ` +
      "Allowed values: create, read, update, delete, list, action."
    );
  }

  const methodDescriptionIssue = issues.find(
    (i) =>
      i.path[0] === "methods" && i.path.length >= 3 &&
      String(i.path[i.path.length - 1]) === "description",
  );
  if (methodDescriptionIssue) {
    const methodName = String(
      methodDescriptionIssue.path[methodDescriptionIssue.path.length - 2],
    );
    return (
      `Missing 'description' on method '${methodName}'. ` +
      "Every method must have a description string.\n\n" +
      "Example:\n" +
      '  description: "Execute the behavior",'
    );
  }

  const typeIssue = issues.find((i) => i.path[0] === "type");
  if (typeIssue) {
    return (
      "Missing required 'type' field. " +
      "Add a namespaced type identifier.\n\n" +
      "Example:\n" +
      '  type: "@myorg/my-model",'
    );
  }

  const versionIssue = issues.find((i) => i.path[0] === "version");
  if (versionIssue) {
    return (
      "Missing or invalid 'version' field. " +
      "Use CalVer format: YYYY.MM.DD.MICRO.\n\n" +
      "Example:\n" +
      '  version: "2026.02.10.1",'
    );
  }

  const methodsMissingIssue = issues.find(
    (i) => i.path[0] === "methods" && i.path.length === 1,
  );
  if (methodsMissingIssue) {
    return (
      "Missing required 'methods' field. " +
      "Add at least one method to your behavior.\n\n" +
      "Example:\n" +
      "  methods: {\n" +
      "    run: {\n" +
      '      description: "Execute the behavior",\n' +
      "      arguments: z.object({}),\n" +
      "      execute: async (args, context) => {\n" +
      "        // Your logic here\n" +
      "        return { dataHandles: [] };\n" +
      "      },\n" +
      "    },\n" +
      "  },"
    );
  }

  const methodSubFieldIssue = issues.find(
    (i) => i.path[0] === "methods" && i.path.length > 1,
  );
  if (methodSubFieldIssue) {
    return `${
      methodSubFieldIssue.path.join(".")
    }: ${methodSubFieldIssue.message}`;
  }

  return issues
    .map((i) => {
      if (i.path.length === 0) return i.message;
      return `${i.path.join(".")}: ${i.message}`;
    })
    .join("; ");
}

function wrapUserExecute(
  userExecuteFn: UserExecuteFn,
): (
  args: Record<string, unknown>,
  context: MethodContext,
) => Promise<MethodResult> {
  return async (args, context): Promise<MethodResult> => {
    const userResult = await userExecuteFn(args, context);
    return { dataHandles: userResult?.dataHandles };
  };
}

function convertToModelDefinition(
  userModel: z.infer<typeof UserModelSchema>,
): ModelDefinition {
  const modelType = ModelType.create(userModel.type);

  const methods: Record<string, MethodDefinition> = {};
  for (const [name, method] of Object.entries(userModel.methods)) {
    methods[name] = {
      description: method.description,
      ...(method.kind ? { kind: method.kind as MethodKind } : {}),
      ...(method.rollbackOnFailure != null
        ? { rollbackOnFailure: Boolean(method.rollbackOnFailure) }
        : {}),
      arguments: method.arguments,
      execute: wrapUserExecute(method.execute),
    };
  }

  const upgrades: VersionUpgrade[] | undefined = userModel.upgrades?.map(
    (u) => ({
      toVersion: u.toVersion,
      description: u.description,
      upgradeAttributes: u.upgradeAttributes,
    }),
  );

  const checks: Record<string, CheckDefinition> | undefined = userModel.checks
    ? Object.fromEntries(
      Object.entries(userModel.checks).map(([name, check]) => [
        name,
        {
          description: check.description,
          labels: check.labels,
          appliesTo: check.appliesTo,
          execute: check.execute,
        },
      ]),
    )
    : undefined;

  const { definedBy } = userModel;
  if (definedBy !== undefined && definedBy !== "admin") {
    logger
      .warn`Type ${modelType.normalized} sets definedBy to something other than "admin", so it is ignored`;
  }

  return {
    type: modelType,
    version: userModel.version,
    globalArguments: userModel.globalArguments,
    resources: userModel.resources,
    files: userModel.files,
    methods,
    ...(checks ? { checks } : {}),
    ...(upgrades && upgrades.length > 0 ? { upgrades } : {}),
    ...(userModel.reports ? { reports: userModel.reports } : {}),
    ...(userModel.lifecycle ? { lifecycle: userModel.lifecycle } : {}),
    ...(definedBy === "admin" ? { definedBy } : {}),
  };
}

function validateUserCollective(rawType: string): string | undefined {
  const normalized = ModelType.create(rawType).normalized;
  const segmentCount = ModelType.getSegmentCount(normalized);
  if (segmentCount < 2) {
    return `Behavior type '${rawType}' must have at least 2 segments. Expected format: @<collective>/<name> or <collective>/<name> (e.g., @myorg/my-model or myorg/my-model)`;
  }
  return undefined;
}

interface ExtensionAssets {
  filesRoot: string;
  manifestPath: string;
}

function resolveExtensionAssets(
  sourcePath: string,
  repoDir: string | null,
): ExtensionAssets | undefined {
  let currentDir = dirname(sourcePath);
  const root = resolve("/");
  while (true) {
    const manifestPath = join(currentDir, "manifest.yaml");
    try {
      Deno.lstatSync(manifestPath);
      const normalized = currentDir.replace(/\\/g, "/");
      const isPulled = normalized.includes(
        `/${SWAMP_DATA_DIR}/pulled-extensions/`,
      ) || normalized.includes(
        `/${SWAMP_DATA_DIR}/config/pulled-extensions/`,
      );
      const filesRoot = isPulled ? join(currentDir, "files") : currentDir;
      return { filesRoot, manifestPath };
    } catch {
      // Not here; walk up.
    }

    if (repoDir && resolve(currentDir) === resolve(repoDir)) break;
    const parent = dirname(currentDir);
    if (parent === currentDir || parent === root) return undefined;
    currentDir = parent;
  }
  return undefined;
}

/**
 * read on every call so a dispatch ships what the manifest declares now; an
 * unreadable manifest declares nothing, as it would after a restart
 */
function createDeclaredAssetsReader(
  manifestPath: string,
): () => Promise<DeclaredExtensionAssets> {
  return async () => {
    try {
      const content = await Deno.readTextFile(manifestPath);
      const manifest = parseExtensionManifest(content);
      return {
        additionalFiles: manifest.additionalFiles,
        binaries: manifest.binaries,
      };
    } catch {
      logger
        .warn`Failed to parse manifest at ${manifestPath} for declared assets; defaulting to empty`;
      return { additionalFiles: [], binaries: [] };
    }
  };
}

/**
 * bundles only the source the type was registered from: once that changed on
 * disk it refuses until a reload re-registers, so workers never get code the
 * process does not run
 */
function createBundleSourceFactory(
  typeNormalized: string,
  context: AddOnSource,
  options?: { readonly addOn?: boolean },
): () => Promise<string> {
  let bundlePromise: Promise<string> | undefined;
  return () => {
    bundlePromise ??= (async () => {
      if (
        context.sourceSnapshot &&
        await sourceSnapshotChanged(context.sourceSnapshot)
      ) {
        throw new StaleExtensionSourceError(
          typeNormalized,
          context.extensionName,
          options,
        );
      }
      const denoPath = await context.denoRuntime.ensureDeno();
      return bundleExtension(
        context.absolutePath,
        denoPath,
        {
          selfContained: true,
          noConfig: context.pulled === true,
          env: context.denoRuntime.getDenoEnv(),
        },
      );
    })().catch((error) => {
      bundlePromise = undefined;
      logger
        .warn`Failed to create self-contained bundle for ${context.absolutePath}: ${error}`;
      throw error;
    });
    return bundlePromise;
  };
}

export const modelKindAdapter: KindAdapter = {
  kind: "model",
  bundleSubdir: SWAMP_SUBDIRS.bundles,
  catalogKinds: ["model", "extension"],
  primaryExportKey: MODEL_EXPORT_NAME,
  primaryExportAliases: [BEHAVIOR_EXPORT_NAME],
  secondaryExportKey: "extension",
  exportRegex: EXPORT_DECLARATION_PATTERNS.model,
  useResolver: true,

  validatePrimaryExport(exported: unknown): ValidationResult {
    const result = UserModelSchema.safeParse(exported);
    if (result.success) {
      return { success: true, data: result.data as Record<string, unknown> };
    }
    return { success: false, error: result.error };
  },

  validateSecondaryExport(exported: unknown): ValidationResult {
    const result = UserExtensionSchema.safeParse(exported);
    if (result.success) {
      return { success: true, data: result.data as Record<string, unknown> };
    }
    return { success: false, error: result.error };
  },

  formatValidationError: formatUserModelError,

  normalizeType(validated: Record<string, unknown>): string {
    const type = Array.isArray(validated.type)
      ? validated.type[0]
      : validated.type;
    return ModelType.create(String(type)).normalized;
  },

  extractTypeFromSource(source: string) {
    // behavior is read only from a file with neither a model nor an extension
    // export, so a model file that also exports an unrelated behavior reads as
    // it always has
    const spelledModel = sourceFromExportDeclaration(
      source,
      /export\s+const\s+(model|extension)\s*[=:]/,
    );
    const declaration = spelledModel ??
      sourceFromExportDeclaration(source, /export\s+const\s+behavior\s*[=:]/);
    if (declaration === null) return null;
    // The behavior spelling counts only when it declares methods, matching
    // primaryExport at runtime: a helper whose only export is an unrelated
    // config such as `behavior = { type: "retry" }` gets no catalog type.
    if (spelledModel === null && !hasBehaviorDefinition(source)) {
      return null;
    }
    const modelMatch = spelledModel === null ||
      declaresExport(source, /export\s+const\s+model\s*[=:]/);
    const extensionMatch = spelledModel !== null && declaresExport(
      source,
      /export\s+const\s+extension\s*[=:]/,
    );
    const name = spelledModel === null ? "behavior" : "(?:model|extension)";

    // the export's own literal type names the row, a list by its first type;
    // only a non-literal type falls back to the first type key in the export
    const topLevel = topLevelTypeNames(declaration, 0)[0];
    const typeMatch = topLevel ?? declaration.match(
      new RegExp(
        `export\\s+const\\s+${name}\\b[\\s\\S]*?=\\s*\\{[\\s\\S]*?type\\s*:\\s*["']([^"']+)["']`,
      ),
    )?.[1];
    if (!typeMatch) return null;

    const typeNormalized = ModelType.create(typeMatch).normalized;
    const versionMatch = declaration.match(
      new RegExp(
        `export\\s+const\\s+${name}\\b[\\s\\S]*?=\\s*\\{[\\s\\S]*?version\\s*:\\s*["']([^"']+)["']`,
      ),
    );

    return {
      typeNormalized,
      version: versionMatch?.[1] ?? "",
      kind: extensionMatch && !modelMatch
        ? "extension" as const
        : "model" as const,
      extendsType: extensionMatch && !modelMatch ? typeNormalized : "",
    };
  },

  // a top-level lifecycle key of the export, whatever its value, so only a
  // spread hides one; a key in a comment, a string or a nested object is not
  attachesLifecycle(source: string): boolean {
    const offset = findExportDeclaration(
      source,
      /export\s+const\s+extension\s*[=:]/,
    );
    if (offset === -1) return false;
    return topLevelObjectKeys(source, offset).includes("lifecycle");
  },

  declaresLifecycle(source: string): LifecycleDeclaration {
    // the export primaryExport reads: model, else behavior in a file that is
    // not an add-on, so an unrelated behavior beside a model is ignored
    let name = "model";
    let offset = findExportDeclaration(source, /export\s+const\s+model\s*[=:]/);
    if (
      offset === -1 &&
      !declaresExport(source, /export\s+const\s+extension\s*[=:]/)
    ) {
      name = "behavior";
      offset = findExportDeclaration(
        source,
        /export\s+const\s+behavior\s*[=:]/,
      );
    }
    if (offset === -1) return "none";
    const shape = topLevelObjectShape(source, offset);
    if (shape.keys.some((key) => key.name === "lifecycle")) return "declares";
    if (shape.opaque || writesAfterDeclaration(source, name)) return "unknown";
    return "none";
  },

  // every type an extension's literal type lists, or its one type
  lifecycleTargets(source: string): string[] {
    const offset = findExportDeclaration(
      source,
      /export\s+const\s+extension\s*[=:]/,
    );
    if (offset === -1) return [];
    const targets: string[] = [];
    // only the export's own type key: a nested type in a schema is not a target
    for (const type of topLevelTypeNames(source, offset)) {
      try {
        targets.push(ModelType.create(type).normalized);
      } catch {
        // a malformed name is reported by the extension's own load
      }
    }
    return [...new Set(targets)];
  },

  recordExpectedLifecycleAttachers(
    attachers: readonly ExpectedLifecycleAttacher[],
  ): void {
    modelRegistry.setExpectedLifecycleAttachers(attachers);
  },

  recordLifecycleDeclarations(
    declarations: CatalogLifecycleDeclarations,
  ): void {
    modelRegistry.setCatalogLifecycleDeclarations(declarations);
  },

  recordTimerDeclarations(declarations: CatalogLifecycleDeclarations): void {
    modelRegistry.setCatalogTimerDeclarations(declarations);
  },

  declaresTimers(source: string): LifecycleDeclaration {
    // the export primaryExport reads, as declaresLifecycle chooses it
    let name = "model";
    let offset = findExportDeclaration(source, /export\s+const\s+model\s*[=:]/);
    if (
      offset === -1 &&
      !declaresExport(source, /export\s+const\s+extension\s*[=:]/)
    ) {
      name = "behavior";
      offset = findExportDeclaration(
        source,
        /export\s+const\s+behavior\s*[=:]/,
      );
    }
    if (offset === -1) return "none";
    const shape = topLevelObjectShape(source, offset);
    const written = writesThroughDeclaration(source, name);
    const lifecycle = shape.keys.find((key) => key.name === "lifecycle");
    if (lifecycle === undefined) {
      return shape.opaque || written ? "unknown" : "none";
    }
    const code = stripCommentsAndStrings(source);
    const value = /^\s*:\s*/.exec(code.slice(lifecycle.end));
    const open = value === null ? -1 : lifecycle.end + value[0].length;
    // a shorthand, a name, a call or a spread hides the lifecycle's keys
    if (open === -1 || code[open] !== "{") return "unknown";
    const inner = objectShapeAt(source, code, open);
    if (inner.keys.includes("timers")) return "declares";
    return inner.opaque || shape.opaque || written ? "unknown" : "none";
  },

  validateNamespace: validateUserCollective,

  register(
    _typeNormalized: string,
    validated: Record<string, unknown>,
    module: Record<string, unknown>,
    context: RegistrationContext,
  ): void {
    const userModel = validated as z.infer<typeof UserModelSchema>;
    warnUnknownLifecycleFields(
      primaryExport(module, modelKindAdapter),
      context.absolutePath,
    );
    const modelDef = convertToModelDefinition(userModel);
    const assets = resolveExtensionAssets(
      context.absolutePath,
      context.repoDir,
    );
    modelDef.extensionFilesRoot = assets?.filesRoot;
    modelDef.readExtensionDeclaredAssets = assets
      ? createDeclaredAssetsReader(assets.manifestPath)
      : undefined;
    modelDef.extensionName = context.extensionName;
    modelDef.sourceFingerprint = context.sourceFingerprint;

    modelDef.bundleSourceFactory = createBundleSourceFactory(
      modelDef.type.normalized,
      context,
    );

    modelRegistry.register(modelDef);
  },

  registerLazy(entry: ExtensionTypeRow): void {
    modelRegistry.registerLazy({
      type: ModelType.create(entry.type_normalized),
      bundlePath: entry.bundle_path,
      sourcePath: entry.source_path,
      version: entry.version,
      sourceFingerprint: entry.source_fingerprint,
      extensionName: entry.extension_name || undefined,
    });
  },

  updateSourceFingerprint(typeNormalized: string, fingerprint: string): void {
    // a pulled source typed like a built-in did not produce the built-in's
    // code, so its fingerprint must not reach provenance
    if (modelRegistry.isBuiltIn(typeNormalized)) return;
    const modelDef = modelRegistry.get(typeNormalized);
    if (modelDef) {
      modelDef.sourceFingerprint = fingerprint;
    }
  },

  promoteFromLazy(
    _typeNormalized: string,
    validated: Record<string, unknown>,
    module: Record<string, unknown>,
    context: RegistrationContext,
  ): void {
    const userModel = validated as z.infer<typeof UserModelSchema>;
    warnUnknownLifecycleFields(
      primaryExport(module, modelKindAdapter),
      context.absolutePath,
    );
    const modelDef = convertToModelDefinition(userModel);
    const assets = resolveExtensionAssets(
      context.absolutePath,
      context.repoDir,
    );
    modelDef.extensionFilesRoot = assets?.filesRoot;
    modelDef.readExtensionDeclaredAssets = assets
      ? createDeclaredAssetsReader(assets.manifestPath)
      : undefined;
    modelDef.extensionName = context.extensionName;
    modelDef.sourceFingerprint = context.sourceFingerprint;

    modelDef.bundleSourceFactory = createBundleSourceFactory(
      modelDef.type.normalized,
      context,
    );

    modelRegistry.promoteFromLazy(modelDef);
  },

  hasType(typeNormalized: string): boolean {
    return modelRegistry.has(typeNormalized);
  },

  isFullyLoaded(typeNormalized: string): boolean {
    return modelRegistry.get(typeNormalized) !== undefined;
  },

  processSecondaryExport(
    file: string,
    exported: unknown,
    result: ExtensionLoadResult,
    contributor: ExtensionContributor,
    attach?: AttachRecord,
    source?: AddOnSource,
  ): void {
    const parsed = UserExtensionSchema.safeParse(exported);
    if (!parsed.success) {
      result.failed.push({ file, error: parsed.error.message });
      return;
    }

    const parsedExt = parsed.data;
    warnUnknownLifecycleFields(exported, contributor.sourcePath);
    if (parsedExt.select !== undefined && parsedExt.lifecycle === undefined) {
      result.failed.push({
        file,
        error: "An extension's select chooses definitions for its lifecycle, " +
          "so it needs a lifecycle",
      });
      return;
    }
    if (Array.isArray(parsedExt.type)) {
      attachLifecycleToTypes(
        file,
        parsedExt.type,
        parsedExt,
        result,
        contributor,
        source?.lifecycleOwner ?? contributor.sourcePath,
        attach,
      );
      return;
    }
    const ext = { ...parsedExt, type: parsedExt.type };

    const flatMethods: Record<string, z.infer<typeof UserMethodSchema>> = {};
    for (const methodRecord of ext.methods ?? []) {
      for (const [name, method] of Object.entries(methodRecord)) {
        if (Object.hasOwn(flatMethods, name)) {
          result.failed.push({
            file,
            error:
              `Duplicate method name '${name}' within extension methods array`,
          });
          return;
        }
        flatMethods[name] = method;
      }
    }

    // control-plane records (grants, groups, tokens, the worker fleet) are
    // never extended, on any attach path
    if (isControlPlaneModelType(ext.type)) {
      result.failed.push({
        file,
        error: `Cannot extend control-plane behavior type: ${ext.type}`,
      });
      return;
    }

    const targetModel = modelRegistry.get(ext.type);
    if (!targetModel) {
      result.failed.push({
        file,
        error: `Cannot extend unregistered behavior type: ${ext.type}`,
      });
      return;
    }

    const typeKey = ModelType.create(ext.type).normalized;

    recordLifecycleAttachment(
      typeKey,
      ext.lifecycle,
      contributor,
      source?.lifecycleOwner ?? contributor.sourcePath,
      targetModel,
      [typeKey],
      ext.select,
    );

    const incomingMethods: Record<string, MethodDefinition> = {};
    for (const [name, method] of Object.entries(flatMethods)) {
      incomingMethods[name] = {
        description: method.description,
        ...(method.kind ? { kind: method.kind as MethodKind } : {}),
        ...(method.rollbackOnFailure != null
          ? { rollbackOnFailure: Boolean(method.rollbackOnFailure) }
          : {}),
        arguments: method.arguments,
        execute: wrapUserExecute(method.execute),
      };
    }

    const incomingChecks: Record<string, CheckDefinition> = {};
    if (ext.checks && ext.checks.length > 0) {
      for (const checkRecord of ext.checks) {
        for (const [name, check] of Object.entries(checkRecord)) {
          if (Object.hasOwn(incomingChecks, name)) {
            result.failed.push({
              file,
              error:
                `Duplicate check name '${name}' within extension checks array`,
            });
            return;
          }
          incomingChecks[name] = {
            description: check.description,
            labels: check.labels,
            appliesTo: check.appliesTo,
            execute: check.execute,
          };
        }
      }
    }

    const incomingResources: Record<string, ResourceOutputSpec> = {
      ...(ext.resources ?? {}),
    };

    // resolve every member against the type now, then apply in one registry
    // merge; refused members are recorded as resolved; provenance and override
    // collisions change only after the merge succeeds
    const additions: ExtensionMemberSet = {};
    const overrides: ExtensionMemberSet = {};
    const claimed: Array<{ key: string; definition: unknown }> = [];
    const overridden: Array<{
      key: string;
      label: string;
      name: string;
      prior: ExtensionContributor;
    }> = [];
    let collided = false;

    const sections: Array<{
      kind: ExtensionMemberKind;
      set: keyof ExtensionMemberSet;
      incoming: Record<string, unknown>;
      existing: Record<string, unknown>;
    }> = [
      {
        kind: "method",
        set: "methods",
        incoming: incomingMethods,
        existing: targetModel.methods,
      },
      {
        kind: "check",
        set: "checks",
        incoming: incomingChecks,
        existing: targetModel.checks ?? {},
      },
      {
        kind: "resource",
        set: "resources",
        incoming: incomingResources,
        existing: targetModel.resources ?? {},
      },
    ];

    for (const section of sections) {
      for (const [name, definition] of Object.entries(section.incoming)) {
        const key = `${section.kind}:${name}`;
        const resolution = resolveMember(
          typeKey,
          key,
          Object.hasOwn(section.existing, name)
            ? section.existing[name]
            : undefined,
          contributor,
        );
        const addTo = (target: ExtensionMemberSet) => {
          const bucket = (target[section.set] ??= {}) as Record<
            string,
            unknown
          >;
          bucket[name] = definition;
          claimed.push({ key, definition });
        };
        switch (resolution.action) {
          case "add":
            addTo(additions);
            break;
          case "replace-self":
            addTo(overrides);
            break;
          case "override":
            addTo(overrides);
            overridden.push({
              key,
              label: section.kind,
              name,
              prior: resolution.prior,
            });
            break;
          case "base":
            collided = true;
            recordCollision(typeKey, key, null, contributor.sourcePath);
            emitExtensionLoadWarning({
              kind: "extension",
              file: contributor.sourcePath,
              error:
                `${section.kind} '${name}' already exists on '${ext.type}' as a base behavior ${section.kind}, which wins; ${section.kind} not registered`,
              category: "MemberCollision",
            });
            break;
          case "refuse":
            collided = true;
            recordCollision(
              typeKey,
              key,
              resolution.winner.sourcePath,
              contributor.sourcePath,
            );
            emitExtensionLoadWarning({
              kind: "extension",
              file: contributor.sourcePath,
              error:
                `${section.kind} '${name}' on '${ext.type}' is also provided by ${resolution.winner.sourcePath}, which wins (${
                  precedenceReason(resolution.winner, contributor)
                }); ${section.kind} not registered`,
              category: "MemberCollision",
            });
            break;
        }
      }
    }

    if (claimed.length === 0) {
      if (collided) {
        recordAttached(result, file, typeKey, attach);
      } else if (attach !== undefined) {
        // Nothing to add, but the file was processed: mark it so later
        // attach passes do not import it again.
        markExtensionAttached(typeKey, attach.sourcePath, attach.fingerprint);
      }
      return;
    }

    try {
      modelRegistry.applyExtensionMembers(ext.type, additions, overrides);
    } catch (error) {
      result.failed.push({ file, error: String(error) });
      return;
    }

    let provenance = memberProvenance.get(typeKey);
    if (!provenance) {
      provenance = new Map();
      memberProvenance.set(typeKey, provenance);
    }
    // one memoised factory per attach, shared by every member this file won
    const bundleSource = source === undefined
      ? undefined
      : createBundleSourceFactory(typeKey, source, { addOn: true });
    for (const { key, definition } of claimed) {
      provenance.set(key, { contributor, definition, bundleSource });
    }
    // a member this attach did not claim is one the edited file dropped: the
    // old bundle is stale and the new one lacks it, so it does not ship
    const claimedKeys = new Set(claimed.map(({ key }) => key));
    for (const [key, prov] of provenance) {
      if (
        prov.contributor.sourcePath === contributor.sourcePath &&
        !claimedKeys.has(key) && prov.bundleSource !== undefined
      ) {
        provenance.set(key, { ...prov, bundleSource: undefined });
      }
    }
    for (const { key, label, name, prior } of overridden) {
      recordCollision(typeKey, key, contributor.sourcePath, prior.sourcePath);
      emitExtensionLoadWarning({
        kind: "extension",
        file: contributor.sourcePath,
        error:
          `${label} '${name}' on '${ext.type}' overrides the one from ${prior.sourcePath} (${
            precedenceReason(contributor, prior)
          })`,
        category: "MemberCollision",
      });
    }
    recordAttached(result, file, typeKey, attach);
  },

  findExtensionsForType(
    catalog: ExtensionCatalogStore,
    typeNormalized: string,
  ): ExtensionTypeRow[] {
    return liveExtensionRows(catalog, typeNormalized);
  },

  async importAndExtendBundle(
    entry: ExtensionTypeRow,
    importFn: (
      paths: {
        bundlePath: string;
        sourcePath: string;
        sourceFingerprint?: string;
      },
    ) => Promise<Record<string, unknown>>,
    result: ExtensionLoadResult,
    contributor: ExtensionContributor,
    source?: AddOnSource,
  ): Promise<void> {
    const module = await importFn({
      bundlePath: entry.bundle_path,
      sourcePath: entry.source_path,
      sourceFingerprint: entry.source_fingerprint || undefined,
    });

    if (!module.extension) {
      if (module.model || module.behavior) {
        logger
          .warn`Skipping standalone behavior bundle cataloged as extension: ${entry.bundle_path}`;
        // Mark it so every later attach pass does not re-import and re-warn.
        if (entry.extends_type) {
          markExtensionAttached(
            entry.extends_type,
            entry.source_path,
            entry.source_fingerprint ?? "",
          );
        }
        return;
      }
      throw markErrorPaths(
        new Error(
          `Bundle has no extension export: ${entry.bundle_path}`,
        ),
        [entry.bundle_path],
      );
    }

    modelKindAdapter.processSecondaryExport!(
      entry.source_path,
      module.extension,
      result,
      contributor,
      {
        sourcePath: entry.source_path,
        fingerprint: entry.source_fingerprint ?? "",
      },
      source,
    );

    for (const failure of result.failed) {
      logger
        .warn`Failed to extend behavior from ${failure.file}: ${failure.error}`;
    }
  },

  async attachPendingExtensionsForType(
    typeNormalized: string,
    catalog: ExtensionCatalogStore,
    importFn: (
      paths: {
        bundlePath: string;
        sourcePath: string;
        sourceFingerprint?: string;
      },
    ) => Promise<Record<string, unknown>>,
    contributorFor: (sourcePath: string) => ExtensionContributor,
    sourceFor?: (sourcePath: string) => Promise<AddOnSource>,
  ): Promise<void> {
    const base = modelRegistry.get(typeNormalized);
    if (!base) return;

    // attach the likely winner first so the common case needs no override; the
    // outcome does not depend on this order
    const extensions = sortByPrecedence(
      liveExtensionRows(catalog, typeNormalized),
      contributorFor,
    );
    for (const { entry, contributor } of extensions) {
      if (
        isExtensionAttached(
          typeNormalized,
          entry.source_path,
          entry.source_fingerprint,
        )
      ) continue;
      const result: ExtensionLoadResult = {
        loaded: [],
        extended: [],
        failed: [],
      };
      // one extension failing to import must not stop the rest; it stays
      // unmarked so the next attach pass retries it
      try {
        await modelKindAdapter.importAndExtendBundle!(
          entry,
          importFn,
          result,
          contributor,
          await sourceFor?.(entry.source_path),
        );
      } catch (error) {
        logger
          .warn`Skipping extension ${entry.source_path} for ${typeNormalized}: ${error}`;
        continue;
      }
    }
  },

  migrateOldFlatBundles(repoDir: string, additionalDirs?: string[]): void {
    const bundlesDir = join(repoDir, SWAMP_DATA_DIR, SWAMP_SUBDIRS.bundles);

    const pulledDir = additionalDirs?.find((d) =>
      d.includes("pulled-extensions")
    );
    const targetNs = pulledDir
      ? bundleNamespace(pulledDir, repoDir)
      : "_migrated";

    try {
      let migrated = 0;
      for (const entry of Deno.readDirSync(bundlesDir)) {
        if (entry.isFile && entry.name.endsWith(".js")) {
          const srcPath = join(bundlesDir, entry.name);
          const destDir = join(bundlesDir, targetNs);
          const destPath = join(destDir, entry.name);
          try {
            Deno.mkdirSync(destDir, { recursive: true });
            Deno.renameSync(srcPath, destPath);
            migrated++;
          } catch {
            // Best-effort — if move fails, leave the flat file
          }
        }
      }
      if (migrated > 0) {
        logger
          .warn`Migrated ${migrated} bundle file(s) to namespaced layout`;
      }
    } catch {
      // Bundles directory doesn't exist — nothing to migrate
    }
  },

  resolveDenoConfig: findLoaderDenoConfig,
};
