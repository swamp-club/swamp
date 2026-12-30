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

// deno-lint-ignore verbatim-module-syntax
import React from "react";
import { isGuidedFlowEnabled } from "../../domain/start/guided_flow_gate.ts";
import { Box, Text } from "ink";
import { dim, yellow } from "@std/fmt/colors";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type { ModelGetData } from "../../libswamp/models/get.ts";
import type { ModelTypeDetail } from "../../libswamp/models/type_detail.ts";
import type {
  CrossWorkspaceBehaviorResult,
  CrossWorkspaceSearchData,
  CrossWorkspaceSearchEvent,
  CrossWorkspaceSkipped,
} from "../../libswamp/workspace/cross_workspace_search.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import {
  filterModelSearchItems,
  type ModelSearchEvent,
  type ModelSearchItem,
  type ModelSearchStateItem,
} from "../../libswamp/models/search.ts";
import type {
  SearchRenderer,
  SearchRendererOptions,
} from "./search_renderer.ts";
import { createSearchListRenderer } from "./search_result_list.ts";
import {
  type PickerMatch,
  splitPickerMatches,
} from "./components/picker_match.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";
import { readSearchScopeWarnings } from "../../domain/workspace/search_scope_warnings.ts";
import {
  CrossWorkspaceRow,
  type CrossWorkspaceRowOptions,
  crossWorkspaceRowOptions,
  UNTRUSTED_LEGEND,
} from "./cross_workspace_row.tsx";
import {
  type SearchPlace,
  searchScopeWarningLines,
  searchScopeWarningsJson,
  writeSearchScopeWarnings,
} from "./search_scope_warning_text.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import {
  parseBehaviorQuery,
  printBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import { matchBehavior } from "../../domain/models/behavior_match.ts";
import {
  type PickerResult,
  renderInteractivePicker,
} from "./components/search_picker.tsx";
import {
  type PreviewSections,
  previewTextRowElements,
  sectionedPreview,
} from "./components/preview_pane.tsx";
import { indentedTextLines } from "./components/preview_text.ts";
import {
  formatMethodLines,
  formatSchemaAttributes,
  formatSchemaType,
} from "./model_get.ts";
import {
  type CommandSurface,
  DEFAULT_COMMAND_SURFACE,
  surfaceNounPlural,
} from "../command_surface.ts";

const INDENT_2 = "  ";
// an empty Text takes no row in Ink, so a blank row holds a space
const BLANK_ROW = " ";
const INDENT_4 = "    ";

export type ModelPreviewFetcher = (
  item: ModelSearchItem,
) => Promise<ModelGetData>;

export type ModelTypeDetailFetcher = (
  type: string,
) => Promise<ModelTypeDetail>;

/**
 * the picker previews one definition; JSON output describes each result's
 * type, so it never looks a definition up
 */
export interface ModelSearchFetchers {
  preview?: ModelPreviewFetcher;
  typeDetail?: ModelTypeDetailFetcher;
}

export type ModelSearchRenderer = SearchRenderer<
  ModelSearchEvent,
  ModelSearchItem
>;

export interface ModelSearchRendererOptions extends SearchRendererOptions {
  /** the picker's starting input, for results not already filtered by it */
  pickerQuery?: string;
  /** what this search left out, printed in log mode; JSON never carries it */
  leftOutNote?: string;
}

// ids are UUIDs, which most hex-letter queries match as a subsequence
function modelPickerLabel(item: ModelSearchItem): string {
  return `${item.name} ${item.type}`;
}

/**
 * The picker's match: filters always hold, word matches are the matches, and
 * fuzzy matches over name and type are similar, so a typo still finds its
 * behavior.
 */
export function matchModelPickerItems(
  items: readonly ModelSearchItem[],
  queryText: string,
): PickerMatch<ModelSearchItem> {
  const query = parseBehaviorQuery(queryText);
  const candidates = filterModelSearchItems(
    items,
    printBehaviorQuery({ ...query, terms: [] }),
  );
  const words = query.terms.length === 0
    ? candidates
    : filterModelSearchItems(candidates, queryText);
  return splitPickerMatches(candidates, words, modelPickerLabel, query.terms);
}

