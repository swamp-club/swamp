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

import {
  ShareGetPartReplySchema,
  ShareGetReplySchema,
} from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { UserError } from "../../domain/errors.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  shareGet,
  type ShareGetData,
  type ShareGetEvent,
} from "../../libswamp/serve/share_get.ts";
import { renderShareGet } from "../../presentation/output/serve_member_output.ts";
import type {
  FederationShareGetInPartsPayload,
  FederationShareGetPayload,
  FederationShareGetResponse,
} from "../../serve/protocol.ts";
import { assembleDataGetContent } from "../../serve/data_get_parts.ts";
import {
  type RequestResponseOptions,
  requestServerParts,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import { openLocalHubForShares } from "./serve_member_local.ts";

/** the document in parts, so no reply is one string; a serve that predates them replies whole */
export async function requestRemoteShare(
  target: RequestResponseOptions,
  payload: FederationShareGetPayload,
): Promise<ShareGetData> {
  const inParts: FederationShareGetInPartsPayload = {
    ...payload,
    inParts: true,
  };
  const { payload: reply, parts } = await requestServerParts<
    FederationShareGetResponse
  >(
    target,
    { type: "federation.share.get", payload: inParts },
    { reply: ShareGetReplySchema, part: ShareGetPartReplySchema },
  );
  return assembleShareReply(reply, parts);
}

/** the document joined back into its place; a serve that predates parts replied whole */
export function assembleShareReply(
  reply: FederationShareGetResponse,
  parts: unknown[],
): ShareGetData {
  const { documentParts, documentLength, ...data } = reply;
  if (documentParts === undefined) return data;
  const text = assembleDataGetContent(parts, documentParts, documentLength);
  try {
    return { ...data, record: { ...data.record, document: JSON.parse(text) } };
  } catch {
    throw new UserError(
      "The server sent a share document that is not valid JSON. Run the command again.",
    );
  }
}

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const serveMemberShareGetCommand = withRemoteOptions(
  new Command()
    .name("get")
    .description(
      "Show one stored share of a member's instance; --json prints its document (experimental)",
    )
    .example(
      "Show the share an instance of edge-1 sent",
      "swamp serve member share get edge-1 3f2a",
    )
    .example(
      "Print one of several shares, at version 2",
      "swamp serve member share get edge-1 3f2a --share @swamp/instance-sbom/sbom --version 2 --json",
    )
    .arguments("<member:string> <instance:string>")
    .option(
      "--share <name:string>",
      "The share to show, when the instance holds more than one",
    )
    .option(
      "--version <n:integer>",
      "The stored version to show (default: the latest)",
    )
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--config <path:string>",
      "Path to the serve config file that makes this repository a hub (default: .swamp/serve.yaml)",
    ),
).action(
  async function (options: AnyOptions, member: string, instance: string) {
    const cliCtx = createContext(options as GlobalOptions, [
      "serve",
      "member",
      "share",
      "get",
    ]);
    const version = options.version as number | undefined;
    if (version !== undefined && version < 1) {
      throw new UserError("--version must be 1 or more");
    }
    const input = {
      member,
      instance,
      ...(options.share === undefined
        ? {}
        : { share: options.share as string }),
      ...(version === undefined ? {} : { version }),
    };

    const server = resolveServeUrl(options.server as string | undefined);
    if (server) {
      const token = await resolveServerTokenFromOptions(server, options);
      renderShareGet(
        await requestRemoteShare({ server, token }, input),
        cliCtx.outputMode,
      );
      return;
    }

    const hub = await openLocalHubForShares({
      repoDir: resolveRepoDir(options.repoDir),
      config: options.config as string | undefined,
      outputMode: cliCtx.outputMode,
    });
    await consumeStream(
      shareGet(createLibSwampContext({ logger: cliCtx.logger }), {
        shares: hub,
      }, input),
      withDefaults<ShareGetEvent>({
        completed: (event) => {
          renderShareGet(event.data, cliCtx.outputMode);
        },
        error: (event) => {
          throw new UserError(event.error.message, event.error.code);
        },
      }),
    );
  },
);
