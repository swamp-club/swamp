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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { consumeStream } from "../../libswamp/stream.ts";
import type { IssueCreateEvent } from "../../libswamp/issues/create.ts";
import type {
  IssueCommentData,
  IssueCommentEvent,
} from "../../libswamp/issues/comment.ts";
import { UserError } from "../../domain/errors.ts";
import {
  createIssueCommentRenderer,
  createIssueCreateRenderer,
  renderExtensionRepositoryHandoff,
  renderRedactionNotice,
  renderRedactionSkipped,
} from "./issue_create.ts";
import type { RepositoryDispatchResult } from "../../cli/commands/extension_report_dispatcher.ts";
import { redactIssueTitleAndBody } from "../../domain/issues/content_redactor.ts";

type Handoff = Extract<RepositoryDispatchResult, { kind: "handoff" }>;

async function captureConsoleLog(
  fn: () => Promise<void> | void,
): Promise<string> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines.join("\n");
}

async function* toStream(
  events: IssueCreateEvent[],
): AsyncGenerator<IssueCreateEvent> {
  for (const event of events) yield event;
}

Deno.test("issue_create renderer (json): a platform filing carries its source", async () => {
  const renderer = createIssueCreateRenderer("json");
  const output = await captureConsoleLog(() =>
    consumeStream(
      toStream([{
        kind: "completed",
        data: {
          method: "lab",
          number: 42,
          type: "bug",
          title: "Lab filter is broken",
          url: "https://swamp-club.com/lab/42",
          source: "platform",
        },
      }]),
      renderer.handlers(),
    )
  );
  assertEquals(JSON.parse(output).source, "platform");
});

Deno.test("issue_create renderer (log): a platform filing runs without error", async () => {
  const renderer = createIssueCreateRenderer("log");
  await consumeStream(
    toStream([{
      kind: "completed",
      data: {
        method: "lab",
        number: 42,
        type: "bug",
        title: "Lab filter is broken",
        url: "https://swamp-club.com/lab/42",
        source: "platform",
      },
    }]),
    renderer.handlers(),
  );
});

Deno.test("issue_create renderer (log): extension-lab variant runs without error", async () => {
  const renderer = createIssueCreateRenderer("log");
  await consumeStream(
    toStream([
      {
        kind: "completed",
        data: {
          method: "extension-lab",
          number: 42,
          type: "bug",
          title: "t",
          url: "https://swamp-club.com/lab/42",
          extensionName: "@swamp/aws",
        },
      },
    ]),
    renderer.handlers(),
  );
});

