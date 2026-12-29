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

import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  isStdinTty,
  isStdoutTty,
} from "../context.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import {
  createInboxListDeps,
  DEFAULT_INBOX_LIST_LIMIT,
  inboxBrowse,
  type InboxBrowseView,
  inboxList,
  type InboxListInput,
  MAX_INBOX_LIST_LIMIT,
} from "../../libswamp/inbox/list.ts";
import {
  createInboxMarkSession,
  createInboxReadDeps,
  inboxReadById,
  inboxReadNext,
} from "../../libswamp/inbox/read.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import { createInboxListRenderer } from "../../presentation/renderers/inbox_list.ts";
import { createInboxTuiRenderer } from "../../presentation/renderers/inbox_tui.tsx";
import { createInboxReadRenderer } from "../../presentation/renderers/inbox_read.ts";
import type { OutputMode } from "../../presentation/output/output.ts";
import { loadIdentity } from "../load_identity.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

type Logger = ReturnType<typeof createContext>["logger"];

export interface InboxCommandDeps {
  stdinIsTty: () => boolean;
  stdoutIsTty: () => boolean;
  runInbox: (logger: Logger, input: InboxListInput) => Promise<void>;
  listInbox: (
    logger: Logger,
    outputMode: OutputMode,
    input: InboxListInput,
  ) => Promise<void>;
  readInbox: (
    logger: Logger,
    outputMode: OutputMode,
    messageId: string | undefined,
  ) => Promise<void>;
}

/**
 * searchOutputMode does not fit here: without a terminal on stdin it falls
 * back to JSON, while swamp inbox must keep printing its plain list. swamp
 * inbox read never opens the interactive view.
 */
export function inboxInteractiveApplies(
  outputMode: OutputMode,
  stdinIsTty: boolean,
  stdoutIsTty: boolean,
): boolean {
  return outputMode === "log" && stdinIsTty && stdoutIsTty;
}

async function runInbox(
  logger: Logger,
  input: InboxListInput,
): Promise<void> {
  const ctx = createLibSwampContext({ logger });
  const identity = await loadIdentity();
  const serverUrlOverride = Deno.env.get("SWAMP_CLUB_URL");
  const listDeps = createInboxListDeps({ serverUrlOverride, identity });

  const loadOlder = async (
    cursor: string,
    signal: AbortSignal,
  ): Promise<InboxBrowseView> => {
    let page: InboxBrowseView | undefined;
    await consumeStream(
      inboxBrowse(ctx.withSignal(signal), listDeps, {
        ...input,
        before: cursor,
      }),
      {
        loading_credentials: () => {},
        contacting_server: () => {},
        completed: ({ view }) => {
          page = view;
        },
        error: (e) => {
          throw userErrorFromSwampError(e.error);
        },
      },
    );
    if (page === undefined) throw new Error("No page was loaded.");
    return page;
  };

  await consumeStream(
    inboxBrowse(ctx, listDeps, input),
    createInboxTuiRenderer({
      markSession: createInboxMarkSession(
        ctx,
        createInboxReadDeps({ serverUrlOverride, identity }),
      ),
      loadOlder,
    }).handlers(),
  );
}

async function listInbox(
  logger: Logger,
  outputMode: OutputMode,
  input: InboxListInput,
): Promise<void> {
  const ctx = createLibSwampContext({ logger });
  const identity = await loadIdentity();
  const deps = createInboxListDeps({
    serverUrlOverride: Deno.env.get("SWAMP_CLUB_URL"),
    identity,
  });
  await consumeStream(
    inboxList(ctx, deps, input),
    createInboxListRenderer(outputMode).handlers(),
  );
}

async function readInbox(
  logger: Logger,
  outputMode: OutputMode,
  messageId: string | undefined,
): Promise<void> {
  const ctx = createLibSwampContext({ logger });
  const identity = await loadIdentity();
  const deps = createInboxReadDeps({
    serverUrlOverride: Deno.env.get("SWAMP_CLUB_URL"),
    identity,
  });
  await consumeStream(
    messageId === undefined
      ? inboxReadNext(ctx, deps)
      : inboxReadById(ctx, deps, messageId),
    createInboxReadRenderer(outputMode).handlers(),
  );
}

const defaultInboxCommandDeps: InboxCommandDeps = {
  stdinIsTty: isStdinTty,
  stdoutIsTty: isStdoutTty,
  runInbox,
  listInbox,
  readInbox,
};

export function createInboxCommand(deps: InboxCommandDeps) {
  const readCommand = new Command()
    .name("read")
    .description(
      "Print one message and mark it read: the message with that id, or else " +
        "the next one to read. Never interactive.",
    )
    .arguments("[message_id:string]")
    .example("Read the next message", "swamp inbox read")
    .example(
      "Read one message by its id",
      "swamp inbox read 01JBX5Q8ZK0000000000000104",
    )
    .example("Read it as JSON", "swamp inbox read --json")
    .action(async function (options: AnyOptions, messageId?: string) {
      const cliCtx = createContext(options as GlobalOptions, ["inbox", "read"]);
      cliCtx.logger.debug("Executing inbox read command");

      await deps.readInbox(cliCtx.logger, cliCtx.outputMode, messageId);

      cliCtx.logger.debug("Inbox read command completed");
    });

  // The action sits on `inbox` itself; `read` is a subcommand beside it.
  return new Command()
    .name("inbox")
    .description(
      "Browse your Swamp Club inbox. In a terminal, an interactive inbox " +
        "where opening a message marks it read. Otherwise a list of messages " +
        "with their ids, which marks nothing read.",
    )
    .option(
      "--all",
      "Include messages you have already read; the interactive inbox always includes them",
    )
    .option(
      "--limit <n:integer>",
      `How many messages to load, 1 to ${MAX_INBOX_LIST_LIMIT} (default ${DEFAULT_INBOX_LIST_LIMIT})`,
    )
    .option(
      "--before <id:string>",
      "Load the messages older than this message id",
    )
    .example("Browse your inbox", "swamp inbox")
    .example(
      "List read and unread messages as JSON",
      "swamp inbox --all --json",
    )
    .example(
      "List the next page",
      "swamp inbox --all --before 01JBX5Q8ZK00000000000000ZP",
    )
    .action(async function (options: AnyOptions) {
      const cliCtx = createContext(options as GlobalOptions, ["inbox"]);
      cliCtx.logger.debug("Executing inbox command");

      const input: InboxListInput = {
        all: options.all === true,
        limit: options.limit,
        before: options.before,
      };

      if (
        inboxInteractiveApplies(
          cliCtx.outputMode,
          deps.stdinIsTty(),
          deps.stdoutIsTty(),
        )
      ) {
        await deps.runInbox(cliCtx.logger, input);
      } else {
        await deps.listInbox(cliCtx.logger, cliCtx.outputMode, input);
      }

      cliCtx.logger.debug("Inbox command completed");
    })
    .command("read", readCommand);
}

export const inboxCommand = createInboxCommand(defaultInboxCommandDeps);
