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

import {
  type DependencyAuditRecordV2,
  type DependencyRegistry,
  isPlainSemver,
  jsrNameValid,
  npmNameValid,
} from "@swamp-club/extension-scoring/dependency-audit";
import { BundleModuleMap, dependencyLabel } from "./bundle_module_map.ts";

export interface ExtensionPackage {
  readonly registry: DependencyRegistry;
  readonly name: string;
  readonly version: string;
}

export interface InventoryPackage extends ExtensionPackage {
  /** the extension's own source imports it */
  readonly direct: boolean;
  /** a lockfile fixed it; known only from a kept dependency-audit record */
  readonly locked?: boolean;
}

export type InventoryCompleteness =
  | "complete"
  | "bundle-missing"
  | "bundle-unreadable"
  | "no-module-comments"
  | "versions-unknown"
  | "modules-unrecognised"
  | "not-installed";

export interface InventoryApp {
  readonly name: string;
  readonly packages: readonly ExtensionPackage[];
  readonly problems: readonly string[];
}

export interface ExtensionPackageInventory {
  readonly packages: readonly InventoryPackage[];
  /** code from URLs or git, by origin */
  readonly otherCode: readonly string[];
  readonly apps: readonly InventoryApp[];
  readonly completeness: InventoryCompleteness;
  /** module comments that named a dependency this could not read as one */
  readonly unrecognised: number;
  /** npm packages bundled with no version on their path or in a kept record */
  readonly unversioned: readonly string[];
}

export interface BundlePackages {
  readonly packages: readonly ExtensionPackage[];
  /** npm packages from a hoisted node_modules, whose paths carry no version */
  readonly unversioned: readonly string[];
  readonly otherCode: readonly string[];
  readonly moduleComments: number;
  readonly unrecognised: number;
}

const URL_LABEL = /^https?:\/\//i;
const JSR_LABEL = /^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\//i;

/** Deno and the npm cache add `_<suffix>` for peer-dependency copies */
function withoutCopySuffix(version: string): string {
  const cut = version.indexOf("_");
  return cut === -1 ? version : version.slice(0, cut);
}

function validPackage(
  registry: DependencyRegistry,
  name: string,
  version: string,
): ExtensionPackage | null {
  const nameOk = registry === "npm" ? npmNameValid(name) : jsrNameValid(name);
  return nameOk && isPlainSemver(version) ? { registry, name, version } : null;
}

/** `name/version/...` or `@scope/name/version/...`, as the npm cache lays it out */
function npmRegistryPath(rest: string): ExtensionPackage | null {
  const parts = rest.split("/");
  const scoped = parts[0].startsWith("@");
  const name = scoped ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
  const version = parts[scoped ? 2 : 1];
  return version === undefined
    ? null
    : validPackage("npm", name, withoutCopySuffix(version));
}

type ModuleLabel =
  | { kind: "package"; pkg: ExtensionPackage }
  | { kind: "unversioned"; name: string }
  | { kind: "other"; origin: string }
  | { kind: "unrecognised" };

const DENO_NODE_MODULES = /(?:^|\/)node_modules\/\.deno\/([^/]+)\//;

/**
 * node_modules paths are read before dependencyLabel, which keeps only what
 * follows the last node_modules/ and so loses the version Deno's layout carries
 */
export function readModulePath(path: string): ModuleLabel {
  const p = path.replaceAll("\\", "/");
  const deno = DENO_NODE_MODULES.exec(p);
  if (deno) {
    // `<name>@<version>`, with `+` for a scoped name's one slash
    // a peer-dependency copy appends `_<peer>@<version>`, so the name is the
    // part before the first `@` that is not the scope's
    const dir = /^(@?[^@]+)@([^_]+)/.exec(deno[1]);
    const pkg = dir
      ? validPackage("npm", dir[1].replace("+", "/"), dir[2])
      : null;
    return pkg ? { kind: "package", pkg } : { kind: "unrecognised" };
  }
  const nodeModules = p.lastIndexOf("node_modules/");
  if (nodeModules !== -1) {
    const parts = p.slice(nodeModules + "node_modules/".length).split("/");
    const name = parts[0].startsWith("@")
      ? `${parts[0]}/${parts[1] ?? ""}`
      : parts[0];
    return npmNameValid(name)
      ? { kind: "unversioned", name }
      : { kind: "unrecognised" };
  }
  return readModuleLabel(dependencyLabel(path));
}

export function readModuleLabel(label: string): ModuleLabel {
  if (label.startsWith("npm:")) {
    const pkg = npmRegistryPath(label.slice("npm:".length));
    return pkg ? { kind: "package", pkg } : { kind: "unrecognised" };
  }
  const jsr = JSR_LABEL.exec(label);
  if (jsr) {
    const pkg = validPackage("jsr", jsr[1], jsr[2]);
    return pkg ? { kind: "package", pkg } : { kind: "unrecognised" };
  }
  if (URL_LABEL.test(label)) {
    try {
      const url = new URL(label);
      const dir = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
      return { kind: "other", origin: `${url.origin}${dir}` };
    } catch {
      return { kind: "unrecognised" };
    }
  }
  return { kind: "unrecognised" };
}

export function packageKey(p: ExtensionPackage): string {
  return `${p.registry}:${p.name}@${p.version}`;
}

