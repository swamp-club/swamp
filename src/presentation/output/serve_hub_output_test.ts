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
import { stripAnsiCode } from "@std/fmt/colors";
import type { HubLinkView } from "../../domain/serve/hub_link.ts";
import { renderHubForget, renderHubLink } from "./serve_hub_output.ts";
import {
  assertNoControlCharacters,
  captureRaw,
} from "./terminal_output_test_helpers.ts";

function capture(fn: () => void): string {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => lines.push(msg);
  try {
    fn();
  } finally {
    console.log = originalLog;
  }
  return stripAnsiCode(lines.join("\n"));
}

const VIEW: HubLinkView = {
  state: "mismatched",
  hubUrl: "https://hub.example.com",
  configuredHubUrl: "https://other.example.com",
  hubName: "central",
  memberName: "edge",
  memberId: "6f1c2a4e-1111-4222-8333-944445555666",
  joinedAt: "2026-11-26T12:00:00.000Z",
  instances: [{
    instanceId: "0f1c2a4e-1111-4222-8333-944445555666",
    startedAt: "2026-11-26T12:00:00.000Z",
    aliveAt: "2026-11-26T12:00:30.000Z",
    lastAttemptAt: "2026-11-26T12:00:30.000Z",
    lastSuccessAt: null,
    result: "unreachable",
    consecutiveFailures: 3,
    nextAttemptAt: "2026-11-26T12:02:30.000Z",
    stoppedAt: null,
  }],
};

Deno.test("renderHubLink: JSON mode prints the link exactly", () => {
  assertEquals(
    JSON.parse(capture(() => renderHubLink({ link: VIEW }, "json"))),
    { link: VIEW },
  );
});

Deno.test("renderHubLink: log mode names the hub, the hub serve.yaml names, the state, and why an instance is backing off", () => {
  const out = capture(() => renderHubLink({ link: VIEW }, "log"));
  assert(out.includes("https://hub.example.com (central)"));
  assert(out.includes("serve.yaml names: https://other.example.com"));
  assert(out.includes("State: mismatched"));
  assert(
    out.includes(
      "unreachable (3 failures), last attempt 2026-11-26T12:00:30.000Z, next attempt 2026-11-26T12:02:30.000Z",
    ),
  );
  assert(out.includes("swamp serve hub forget --yes"));
});

Deno.test("renderHubForget: says when there was nothing to forget", () => {
  assert(
    capture(() =>
      renderHubForget({ forgot: false, hubUrl: null, memberName: null }, "log")
    ).includes("no hub link"),
  );
});

Deno.test("renderHubLink: a joining link shows its last attempt and next retry, and an attempt with no reply yet", () => {
  const instance = VIEW.instances[0];
  const joining: HubLinkView = {
    ...VIEW,
    state: "joining",
    hubUrl: VIEW.configuredHubUrl,
    memberName: null,
    memberId: null,
    joinedAt: null,
    instances: [
      { ...instance, result: "server_error", consecutiveFailures: 1 },
      {
        ...instance,
        instanceId: "1f1c2a4e-1111-4222-8333-944445555666",
        result: null,
        consecutiveFailures: 0,
        nextAttemptAt: null,
      },
    ],
  };
  const out = capture(() => renderHubLink({ link: joining }, "log"));
  assert(out.includes(
    "server_error (1 failure), last attempt 2026-11-26T12:00:30.000Z, next attempt 2026-11-26T12:02:30.000Z",
  ));
  assert(out.includes("no reply yet, last attempt 2026-11-26T12:00:30.000Z"));
  assert(!out.includes("no check-in yet"));
});

Deno.test("renderHubLink and renderHubForget: control characters the hub sent print escaped, and JSON is unchanged", () => {
  const hostile: HubLinkView = {
    ...VIEW,
    hubName: "central\x1b]0;pwned\x07",
    memberName: "edge\x1b[2K",
  };
  const link = captureRaw(() => renderHubLink({ link: hostile }, "log"));
  assertNoControlCharacters(link);
  assert(stripAnsiCode(link).includes("central\\x1b]0;pwned\\x07"));
  assert(stripAnsiCode(link).includes("edge\\x1b[2K"));
  assertEquals(
    captureRaw(() => renderHubLink({ link: hostile }, "json")),
    JSON.stringify({ link: hostile }, null, 2),
  );
  const forget = captureRaw(() =>
    renderHubForget(
      { forgot: true, hubUrl: "https://hub\x07", memberName: "edge\x1b[2K" },
      "log",
    )
  );
  assertNoControlCharacters(forget);
  assert(stripAnsiCode(forget).includes("https://hub\\x07 as edge\\x1b[2K"));
});

