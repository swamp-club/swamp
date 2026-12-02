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

import type {
  LocalRecordInfo,
  LocalRecordReason,
} from "../domain/extensions/extension_auto_resolver.ts";
import { typeCollective } from "../domain/extensions/extension_auto_resolver.ts";
import { readUpstreamExtensions } from "../infrastructure/persistence/upstream_extensions.ts";
import type { LocalRecordPolicy } from "./auto_resolver_adapters.ts";

export interface LocalRecordPolicyDeps {
  /** the team's lockfile, or undefined while the managed config base is unresolved */
  sharedLockfilePath: () => string | undefined;
  /** read per call: serve can change the repository's trust list while running */
  repoTrustedCollectives: () => readonly string[];
}

/** collective of an extension name, the same reading the resolver gives a type */
function extensionCollective(name: string): string | undefined {
  return typeCollective(name.startsWith("@") ? name.slice(1) : name);
}

export function createLocalRecordPolicy(
  deps: LocalRecordPolicyDeps,
): LocalRecordPolicy {
  return {
    async classify(records, target) {
      const sharedPath = deps.sharedLockfilePath();
      const shared = sharedPath === undefined
        ? {}
        : await readUpstreamExtensions(sharedPath);
      const trusted = new Set(deps.repoTrustedCollectives());
      return records.map((record): LocalRecordInfo => {
        let reason: LocalRecordReason;
        if (Object.hasOwn(shared, record.name)) {
          reason = "already_pinned";
        } else if (record.name !== target) {
          reason = "dependency";
        } else {
          const collective = extensionCollective(record.name);
          reason = collective !== undefined && trusted.has(collective)
            ? "repo_trusted"
            : "login_trusted";
        }
        return {
          name: record.name,
          version: record.version,
          reason,
          shareable: sharedPath !== undefined,
        };
      });
    },
    pullShares: () => deps.sharedLockfilePath() !== undefined,
  };
}
