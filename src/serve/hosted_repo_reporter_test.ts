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

import { assertEquals } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { sampleFingerprintProps } from "../domain/serve/federation_test_helpers.ts";
import type { FingerprintProps } from "../domain/serve/fingerprint.ts";
import { HostedRepoReporter } from "./hosted_repo_reporter.ts";
import { parseRepoReportLine } from "./repo_report_line.ts";

/** collections that wait until the test answers them */
function harness() {
  const waiting: PromiseWithResolvers<FingerprintProps>[] = [];
  const versions: (string | undefined)[] = [];
  let collected = 0;
  const reporter = new HostedRepoReporter({
    collect: () => {
      collected++;
      const next = Promise.withResolvers<FingerprintProps>();
      waiting.push(next);
      return next.promise;
    },
    writeLine: (line) => {
      versions.push(parseRepoReportLine(line)?.toJSON().extensions[0]?.version);
    },
  });
  const answer = async (version: string) => {
    await waitFor(() => waiting.length > 0, "a collection");
    waiting.shift()!.resolve(sampleFingerprintProps({
      extensions: [{ name: "@swamp/git", version }],
    }));
  };
  return { reporter, waiting, versions, answer, collected: () => collected };
}

Deno.test("HostedRepoReporter: reads nothing before it is started, and start does not wait", async () => {
  const { reporter, versions, answer, collected } = harness();
  reporter.report();
  assertEquals(collected(), 0);
  reporter.start();
  assertEquals([collected(), versions], [1, []]);
  await answer("1");
  await waitFor(() => versions.length === 1, "the first report");
  await reporter.stop();
});

Deno.test("HostedRepoReporter: sends only a change", async () => {
  const { reporter, versions, answer, collected } = harness();
  reporter.start();
  reporter.report();
  await answer("1");
  await waitFor(() => collected() === 2, "the second collection");
  reporter.report();
  await answer("1");
  await waitFor(() => collected() === 3, "the third collection");
  await answer("2");
  await waitFor(() => versions.length === 2, "the changed report");
  assertEquals(versions, ["1", "2"]);
  await reporter.stop();
});

Deno.test("HostedRepoReporter: a report asked for during a collection runs once after it, never beside it", async () => {
  const { reporter, waiting, versions, answer, collected } = harness();
  reporter.start();
  reporter.report();
  reporter.report();
  assertEquals([collected(), waiting.length], [1, 1]);
  await answer("1");
  await answer("2");
  await waitFor(() => versions.length === 2, "both reports");
  assertEquals([versions, collected()], [["1", "2"], 2]);
  await reporter.stop();
});

Deno.test("HostedRepoReporter: a failed collection sends nothing, and the next one is sent", async () => {
  const { reporter, waiting, versions, answer } = harness();
  reporter.start();
  reporter.report();
  waiting.shift()!.reject(new Error("datastore down"));
  await answer("1");
  await waitFor(() => versions.length === 1, "the report after the failure");
  assertEquals(versions, ["1"]);
  await reporter.stop();
});

Deno.test("HostedRepoReporter: stop waits for the collection in flight, which sends nothing", async () => {
  const { reporter, versions, answer, collected } = harness();
  reporter.start();
  let stopped = false;
  const stopping = reporter.stop().then(() => stopped = true);
  await Promise.resolve();
  assertEquals(stopped, false);
  await answer("1");
  await stopping;
  reporter.report();
  assertEquals([versions, collected()], [[], 1]);
});

Deno.test("HostedRepoReporter: a report asked for at any moment around the end of a collection is made", async () => {
  for (let turns = 0; turns < 20; turns++) {
    const { reporter, answer, collected } = harness();
    reporter.start();
    await answer("1");
    for (let turn = 0; turn < turns; turn++) await Promise.resolve();
    reporter.report();
    await waitFor(
      () => collected() === 2,
      `a collection asked for after ${turns} turns`,
    );
    const stopped = reporter.stop();
    await answer("2");
    await stopped;
  }
});