const UNJOINED: HubLinkView = {
  state: "unjoined",
  hubUrl: null,
  configuredHubUrl: "https://hub.example.com",
  hubName: null,
  memberName: null,
  memberId: null,
  joinedAt: null,
  instances: [],
  joinTokenFileSet: true,
};

function attempt(
  startedAt: string,
  result: string | null,
): HubLinkView["instances"][number] {
  return {
    ...VIEW.instances[0],
    instanceId: crypto.randomUUID(),
    startedAt,
    result,
    consecutiveFailures: 0,
    nextAttemptAt: null,
    stoppedAt: "2026-11-26T13:00:00.000Z",
  };
}

const SET_TOKEN = "set federation.join-token-file in serve.yaml";
const START_SERVE = "Start (or restart) serve to join";
const NAME_TAKEN = "a live member already has this name";
const JOIN_REFUSED = "The hub refused the join token";

function unjoinedHint(link: Partial<HubLinkView>): string {
  return capture(() =>
    renderHubLink({ link: { ...UNJOINED, ...link } }, "log")
  );
}

Deno.test("renderHubLink: an unjoined link without a join-token-file says to set one", () => {
  const out = unjoinedHint({ joinTokenFileSet: false });
  assert(out.includes(SET_TOKEN));
  assert(!out.includes(START_SERVE));
});

Deno.test("renderHubLink: an unjoined link with a join-token-file and no refused join says to start serve, not to set the file", () => {
  for (
    const instances of [
      [],
      [attempt("2026-11-26T12:00:00.000Z", "not_joining")],
      [attempt("2026-11-26T12:00:00.000Z", null)],
    ]
  ) {
    const out = unjoinedHint({ instances });
    assert(out.includes(START_SERVE), out);
    assert(!out.includes(SET_TOKEN), out);
  }
});

Deno.test("renderHubLink: an unjoined link whose newest join was refused says why, whatever the order of instances", () => {
  const older = attempt("2026-11-26T12:00:00.000Z", "unreachable");
  for (
    const [result, hint] of [
      ["name_taken", NAME_TAKEN],
      ["join_refused", JOIN_REFUSED],
    ]
  ) {
    const newer = attempt("2026-11-26T12:05:00.000Z", result);
    for (const instances of [[older, newer], [newer, older]]) {
      const out = unjoinedHint({ instances });
      assert(out.includes(hint), out);
      assert(!out.includes(START_SERVE), out);
      assert(!out.includes(SET_TOKEN), out);
    }
  }
});

Deno.test("renderHubLink: a refusal from an older serve gives way to a newer serve that has not joined", () => {
  for (const later of ["not_joining", null]) {
    const out = unjoinedHint({
      instances: [
        attempt("2026-11-26T12:05:00.000Z", later),
        attempt("2026-11-26T12:00:00.000Z", "name_taken"),
      ],
    });
    assert(out.includes(START_SERVE), out);
    assert(!out.includes(NAME_TAKEN), out);
  }
});

Deno.test("renderHubLink: a link from a serve that cannot say whether a join-token-file is set keeps the set-a-token hint unless the join was refused", () => {
  const { joinTokenFileSet: _, ...older } = UNJOINED;
  const plain = capture(() => renderHubLink({ link: older }, "log"));
  assert(plain.includes(SET_TOKEN));
  assert(!plain.includes(START_SERVE));
  const refused = capture(() =>
    renderHubLink({
      link: {
        ...older,
        instances: [attempt("2026-11-26T12:00:00.000Z", "name_taken")],
      },
    }, "log")
  );
  assert(refused.includes(NAME_TAKEN));
});

Deno.test("renderHubLink: a refused join result does not change the hint of a link in another state", () => {
  const out = capture(() =>
    renderHubLink({
      link: {
        ...VIEW,
        instances: [attempt("2026-11-26T12:00:00.000Z", "name_taken")],
      },
    }, "log")
  );
  assert(out.includes("swamp serve hub forget --yes"));
  assert(!out.includes(NAME_TAKEN));
});
