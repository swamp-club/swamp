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

import { assert } from "@std/assert";
import fc from "fast-check";
import type { HostRecordView } from "./attached_start.ts";
import { HOST_LOSS_WAIT_MS, hostLossVerdict } from "./host_loss.ts";
import {
  ATTACHED_START_CAPABILITY,
  HOST_STARTED_BY,
  type HostStartedBy,
  type HostStopReason,
} from "./host_record.ts";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

const arbStopped = (
  stopReason: HostStopReason,
  startedBy: readonly HostStartedBy[] = HOST_STARTED_BY,
): fc.Arbitrary<HostRecordView> =>
  fc.record({
    liveness: fc.constantFrom(
      "live" as const,
      "stopped" as const,
      "stale" as const,
    ),
    startedBy: fc.constantFrom(...startedBy),
  }).map(({ liveness, startedBy }) => ({
    kind: "found" as const,
    liveness,
    record: {
      pid: 42,
      version: "20261215.100000.0-sha.abc",
      capabilities: [ATTACHED_START_CAPABILITY],
      address: "http://127.0.0.1:8080",
      startedBy,
      state: liveness === "stopped" ? "stopped" as const : "stopping" as const,
      stopReason,
    },
  }));

const arbDeaths = fc.array(fc.integer({ min: NOW - 3_600_000, max: NOW }), {
  maxLength: 3,
});

Deno.test("hostLossVerdict: a stop of a host no daemon runs never restarts it or waits for it", () => {
  fc.assert(
    fc.property(
      arbStopped("stop", ["detached", "foreground"]),
      fc.nat(),
      arbDeaths,
      (record, downForMs, deaths) => {
        const verdict = hostLossVerdict({
          record,
          downForMs,
          deaths,
          now: NOW,
        });
        assert(verdict.kind === "exit" && verdict.why === "stopped");
      },
    ),
  );
});

Deno.test("hostLossVerdict: a restart is only waited on until its wait ends", () => {
  fc.assert(
    fc.property(
      arbStopped("restart"),
      fc.integer({ min: 0, max: HOST_LOSS_WAIT_MS - 1 }),
      arbDeaths,
      (record, downForMs, deaths) => {
        const verdict = hostLossVerdict({
          record,
          downForMs,
          deaths,
          now: NOW,
        });
        assert(verdict.kind === "wait" && verdict.why === "restart");
      },
    ),
  );
});
