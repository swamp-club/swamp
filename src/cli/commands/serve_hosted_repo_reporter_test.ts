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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { RepositoryContext } from "../../infrastructure/persistence/repository_factory.ts";
import { parseRepoReportLine } from "../../serve/repo_report_line.ts";
import { mergeServeOptions } from "../../serve/serve_config.ts";
import {
  buildServeHostedRepoReporter,
  type ServeHostedRepoReporterDeps,
} from "./serve_hosted_repo_reporter.ts";

function depsIn(
  dir: string,
  lines: string[],
  extra: Partial<ServeHostedRepoReporterDeps> = {},
): ServeHostedRepoReporterDeps {
  const merged = mergeServeOptions(null, {}, new Set());
  return {
    hostedWorkspace: true,
    json: true,
    writeLine: (line) => lines.push(line),
    serveYamlVersion: 1,
    repoDir: dir,
    // a report that read a worker record would fail on it
    repoContext: {} as RepositoryContext,
    datastoreConfig: { type: "filesystem", path: join(dir, ".swamp") },
    datastoreEngine: "v2",
    lockfilePath: join(dir, "upstream_extensions.json"),
    settings: () => merged,
    ...extra,
  };
}

Deno.test("buildServeHostedRepoReporter: none for a serve no host reads", () => {
  for (const extra of [{ hostedWorkspace: false }, { json: false }]) {
    assertEquals(
      buildServeHostedRepoReporter(depsIn("/unused", [], extra)),
      undefined,
    );
  }
});

Deno.test("buildServeHostedRepoReporter: reports the repo as its files say, and again once its lockfile changes", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const lines: string[] = [];
    const deps = depsIn(dir, lines);
    const lock = async (version: string, at: Date) => {
      await Deno.writeTextFile(
        deps.lockfilePath,
        JSON.stringify({
          "@swamp/git": { version, pulledAt: at.toISOString(), files: [] },
        }),
      );
      await Deno.utime(deps.lockfilePath, at, at);
    };
    await lock("2026.09.15.1", new Date("2026-09-15T00:00:00.000Z"));
    const reporter = buildServeHostedRepoReporter(deps);
    assert(reporter !== undefined);
    reporter.start();
    await waitFor(() => lines.length === 1, "the first report");
    assertEquals(parseRepoReportLine(lines[0])?.toJSON(), {
      deploymentMode: "local",
      datastoreKind: "filesystem",
      datastoreFormat: "v2",
      vaultKinds: [],
      extensions: [{ name: "@swamp/git", version: "2026.09.15.1" }],
      extensionsTotal: 1,
    });
    await lock("2026.10.23.1", new Date("2026-10-23T00:00:00.000Z"));
    reporter.report();
    await waitFor(() => lines.length === 2, "the report after the change");
    assertEquals(
      parseRepoReportLine(lines[1])?.toJSON().extensions[0].version,
      "2026.10.23.1",
    );
    await reporter.stop();
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
