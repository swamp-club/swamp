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
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  reportTypeSearch,
  type ReportTypeSearchData,
  type ReportTypeSearchDeps,
} from "../../libswamp/reports/type_search.ts";
import { createReportTypeSearchRenderer } from "../../presentation/renderers/report_type_search.tsx";
import {
  createContext,
  type GlobalOptions,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import { getReportTypes } from "../../domain/reports/report_types.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { ReportTypeSearchResponse } from "../../serve/protocol.ts";
import { ReportTypeSearchReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export async function reportTypeSearchAction(
  options: AnyOptions,
  query?: string,
): Promise<void> {
  const ctx = createContext(options as GlobalOptions, [
    "report",
    "type-search",
  ]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<ReportTypeSearchResponse>(
      { server, token },
      {
        type: "report.type.search",
        payload: { query },
      },
      ReportTypeSearchReplySchema,
    );
    // a remote search prints a plain list and never starts the picker.
    const renderer = createReportTypeSearchRenderer(
      searchOutputMode(ctx).mode,
      { interactive: false },
    );
    await renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as ReportTypeSearchData,
    });
    return;
  }

  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching report types with query: ${query ?? "(none)"}`;

  await reportRegistry.ensureLoaded();

  for (const lazy of reportRegistry.getAllLazy()) {
    await reportRegistry.ensureTypeLoaded(lazy.type);
  }

  const deps: ReportTypeSearchDeps = {
    getReportTypes: () => getReportTypes(),
  };

  const renderer = createReportTypeSearchRenderer(effectiveMode, {
    interactive: picker,
  });
  await consumeStream(
    reportTypeSearch(libCtx, deps, { query }),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();
  if (selected) {
    ctx.logger.debug`Selected report type: ${selected.type}`;
    console.log(JSON.stringify(selected, null, 2));
  } else {
    ctx.logger.debug`Search cancelled`;
  }

  ctx.logger.debug("Report type search command completed");
}

export const reportTypeSearchCommand = withRemoteOptions(
  new Command()
    .name("search")
    .alias("list")
    .description("Search for report types")
    .example("Browse report types", "swamp report type search")
    .example("Search by keyword", "swamp report type search cost")
    .arguments("[query:string]"),
).action(reportTypeSearchAction);

withStdinJsonFallback(reportTypeSearchCommand);