class JsonModelSearchRenderer implements ModelSearchRenderer {
  private _selected: ModelSearchItem | undefined;
  private readonly fetchTypeDetail: ModelTypeDetailFetcher | undefined;
  private readonly place: SearchPlace;

  constructor(
    fetchTypeDetail?: ModelTypeDetailFetcher,
    place: SearchPlace = "local",
  ) {
    this.fetchTypeDetail = fetchTypeDetail;
    this.place = place;
  }

  selectedItem(): ModelSearchItem | undefined {
    return this._selected;
  }

  handlers(): EventHandlers<ModelSearchEvent> {
    return {
      resolving: () => {},
      completed: async (e) => {
        const filtered = filterModelSearchItems(e.data.results, e.data.query);

        if (!this.fetchTypeDetail) {
          console.log(
            JSON.stringify(
              {
                query: e.data.query,
                results: filtered,
                warnings: searchScopeWarningsJson(e.data.warnings, this.place),
                ...(e.data.state === undefined ? {} : { state: e.data.state }),
                ...(e.data.includesAuto ? { includesAuto: true } : {}),
              },
              null,
              2,
            ),
          );
          return;
        }

        const typeCache = new Map<string, ModelTypeDetail>();
        for (const item of filtered) {
          if (!typeCache.has(item.type)) {
            try {
              const detail = await this.fetchTypeDetail(item.type);
              typeCache.set(item.type, {
                methods: detail.methods,
                globalArgumentsSchema: detail.globalArgumentsSchema,
              });
            } catch {
              typeCache.set(item.type, {});
            }
          }
        }

        const results = filtered.map((item) => ({
          ...item,
          ...typeCache.get(item.type),
        }));

        console.log(
          JSON.stringify(
            {
              query: e.data.query,
              results,
              warnings: searchScopeWarningsJson(e.data.warnings, this.place),
              ...(e.data.state === undefined ? {} : { state: e.data.state }),
              ...(e.data.includesAuto ? { includesAuto: true } : {}),
            },
            null,
            2,
          ),
        );
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

class InkModelSearchRenderer implements ModelSearchRenderer {
  private _selected: ModelSearchItem | undefined;
  private readonly fetchPreview: ModelPreviewFetcher | undefined;
  private readonly surface: CommandSurface;
  private readonly pickerQuery: string | undefined;
  private readonly leftOutNote: string | undefined;

  constructor(
    fetchPreview: ModelPreviewFetcher | undefined,
    surface: CommandSurface,
    pickerQuery: string | undefined,
    leftOutNote: string | undefined,
  ) {
    this.leftOutNote = leftOutNote;
    this.fetchPreview = fetchPreview;
    this.surface = surface;
    this.pickerQuery = pickerQuery;
  }

  selectedItem(): ModelSearchItem | undefined {
    return this._selected;
  }

  handlers(): EventHandlers<ModelSearchEvent> {
    return {
      resolving: () => {},
      completed: async (e) => {
        const labels = modelSearchPickerLabels(this.surface);
        const result = await renderInteractivePicker<
          ModelSearchItem,
          ModelGetData
        >(
          e.data.results,
          this.pickerQuery ?? e.data.query,
          modelPickerLabel,
          renderModelResultLine,
          renderModelPreview,
          renderModelScrollback,
          labels.itemLabel,
          {
            // a --state filter that matched nothing is not an empty repo
            ...(isGuidedFlowEnabled((name) => Deno.env.get(name)) &&
                (e.data.state?.length ?? 0) === 0
              ? { noneYet: noneYetLines(labels.itemLabel) }
              : {}),
            fetchPreview: this.fetchPreview,
            previewKeyFn: (item) => item.id,
            commandName: labels.commandName,
            match: matchModelPickerItems,
          },
        );
        if (result) {
          this._selected = result.item;
        }
        // the picker owns the alternate screen, so warnings go to scrollback after it
        writeSearchScopeWarnings(e.data.warnings);
        writeLeftOutNote(this.leftOutNote);
      },
      error: (e) => {
        throw carryModelWording(e.error, new UserError(e.error.message));
      },
    };
  }
}

/**
 * What the interactive picker calls its items and itself on `surface`. The
 * legacy picker leaves `commandName` unset, so its title stays the default
 * built from the item label ("models search").
 */
export function modelSearchPickerLabels(
  surface: CommandSurface,
): { itemLabel: string; commandName: string | undefined } {
  return {
    itemLabel: surfaceNounPlural(surface),
    commandName: surface === "model" ? undefined : `${surface} search`,
  };
}

export function createModelSearchRenderer(
  mode: OutputMode,
  fetchers: ModelSearchFetchers = {},
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
  options: ModelSearchRendererOptions = {},
): ModelSearchRenderer {
  switch (mode) {
    case "json":
      return new JsonModelSearchRenderer(
        fetchers.typeDetail,
        options.remote ? "server" : "local",
      );
    case "log":
      if (options.interactive === false) {
        return createSearchListRenderer<ModelSearchEvent, ModelSearchItem>({
          itemLabel: modelSearchPickerLabels(surface).itemLabel,
          items: (e) => filterModelSearchItems(e.data.results, e.data.query),
          emptyHint: (e) =>
            e.data.state === undefined || e.data.state.length === 0
              ? undefined
              : `No ${modelSearchPickerLabels(surface).itemLabel} in state ${
                e.data.state.join(" or ")
              }`,
          renderEntry: (item) => renderModelScrollback(item, undefined),
          beforeList: (e) =>
            writeSearchScopeWarnings(
              e.data.warnings,
              options.remote ? "server" : "local",
            ),
          afterList: () => writeLeftOutNote(options.leftOutNote),
          toError: (error) =>
            carryModelWording(error, new UserError(error.message)),
        });
      }
      return new InkModelSearchRenderer(
        fetchers.preview,
        surface,
        options.pickerQuery,
        options.leftOutNote,
      );
  }
}

function writeLeftOutNote(note: string | undefined): void {
  if (note !== undefined) writeOutput(dim(note));
}

function autoCreatedText(item: ModelSearchItem): string {
  return item.autoCreated ? " (auto)" : "";
}

/** the state a filtered row shows; empty when the search was not filtered by state */
export function modelSearchStateText(item: ModelSearchStateItem): string {
  const lifecycle = item.lifecycle;
  if (lifecycle === undefined) return "";
  if (lifecycle.state === null) {
    const pending = lifecycle.pending;
    return `state: unknown (${esc(lifecycle.reason ?? "")})` +
      (pending === undefined
        ? ""
        : ` ${esc(pending.method)} started ${
          esc(pending.startedAt)
        }; a run may still be in progress`);
  }
  return `state: ${esc(lifecycle.state)}` +
    (lifecycle.reason === "adopt_not_permitted"
      ? " (no record; not adopted: run is not permitted)"
      : lifecycle.noRecord
      ? " (no record)"
      : "");
}

export function renderModelResultLine(
  item: ModelSearchStateItem,
): React.ReactElement {
  const state = modelSearchStateText(item);
  return (
    <Text>
      {esc(item.name)}{" "}
      <Text dimColor>({esc(item.type)}){autoCreatedText(item)}</Text>
      {state === "" ? null : <Text color="cyan">{` ${state}`}</Text>}
    </Text>
  );
}

function renderModelPreview(
  item: ModelSearchItem,
  detail: ModelGetData | undefined,
  width: number,
  _height: number,
): React.ReactElement {
  const innerWidth = Math.max(10, width - 1);
  if (!detail) {
    return (
      <Box flexDirection="column" marginLeft={1} width={innerWidth}>
        <Text bold wrap="truncate-end">{esc(item.name)}</Text>
        <Text dimColor wrap="truncate-end">type: {esc(item.type)}</Text>
      </Box>
    );
  }

  const lines: React.ReactElement[] = [
    <Text key="name" bold wrap="truncate-end">{esc(detail.name)}</Text>,
    <Text key="type" dimColor wrap="truncate-end">
      type: {esc(detail.type)}
    </Text>,
    <Text key="version" dimColor wrap="truncate-end">
      version: {esc(String(detail.version))}
    </Text>,
  ];

  if (detail.methods && detail.methods.length > 0) {
    lines.push(<Text key="mhdr-gap" />);
    lines.push(
      <Text key="mhdr" color="cyan" bold wrap="truncate-end">Methods:</Text>,
    );
    for (const method of detail.methods) {
      lines.push(
        <Text key={`m-${method.name}`} wrap="truncate-end">
          {INDENT_2}
          <Text color="cyan" bold>{esc(method.name)}</Text>
          <Text dimColor>- {esc(method.description)}</Text>
        </Text>,
      );

      const s = method.arguments as {
        properties?: Record<
          string,
          { type?: string | string[]; enum?: string[]; description?: string }
        >;
        required?: string[];
      };
      if (s.properties) {
        const required = new Set(s.required ?? []);
        const entries = Object.entries(s.properties);
        if (entries.length > 0) {
          lines.push(
            <Text key={`a-hdr-${method.name}`} color="cyan" wrap="truncate-end">
              {INDENT_4}Arguments:
            </Text>,
          );
          for (const [name, prop] of entries) {
            const formatted = formatSchemaType(prop.type);
            lines.push(
              <Text key={`a-${method.name}-${name}`} wrap="truncate-end">
                {"      "}
                {esc(name)}
                {formatted ? <Text dimColor>({formatted})</Text> : null}
                {prop.enum
                  ? (
                    <Text dimColor>
                      [{prop.enum.map(String).map(esc).join(", ")}]
                    </Text>
                  )
                  : null}
                {required.has(name) ? <Text dimColor>*required</Text> : null}
              </Text>,
            );
          }
        }
      }
    }
  }

  return (
    <Box flexDirection="column" marginLeft={1} width={innerWidth}>
      {lines}
    </Box>
  );
}

function renderModelScrollback(
  item: ModelSearchItem,
  detail: ModelGetData | undefined,
): string {
  if (!detail) {
    const state = modelSearchStateText(item);
    return `${esc(item.name)} (${esc(item.type)})${autoCreatedText(item)}` +
      (state === "" ? "" : ` ${state}`);
  }

  const lines: string[] = [
    `${esc(detail.name)} (${esc(detail.type)}) v${esc(String(detail.version))}`,
  ];

  if (detail.methods && detail.methods.length > 0) {
    lines.push("");
    lines.push("Methods:");
    lines.push(...formatMethodLines(detail.methods));
  }

  if (detail.globalArgumentsSchema) {
    const schemaAttrs = formatSchemaAttributes(
      detail.globalArgumentsSchema,
      "  ",
    );
    if (schemaAttrs.length > 0) {
      lines.push("");
      lines.push("Global Arguments Schema:");
      lines.push(...schemaAttrs);
    }
  }

  return lines.join("\n");
}

/** synchronous, so a result is never resolved through the current repo's extensions */
export type BuiltInTypeDetailFetcher = (
  type: string,
) => ModelTypeDetail | undefined;

export interface CrossWorkspaceSearchFetchers {
  builtInTypeDetail?: BuiltInTypeDetailFetcher;
}

export type CrossWorkspaceSearchRenderer = SearchRenderer<
  CrossWorkspaceSearchEvent,
  CrossWorkspaceBehaviorResult
>;

// two checkouts of one repo share definition ids
export function crossWorkspaceResultKey(
  item: CrossWorkspaceBehaviorResult,
): string {
  return `${item.workspace.name}\u0000${item.id}`;
}

// a workspace name would match every row it holds, and ids are UUIDs
function crossWorkspacePickerLabel(item: CrossWorkspaceBehaviorResult): string {
  return `${item.name} ${item.type}`;
}

/**
 * Word matches keep the results' workspace grouping; fuzzy matches are
 * similar, and filters hold for both.
 */
export function matchCrossWorkspacePickerItems(
  items: readonly CrossWorkspaceBehaviorResult[],
  queryText: string,
): PickerMatch<CrossWorkspaceBehaviorResult> {
  const query = parseBehaviorQuery(queryText);
  const filtersOnly = { ...query, terms: [] };
  const candidates = items.filter((item) => matchBehavior(filtersOnly, item));
  const words = query.terms.length === 0
    ? candidates
    : candidates.filter((item) => matchBehavior(query, item));
  return splitPickerMatches(
    candidates,
    words,
    crossWorkspacePickerLabel,
    query.terms,
  );
}

export function crossWorkspaceSearchJson(
  data: CrossWorkspaceSearchData,
  builtInTypeDetail?: BuiltInTypeDetailFetcher,
): Record<string, unknown> {
  return {
    query: data.query,
    results: data.results.map((r) => {
      const detail = builtInTypeDetail?.(r.type);
      return {
        workspace: r.workspace.name,
        folder: r.workspace.folder,
        trusted: r.trusted,
        id: r.id,
        name: r.name,
        type: r.type,
        ...(r.typeVersion !== undefined ? { typeVersion: r.typeVersion } : {}),
        ...(r.description !== undefined ? { description: r.description } : {}),
        tags: Object.fromEntries(Object.entries(r.tags)),
        methodOverrides: [...r.methodOverrides],
        ...(detail?.methods !== undefined ? { methods: detail.methods } : {}),
        ...(detail?.globalArgumentsSchema !== undefined
          ? { globalArgumentsSchema: detail.globalArgumentsSchema }
          : {}),
      };
    }),
    scanned: data.scanned.map((s) => ({
      workspace: s.workspace,
      brokenFiles: s.brokenFiles,
      matched: s.matched,
    })),
    skipped: data.skipped.map((s) => ({
      workspace: s.workspace,
      reason: s.reason,
      ...(s.limit !== undefined
        ? { limit: { name: s.limit.name, value: s.limit.value } }
        : {}),
    })),
    warnings: searchScopeWarningsJson(data.warnings),
  };
}

function skipReasonText(skip: CrossWorkspaceSkipped): string {
  switch (skip.reason) {
    case "missing":
      return "folder not found";
    case "not_a_repo":
      return "not a swamp repo";
    case "managed_config":
      return "uses a managed datastore config (not searched yet)";
    case "unreadable":
      return "folder could not be read";
    case "too_large":
      return skip.limit !== undefined
        ? `over the ${skip.limit.name} scan limit (${skip.limit.value})`
        : "over a scan limit";
    case "timed_out":
      return "scan timed out";
  }
}

/** what the picker cannot show: workspaces left out and files it could not read */
export function crossWorkspaceSearchFooter(
  data: Pick<CrossWorkspaceSearchData, "scanned" | "skipped">,
  fileKind: "definition" | "workflow" = "definition",
): string[] {
  const lines: string[] = [];
  if (data.skipped.length > 0) {
    lines.push(yellow("Skipped workspaces:"));
    for (const skip of data.skipped) {
      lines.push(`${INDENT_2}${esc(skip.workspace)}: ${skipReasonText(skip)}`);
    }
  }
  const broken = data.scanned.filter((s) => s.brokenFiles > 0);
  if (broken.length > 0) {
    lines.push(yellow(`Unreadable ${fileKind} files:`));
    for (const s of broken) {
      lines.push(`${INDENT_2}${esc(s.workspace)}: ${s.brokenFiles}`);
    }
  }
  return lines;
}

function formatTags(tags: Readonly<Record<string, string>>): string {
  return Object.entries(tags).map(([k, v]) => `${esc(k)}=${esc(v)}`).join(
    ", ",
  );
}

export function renderCrossWorkspaceResultLine(
  item: CrossWorkspaceBehaviorResult,
  options: CrossWorkspaceRowOptions = {},
): React.ReactElement {
  return (
    <CrossWorkspaceRow
      name={item.name}
      detail={item.type}
      workspace={item.workspace.name}
      trusted={item.trusted}
      {...options}
    />
  );
}

export function crossWorkspacePreviewSections(
  item: CrossWorkspaceBehaviorResult,
  builtInTypeDetail: BuiltInTypeDetailFetcher | undefined,
  width: number,
): PreviewSections {
  const innerWidth = Math.max(10, width - 1);
  const tags = formatTags(item.tags);
  const methods = builtInTypeDetail?.(item.type)?.methods ?? [];
  const body: React.ReactElement[] = item.description !== undefined
    ? previewTextRowElements(item.description, innerWidth, "desc")
    : [];
  if (tags) {
    body.push(
      <Text key="tags" dimColor wrap="truncate-end">tags: {tags}</Text>,
    );
  }
  if (item.methodOverrides.length > 0) {
    body.push(
      <Text key="overrides" dimColor wrap="truncate-end">
        overrides: {item.methodOverrides.map(esc).join(", ")}
      </Text>,
    );
  }
  if (methods.length > 0) {
    body.push(<Text key="methods-gap">{BLANK_ROW}</Text>);
    body.push(
      <Text key="methods" color="cyan" bold wrap="truncate-end">
        Methods:
      </Text>,
    );
    for (const method of methods) {
      body.push(
        <Text key={`m-${method.name}`} wrap="truncate-end">
          {INDENT_2}
          <Text color="cyan" bold>{esc(method.name)}</Text>
          <Text dimColor>- {esc(method.description)}</Text>
        </Text>,
      );
    }
  }
  return {
    header: (
      <Box flexDirection="column" marginLeft={1} width={innerWidth}>
        <Text key="name" bold wrap="truncate-end">{esc(item.name)}</Text>
        <Text key="workspace" dimColor wrap="truncate-end">
          workspace: {esc(item.workspace.name)}
          {item.trusted ? "" : " (untrusted)"}
        </Text>
        <Text key="folder" dimColor wrap="truncate-end">
          folder: {esc(item.workspace.folder)}
        </Text>
        <Text key="type" dimColor wrap="truncate-end">
          type: {esc(item.type)}
        </Text>
        {item.typeVersion !== undefined
          ? (
            <Text key="version" dimColor wrap="truncate-end">
              version: {esc(item.typeVersion)}
            </Text>
          )
          : null}
      </Box>
    ),
    body: (
      <Box flexDirection="column" marginLeft={1} width={innerWidth}>
        {body}
      </Box>
    ),
    bodyRowCount: body.length,
  };
}

export function renderCrossWorkspaceScrollback(
  item: CrossWorkspaceBehaviorResult,
  builtInTypeDetail?: BuiltInTypeDetailFetcher,
): string {
  const lines = [
    `${esc(item.name)} (${esc(item.type)})`,
    `${INDENT_2}id: ${esc(item.id)}`,
    `${INDENT_2}workspace: ${esc(item.workspace.name)}${
      item.trusted ? "" : " (untrusted)"
    }`,
    `${INDENT_2}folder: ${esc(item.workspace.folder)}`,
  ];
  if (item.description !== undefined) {
    for (const line of indentedTextLines(item.description)) lines.push(line);
  }
  const tags = formatTags(item.tags);
  if (tags) lines.push(`${INDENT_2}tags: ${tags}`);
  const methods = builtInTypeDetail?.(item.type)?.methods ?? [];
  if (methods.length > 0) {
    lines.push(
      `${INDENT_2}methods: ${methods.map((m) => esc(m.name)).join(", ")}`,
    );
  }
  return lines.join("\n");
}

export type CrossWorkspaceOutline =
  & Pick<CrossWorkspaceSearchData, "scanned" | "skipped">
  & { readonly warnings?: unknown };

/** a scope warning that already says why a workspace: filter left nothing to search */
function explainsEmptyScope(warnings: unknown): boolean {
  return readSearchScopeWarnings(warnings).some((w) =>
    w.code === "unknown_workspace" || w.code === "workspace_not_searched" ||
    w.code === "contradictory_workspace_filters"
  );
}

export function writeCrossWorkspaceWarnings(
  data: Pick<CrossWorkspaceOutline, "warnings">,
): void {
  for (const line of searchScopeWarningLines(data.warnings)) writeOutput(line);
}

/** prints why no workspace was searched, scope warnings first; false when at least one was */
export function writeUnsearchedWorkspaces(
  data: CrossWorkspaceOutline,
  fileKind: "definition" | "workflow",
  workspaceFiltered: boolean,
  extraFooter: readonly string[] = [],
): boolean {
  if (data.scanned.length > 0) return false;
  writeCrossWorkspaceWarnings(data);
  if (data.skipped.length === 0) {
    // a workspace: filter drops the workspaces it does not name before any scan
    if (workspaceFiltered) {
      if (explainsEmptyScope(data.warnings)) return true;
      writeOutput(
        yellow(`No registered workspace matches the workspace: filter`),
      );
      writeOutput(
        dim(
          "Run 'swamp workspace list' to see them, or 'swamp workspace import <path>' to register one.",
        ),
      );
      return true;
    }
    writeOutput(yellow(`No workspace is registered`));
    writeOutput(
      dim(
        "Register an existing repo with 'swamp workspace import <path>', or make one with 'swamp workspace create <name>'.",
      ),
    );
    return true;
  }
  writeOutput(yellow(`No workspace could be searched`));
  for (const line of crossWorkspaceSearchFooter(data, fileKind)) {
    writeOutput(line);
  }
  for (const line of extraFooter) writeOutput(line);
  return true;
}

export interface CrossWorkspacePlainRow {
  readonly workspace: { readonly name: string };
  readonly trusted: boolean;
  readonly name: string;
  readonly tags: Readonly<Record<string, string>>;
}

export interface CrossWorkspacePlainListOptions<T> {
  detail: (item: T) => string;
  itemLabel: string;
  fileKind: "definition" | "workflow";
  workspaceFiltered: boolean;
  /** lines a search adds after the shared skip footer */
  extraFooter?: readonly string[];
}

/** one line per result so the list survives grep; rows arrive sorted by workspace */
export function writeCrossWorkspacePlainList<T extends CrossWorkspacePlainRow>(
  data: CrossWorkspaceOutline & { readonly results: readonly T[] },
  options: CrossWorkspacePlainListOptions<T>,
): void {
  const extraFooter = options.extraFooter ?? [];
  if (
    writeUnsearchedWorkspaces(
      data,
      options.fileKind,
      options.workspaceFiltered,
      extraFooter,
    )
  ) {
    return;
  }
  writeCrossWorkspaceWarnings(data);
  if (data.results.length === 0) {
    writeOutput(yellow(`No matching ${options.itemLabel} found`));
  } else {
    const rows = data.results.map((item) => ({
      name: esc(item.name),
      detail: `(${options.detail(item)})`,
      workspace: esc(item.workspace.name),
      untrusted: item.trusted ? "" : " (untrusted)",
      tags: formatTags(item.tags),
    }));
    const width = (cell: (row: typeof rows[number]) => string) =>
      rows.reduce((w, row) => Math.max(w, cell(row).length), 0);
    const nameWidth = width((r) => r.name);
    const detailWidth = width((r) => r.detail);
    const workspaceWidth = width((r) => r.workspace + r.untrusted);
    const pad = (text: string, w: number) => " ".repeat(w - text.length);
    // the workspace is never cut here, unlike the picker, so grep can match it
    writeOutput(
      rows.map((r) =>
        `${r.name}${pad(r.name, nameWidth)}  ${dim(r.detail)}${
          pad(r.detail, detailWidth)
        }  ${dim(r.workspace)}${r.untrusted ? yellow(r.untrusted) : ""}${
          pad(r.workspace + r.untrusted, workspaceWidth)
        }  ${r.tags ? dim(r.tags) : ""}`.trimEnd()
      ).join("\n"),
    );
    writeOutput("");
    writeOutput(dim(`${options.itemLabel}: ${data.results.length}`));
  }
  for (const line of crossWorkspaceSearchFooter(data, options.fileKind)) {
    writeOutput(line);
  }
  for (const line of extraFooter) writeOutput(line);
}

class PlainCrossWorkspaceSearchRenderer
  implements CrossWorkspaceSearchRenderer {
  constructor(private readonly surface: CommandSurface) {}

  selectedItem(): CrossWorkspaceBehaviorResult | undefined {
    return undefined;
  }

  handlers(): EventHandlers<CrossWorkspaceSearchEvent> {
    return {
      workspace_scanned: () => {},
      workspace_skipped: () => {},
      completed: (e) => {
        writeCrossWorkspacePlainList(e.data, {
          detail: (item) => esc(item.type),
          itemLabel: modelSearchPickerLabels(this.surface).itemLabel,
          fileKind: "definition",
          workspaceFiltered:
            parseBehaviorQuery(e.data.query).workspaces.length > 0,
        });
      },
      error: (e) => {
        throw carryModelWording(
          e.error,
          new UserError(e.error.message, e.error.code),
        );
      },
    };
  }
}

class JsonCrossWorkspaceSearchRenderer implements CrossWorkspaceSearchRenderer {
  constructor(
    private readonly builtInTypeDetail: BuiltInTypeDetailFetcher | undefined,
  ) {}

  selectedItem(): CrossWorkspaceBehaviorResult | undefined {
    return undefined;
  }

  handlers(): EventHandlers<CrossWorkspaceSearchEvent> {
    return {
      workspace_scanned: () => {},
      workspace_skipped: () => {},
      completed: (e) => {
        console.log(
          JSON.stringify(
            crossWorkspaceSearchJson(e.data, this.builtInTypeDetail),
            null,
            2,
          ),
        );
      },
      error: (e) => {
        throw carryModelWording(
          e.error,
          new UserError(e.error.message, e.error.code),
        );
      },
    };
  }
}

class InkCrossWorkspaceSearchRenderer implements CrossWorkspaceSearchRenderer {
  private _selected: CrossWorkspaceBehaviorResult | undefined;

  constructor(
    private readonly builtInTypeDetail: BuiltInTypeDetailFetcher | undefined,
    private readonly surface: CommandSurface,
    private readonly pickerQuery: string | undefined,
  ) {}

  selectedItem(): CrossWorkspaceBehaviorResult | undefined {
    return this._selected;
  }

  handlers(): EventHandlers<CrossWorkspaceSearchEvent> {
    return {
      workspace_scanned: () => {},
      workspace_skipped: () => {},
      completed: async (e) => {
        const labels = modelSearchPickerLabels(this.surface);
        // picker mode sends an empty query, so no workspace: filter applies here
        if (writeUnsearchedWorkspaces(e.data, "definition", false)) return;
        const rowOptions = crossWorkspaceRowOptions(e.data.results);
        const builtInTypeDetail = this.builtInTypeDetail;
        const preview = sectionedPreview<CrossWorkspaceBehaviorResult>(
          (item, width) =>
            crossWorkspacePreviewSections(item, builtInTypeDetail, width),
        );
        const result = await renderInteractivePicker<
          CrossWorkspaceBehaviorResult,
          undefined
        >(
          [...e.data.results],
          this.pickerQuery ?? e.data.query,
          crossWorkspacePickerLabel,
          (item) => renderCrossWorkspaceResultLine(item, rowOptions),
          preview.renderPreview,
          (item) =>
            renderCrossWorkspaceScrollback(item, this.builtInTypeDetail),
          labels.itemLabel,
          {
            renderPreviewHeader: preview.renderPreviewHeader,
            previewLineCount: preview.previewLineCount,
            previewKeyFn: crossWorkspaceResultKey,
            commandName: labels.commandName,
            match: matchCrossWorkspacePickerItems,
            legend: rowOptions.trustColumn ? UNTRUSTED_LEGEND : undefined,
          },
        );
        if (result) this._selected = result.item;
        writeCrossWorkspaceWarnings(e.data);
        for (const line of crossWorkspaceSearchFooter(e.data)) {
          writeOutput(line);
        }
      },
      error: (e) => {
        throw carryModelWording(
          e.error,
          new UserError(e.error.message, e.error.code),
        );
      },
    };
  }
}

export function createCrossWorkspaceSearchRenderer(
  mode: OutputMode,
  fetchers: CrossWorkspaceSearchFetchers = {},
  surface: CommandSurface = DEFAULT_COMMAND_SURFACE,
  options: ModelSearchRendererOptions = {},
): CrossWorkspaceSearchRenderer {
  switch (mode) {
    case "json":
      return new JsonCrossWorkspaceSearchRenderer(fetchers.builtInTypeDetail);
    case "log":
      if (options.interactive === false) {
        return new PlainCrossWorkspaceSearchRenderer(surface);
      }
      return new InkCrossWorkspaceSearchRenderer(
        fetchers.builtInTypeDetail,
        surface,
        options.pickerQuery,
      );
  }
}

export type { PickerResult };

/** what to try when a repo has nothing to list yet */
export function noneYetLines(itemLabel: string): string[] {
  return [
    yellow(`No ${itemLabel} in this repo yet.`),
    dim(
      "Run `swamp start` and tell your agent what you want automated; it builds them here.",
    ),
  ];
}
