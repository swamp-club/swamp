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
import { canonicalJson } from "../expressions/expression_references.ts";
import { type FingerprintProps, FingerprintWireSchema } from "./fingerprint.ts";

export const MAX_REPO_FACT_CHARS = 128;
// with every string at its limit and escaped, these still fit one report line
export const MAX_REPO_VAULT_KINDS = 24;
export const MAX_REPO_EXTENSIONS = 200;

// control and format characters could restyle or reorder what a reader shows
const HIDDEN_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/u;

function isShowable(value: string): boolean {
  return value.length <= MAX_REPO_FACT_CHARS && !HIDDEN_CHARACTERS.test(value);
}

const HostedRepoFactsSchema = FingerprintWireSchema.pick({
  deploymentMode: true,
  datastoreKind: true,
  datastoreFormat: true,
  vaultKinds: true,
  extensions: true,
}).extend({
  /** how many the repo has, when extensions had to leave some out */
  extensionsTotal: z.number().int().nonnegative(),
}).refine(
  (facts) =>
    facts.vaultKinds.length <= MAX_REPO_VAULT_KINDS &&
    facts.extensions.length <= MAX_REPO_EXTENSIONS &&
    facts.extensions.length <= facts.extensionsTotal &&
    [
      facts.deploymentMode,
      facts.datastoreKind,
      facts.datastoreFormat,
      ...facts.vaultKinds,
      ...facts.extensions.flatMap(({ name, version }) => [name, version]),
    ].every(isShowable),
  "outside the limits of a repo report",
);

export type HostedRepoFactsProps = z.infer<typeof HostedRepoFactsSchema>;

/**
 * how a hosted workspace's repo is set up, as its serve reports it to the host.
 * Its fields are the fingerprint's, so that allowlist also bounds this
 */
export class HostedRepoFacts {
  private constructor(private readonly props: HostedRepoFactsProps) {}

  /** null for a fingerprint with a value no reader would accept */
  static fromFingerprint(
    fingerprint: FingerprintProps,
  ): HostedRepoFacts | null {
    return HostedRepoFacts.parse({
      ...fingerprint,
      vaultKinds: fingerprint.vaultKinds.slice(0, MAX_REPO_VAULT_KINDS),
      extensions: fingerprint.extensions.slice(0, MAX_REPO_EXTENSIONS),
      extensionsTotal: fingerprint.extensions.length,
    });
  }

  /** null for anything outside the contract or its limits; workspace code can write what is read here */
  static parse(input: unknown): HostedRepoFacts | null {
    const parsed = HostedRepoFactsSchema.safeParse(input);
    return parsed.success ? new HostedRepoFacts(parsed.data) : null;
  }

  /** the same facts naming at most `count` extensions; the total stays */
  withExtensionsUpTo(count: number): HostedRepoFacts {
    return new HostedRepoFacts({
      ...this.props,
      extensions: this.props.extensions.slice(0, count),
    });
  }

  toJSON(): HostedRepoFactsProps {
    return structuredClone(this.props);
  }

  equals(other: HostedRepoFacts): boolean {
    return canonicalJson(this.props) === canonicalJson(other.props);
  }
}