Deno.test("issue_create renderer (json): extension-lab variant serialises method + extensionName", async () => {
  const renderer = createIssueCreateRenderer("json");
  const out = await captureConsoleLog(async () => {
    await consumeStream(
      toStream([
        {
          kind: "completed",
          data: {
            method: "extension-lab",
            number: 42,
            type: "bug",
            title: "t",
            url: "https://swamp-club.com/lab/42",
            extensionName: "@swamp/aws",
          },
        },
      ]),
      renderer.handlers(),
    );
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.method, "extension-lab");
  assertEquals(parsed.extensionName, "@swamp/aws");
  assertEquals(parsed.number, 42);
});

function handoffIssueGh(): Handoff {
  return {
    kind: "handoff",
    method: "gh",
    variant: "issue",
    url: "https://github.com/adam/cfgmgmt/issues/42",
    number: 42,
    preparedTitle: "t",
    preparedBody: "b",
  };
}

function handoffAdvisoryBrowser(
  opts: Partial<Handoff> = {},
): Handoff {
  return {
    kind: "handoff",
    method: "browser",
    variant: "advisory",
    url: "https://github.com/adam/cfgmgmt/security/advisories/new",
    fallbackIssueUrl: "https://github.com/adam/cfgmgmt/issues/new?...",
    preparedTitle: "vuln",
    preparedBody: "body",
    ...opts,
  };
}

Deno.test("renderExtensionRepositoryHandoff (json): handoff issue via gh carries number + url", async () => {
  const out = await captureConsoleLog(() => {
    renderExtensionRepositoryHandoff(
      { result: handoffIssueGh(), extensionName: "@adam/cfgmgmt" },
      "json",
    );
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.status, "handoff");
  assertEquals(parsed.method, "gh");
  assertEquals(parsed.variant, "issue");
  assertEquals(parsed.number, 42);
  assertStringIncludes(parsed.url, "issues/42");
});

Deno.test("renderExtensionRepositoryHandoff (json): advisory variant includes fallbackIssueUrl", async () => {
  const out = await captureConsoleLog(() => {
    renderExtensionRepositoryHandoff(
      { result: handoffAdvisoryBrowser(), extensionName: "@adam/cfgmgmt" },
      "json",
    );
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.variant, "advisory");
  assertStringIncludes(parsed.fallbackIssueUrl, "issues/new");
});

Deno.test("renderExtensionRepositoryHandoff (json): embeds preparedTitle and preparedBody", async () => {
  const out = await captureConsoleLog(() => {
    renderExtensionRepositoryHandoff(
      { result: handoffIssueGh(), extensionName: "@adam/cfgmgmt" },
      "json",
    );
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.preparedTitle, "t");
  assertEquals(parsed.preparedBody, "b");
});

Deno.test("renderExtensionRepositoryHandoff (json): pvrCheckFailed flag surfaces", async () => {
  const out = await captureConsoleLog(() => {
    renderExtensionRepositoryHandoff(
      {
        result: handoffAdvisoryBrowser({ pvrCheckFailed: true }),
        extensionName: "@adam/cfgmgmt",
      },
      "json",
    );
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.pvrCheckFailed, true);
});

Deno.test("renderExtensionRepositoryHandoff (log): advisory runs without error", () => {
  renderExtensionRepositoryHandoff(
    {
      result: handoffAdvisoryBrowser(),
      extensionName: "@adam/cfgmgmt",
    },
    "log",
  );
});

function captureConsoleError(fn: () => void): string {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    fn();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

Deno.test("renderRedactionNotice (json): emits structured changes on stderr", () => {
  const redacted = redactIssueTitleAndBody(
    "Clean title",
    "line one\nDATABASE_PASSWORD=hunter2\nline three",
  );
  const out = captureConsoleError(() => {
    renderRedactionNotice(redacted.summary, [
      { label: "title", result: redacted.title },
      { label: "body", result: redacted.body },
    ], "json");
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.redaction.total, 1);
  assertEquals(parsed.redaction.changes.length, 1);
  assertEquals(parsed.redaction.changes[0].field, "body");
  assertEquals(parsed.redaction.changes[0].lineNumber, 2);
  assertEquals(
    parsed.redaction.changes[0].original,
    "DATABASE_PASSWORD=hunter2",
  );
  assertEquals(
    parsed.redaction.changes[0].redacted,
    "DATABASE_PASSWORD=[REDACTED-SECRET-1]",
  );
  assertStringIncludes(parsed.redaction.message, "1 secret");
});

Deno.test("renderRedactionNotice (json): silent when nothing was redacted", () => {
  const redacted = redactIssueTitleAndBody("Clean title", "Clean body");
  const out = captureConsoleError(() => {
    renderRedactionNotice(redacted.summary, [
      { label: "title", result: redacted.title },
      { label: "body", result: redacted.body },
    ], "json");
  });
  assertEquals(out, "");
});

Deno.test("renderRedactionNotice (log): runs without error", () => {
  const redacted = redactIssueTitleAndBody(
    "Error contacting 10.0.3.47",
    "DATABASE_PASSWORD=hunter2",
  );
  renderRedactionNotice(redacted.summary, [
    { label: "title", result: redacted.title },
    { label: "body", result: redacted.body },
  ], "log");
});

Deno.test("renderRedactionSkipped (json): emits skipped marker on stderr", () => {
  const out = captureConsoleError(() => {
    renderRedactionSkipped("json");
  });
  const parsed = JSON.parse(out);
  assertEquals(parsed.redaction.skipped, true);
});

Deno.test("renderRedactionSkipped (log): runs without error", () => {
  renderRedactionSkipped("log");
});

async function* commentStream(
  data: IssueCommentData,
): AsyncGenerator<IssueCommentEvent> {
  yield { kind: "completed", data };
}

const REFUSED_CLOSE: IssueCommentData = {
  issueNumber: 42,
  commentId: "ripple-123",
  url: "https://swamp-club.com/lab/42",
  statusError:
    'Issue #42 cannot be closed: Cannot close issue in terminal status "shipped".',
  statusErrorCode: "invalid_transition",
};

Deno.test("issue_comment renderer (json): a refused status change prints the posted ripple, then fails with its code", async () => {
  const renderer = createIssueCommentRenderer("json");
  let error: UserError | undefined;
  const output = await captureConsoleLog(async () => {
    error = await assertRejects(
      () => consumeStream(commentStream(REFUSED_CLOSE), renderer.handlers()),
      UserError,
    );
  });
  const printed = JSON.parse(output);
  assertEquals(printed.commentId, "ripple-123");
  assertEquals(printed.statusErrorCode, "invalid_transition");
  assertEquals(error?.code, "invalid_transition");
  assertStringIncludes(error!.message, "Ripple posted on issue #42");
  assertStringIncludes(error!.message, "terminal status");
});

Deno.test("issue_comment renderer (log): a refused status change fails with its code", async () => {
  const renderer = createIssueCommentRenderer("log");
  const error = await assertRejects(
    () =>
      consumeStream(
        commentStream({ ...REFUSED_CLOSE, statusErrorCode: "forbidden" }),
        renderer.handlers(),
      ),
    UserError,
  );
  assertEquals(error.code, "forbidden");
  assertStringIncludes(error.message, "Ripple posted on issue #42");
});

Deno.test("issue_comment renderer (json): a status change that landed completes without an error", async () => {
  const renderer = createIssueCommentRenderer("json");
  const output = await captureConsoleLog(() =>
    consumeStream(
      commentStream({
        issueNumber: 42,
        commentId: "ripple-123",
        url: "https://swamp-club.com/lab/42",
        statusChanged: "closed",
      }),
      renderer.handlers(),
    )
  );
  assertEquals(JSON.parse(output).statusChanged, "closed");
});
