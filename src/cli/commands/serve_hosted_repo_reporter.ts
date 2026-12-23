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

import { countWorkers } from "../../domain/serve/fingerprint_collector.ts";
import { HostedRepoReporter } from "../../serve/hosted_repo_reporter.ts";
import {
  collectServeFingerprint,
  FingerprintFactsCache,
  type ServeFingerprintSources,
} from "./serve_federation_fingerprint.ts";

export interface ServeHostedRepoReporterDeps extends ServeFingerprintSources {
  /** started by a host as one of its workspaces */
  readonly hostedWorkspace: boolean;
  /** stdout carries JSON lines, which the host reads */
  readonly json: boolean;
  readonly writeLine: (line: string) => void;
}

/** undefined, reading nothing, for a serve no host reads */
export function buildServeHostedRepoReporter(
  deps: ServeHostedRepoReporterDeps,
): HostedRepoReporter | undefined {
  if (!deps.hostedWorkspace || !deps.json) return undefined;
  const cache = new FingerprintFactsCache();
  return new HostedRepoReporter({
    writeLine: deps.writeLine,
    // the runtime facts never reach the report; no workers spares a datastore read
    collect: async () =>
      (await collectServeFingerprint(deps, {
        role: "none",
        team: null,
        startedAt: new Date().toISOString(),
        ready: true,
        workers: countWorkers([]),
      }, cache)).fields(),
  });
}
