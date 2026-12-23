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

import type { FingerprintProps } from "../domain/serve/fingerprint.ts";
import { HostedRepoFacts } from "../domain/serve/hosted_repo_facts.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { formatRepoReportLine } from "./repo_report_line.ts";

const logger = getSwampLogger(["serve", "repo-report"]);

export interface HostedRepoReporterDeps {
  readonly collect: () => Promise<FingerprintProps>;
  /** one line of the stdout the host reads */
  readonly writeLine: (line: string) => void;
}

/** tells the host how this workspace's repo is set up, in the background; it never throws */
export class HostedRepoReporter {
  #sent: HostedRepoFacts | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #state: "waiting" | "started" | "stopped" = "waiting";

  constructor(private readonly deps: HostedRepoReporterDeps) {}

  /** once serve is ready; a report asked for earlier is covered by the first */
  start(): void {
    if (this.#state !== "waiting") return;
    this.#state = "started";
    this.report();
  }

  /** collects again, and tells the host only of a change */
  report(): void {
    if (this.#state !== "started") return;
    if (this.#running !== null) {
      // the one running may have read a file before it changed
      this.#again = true;
      return;
    }
    this.#again = false;
    this.#running = this.#run().finally(() => {
      this.#running = null;
      if (this.#again) this.report();
    });
  }

  /** waits for the collection in flight, which then sends nothing */
  async stop(): Promise<void> {
    this.#state = "stopped";
    await this.#running;
  }

  async #run(): Promise<void> {
    try {
      const facts = HostedRepoFacts.fromFingerprint(await this.deps.collect());
      if (this.#state !== "started") return;
      if (facts === null) {
        logger.warn(
          "The host is not told how this repo is set up: a name or version in it is too long or holds a control character",
        );
      } else if (this.#sent === null || !this.#sent.equals(facts)) {
        this.deps.writeLine(formatRepoReportLine(facts));
        this.#sent = facts;
      }
    } catch (error) {
      logger.warn(
        "Telling the host how this repo is set up failed: {error}",
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
  }
}
