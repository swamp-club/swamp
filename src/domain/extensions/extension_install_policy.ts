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

import { UserError } from "../errors.ts";

/** an enforced policy; "off" is represented by its absence */
export interface ExtensionInstallPolicy {
  readonly mode: "trusted";
  readonly allowedCollectives: readonly string[];
}

export type InstallRefusalReason =
  | "untrusted-collective"
  | "invalid-name"
  | "dependencies-unknown";

export interface InstallRefusal {
  readonly name: string;
  readonly version: string | null;
  readonly collective: string | null;
  readonly requiredBy: string | null;
  readonly reason: InstallRefusalReason;
}

export interface InstallTreeNode {
  readonly name: string;
  readonly version: string | null;
  readonly requiredBy: string | null;
}

const SCOPED_NAME_PATTERN = /^@([a-z0-9_-]+)\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;

/** null when the name is not a canonical scoped extension name */
export function canonicalCollective(name: string): string | null {
  const match = SCOPED_NAME_PATTERN.exec(name);
  return match ? match[1] : null;
}

export function evaluateInstallNode(
  policy: ExtensionInstallPolicy,
  node: InstallTreeNode,
): InstallRefusal | null {
  const collective = canonicalCollective(node.name);
  if (collective === null) {
    return { ...node, collective: null, reason: "invalid-name" };
  }
  if (policy.allowedCollectives.includes(collective)) return null;
  return { ...node, collective, reason: "untrusted-collective" };
}

export function evaluateInstallTree(
  policy: ExtensionInstallPolicy,
  nodes: readonly InstallTreeNode[],
): InstallRefusal[] {
  const refusals: InstallRefusal[] = [];
  for (const node of nodes) {
    const refusal = evaluateInstallNode(policy, node);
    if (refusal) refusals.push(refusal);
  }
  return refusals;
}

function describePackage(refusal: InstallRefusal): string {
  const at = refusal.version
    ? `${refusal.name}@${refusal.version}`
    : refusal.name;
  return refusal.requiredBy ? `${at} (required by ${refusal.requiredBy})` : at;
}

function describeRefusal(refusal: InstallRefusal): string {
  const target = describePackage(refusal);
  switch (refusal.reason) {
    case "untrusted-collective":
      return `${target}: collective "${refusal.collective}" is not trusted.`;
    case "invalid-name":
      return `${target}: the name is not a valid extension name.`;
    case "dependencies-unknown":
      return `${target}: the registry did not say what this version depends on, so its dependencies could not be checked.`;
  }
}

export class ExtensionInstallRefusedError extends UserError {
  readonly refused: readonly InstallRefusal[];
  /** set when the refusal came after packages higher in the tree landed */
  readonly partial: boolean;

  constructor(refused: readonly InstallRefusal[], partial = false) {
    const lines = [
      `Refused to install under extensionInstallPolicy "trusted":`,
      ...refused.map((r) => `  ${describeRefusal(r)}`),
    ];
    const untrusted = [
      ...new Set(
        refused
          .filter((r) => r.reason === "untrusted-collective")
          .map((r) => r.collective as string),
      ),
    ];
    if (untrusted.length > 0) {
      lines.push(
        `To allow ${untrusted.length === 1 ? "it" : "them"}, run: ${
          untrusted.map((c) => `swamp extension trust add ${c}`).join(" && ")
        }`,
      );
    }
    if (partial) {
      lines.push(
        "The registry listed different dependencies than the archive, so packages higher in the tree may already be installed; check with: swamp extension list",
      );
    }
    super(lines.join("\n"), "extension_install_refused");
    this.name = "ExtensionInstallRefusedError";
    this.refused = refused;
    this.partial = partial;
  }
}