function comparePackages(a: ExtensionPackage, b: ExtensionPackage): number {
  const ka = packageKey(a);
  const kb = packageKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * the packages a built bundle holds, from its module comments; bundle text is
 * the builder's. zod is never among them: swamp externalizes it and supplies
 * its own.
 */
export function packagesFromBundle(text: string): BundlePackages {
  const map = BundleModuleMap.fromText(text);
  const packages = new Map<string, ExtensionPackage>();
  const unversioned = new Set<string>();
  const otherCode = new Set<string>();
  let unrecognised = 0;
  for (const path of map.dependencyModulePaths()) {
    const label = readModulePath(path);
    if (label.kind === "package") {
      packages.set(packageKey(label.pkg), label.pkg);
    } else if (label.kind === "unversioned") unversioned.add(label.name);
    else if (label.kind === "other") otherCode.add(label.origin);
    else unrecognised++;
  }
  return {
    packages: [...packages.values()].sort(comparePackages),
    unversioned: [...unversioned].sort(),
    otherCode: [...otherCode].sort(),
    moduleComments: map.moduleCount,
    unrecognised,
  };
}

/** missing: a kind of the extension's code has no built bundle */
export type BundleRead =
  | { readonly state: "read"; readonly text: string }
  | { readonly state: "unreadable" }
  | { readonly state: "missing" };

export interface DirectImport {
  readonly registry: DependencyRegistry;
  readonly name: string;
  readonly version: string | null;
}

export interface InventoryInput {
  /** the extension is on disk at all */
  readonly installed: boolean;
  readonly bundles: readonly BundleRead[];
  readonly directImports: readonly DirectImport[];
  readonly record: DependencyAuditRecordV2 | null;
  readonly apps: readonly InventoryApp[];
}

const SEVERITY: Record<InventoryCompleteness, number> = {
  "complete": 0,
  "versions-unknown": 1,
  "modules-unrecognised": 2,
  "no-module-comments": 3,
  "bundle-unreadable": 4,
  "bundle-missing": 5,
  "not-installed": 6,
};

function worse(
  a: InventoryCompleteness,
  b: InventoryCompleteness,
): InventoryCompleteness {
  return SEVERITY[b] > SEVERITY[a] ? b : a;
}

/** the result depends only on what is read, never on the order it was read in */
export function buildInventory(
  input: InventoryInput,
): ExtensionPackageInventory {
  // complete only when every expected bundle was read and every dependency
  // module in it was read as a package at a known version
  // leftover bundles of an extension gone from disk are not what it contains
  if (!input.installed) {
    return {
      packages: [],
      otherCode: [],
      apps: [],
      completeness: "not-installed",
      unrecognised: 0,
      unversioned: [],
    };
  }
  let completeness: InventoryCompleteness = "complete";
  const bundled = new Map<string, ExtensionPackage>();
  const unversioned = new Set<string>();
  const otherCode = new Set<string>();
  let unrecognised = 0;
  for (const bundle of input.bundles) {
    if (bundle.state !== "read") {
      completeness = worse(
        completeness,
        bundle.state === "missing" ? "bundle-missing" : "bundle-unreadable",
      );
      continue;
    }
    const found = packagesFromBundle(bundle.text);
    if (found.moduleComments === 0) {
      completeness = worse(completeness, "no-module-comments");
    }
    for (const p of found.packages) bundled.set(packageKey(p), p);
    for (const n of found.unversioned) unversioned.add(n);
    for (const o of found.otherCode) otherCode.add(o);
    unrecognised += found.unrecognised;
  }
  if (unrecognised > 0) {
    completeness = worse(completeness, "modules-unrecognised");
  }

  // by name: an import map can name a package with no version in the source
  const directNames = new Set(
    input.directImports.map((imp) => `${imp.registry}:${imp.name}`),
  );

  const locked = new Map<string, boolean>();
  for (const entry of input.record?.dependencies ?? []) {
    const pkg = validPackage(entry.registry, entry.name, entry.version);
    if (pkg) locked.set(packageKey(pkg), entry.locked);
  }
  for (const u of input.record?.unaudited ?? []) {
    if (URL_LABEL.test(u.origin)) otherCode.add(u.origin);
  }

  // a hoisted node_modules path names no version; the kept record names the
  // installed one, and without it the list is partial
  const versionless: string[] = [];
  for (const name of unversioned) {
    const versions = new Set(
      (input.record?.dependencies ?? [])
        .filter((e) => e.registry === "npm" && e.name === name)
        .map((e) => e.version),
    );
    const pkg = versions.size === 1
      ? validPackage("npm", name, [...versions][0])
      : null;
    if (pkg) bundled.set(packageKey(pkg), pkg);
    else {
      versionless.push(name);
      completeness = worse(completeness, "versions-unknown");
    }
  }

  const packages = [...bundled.values()].map((p): InventoryPackage => {
    const isLocked = locked.get(packageKey(p));
    return {
      registry: p.registry,
      name: p.name,
      version: p.version,
      direct: directNames.has(`${p.registry}:${p.name}`),
      ...(isLocked === undefined ? {} : { locked: isLocked }),
    };
  }).sort(comparePackages);

  return {
    packages,
    otherCode: [...otherCode].sort(),
    apps: [...input.apps].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    ),
    completeness,
    unrecognised,
    unversioned: versionless.sort(),
  };
}
