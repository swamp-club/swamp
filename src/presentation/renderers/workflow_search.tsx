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
import { Box, Text } from "ink";
import { Fzf, type FzfResultItem } from "fzf";
import type { EventHandlers } from "../../libswamp/stream.ts";
import {
  filterWorkflowSearchItems as filterWorkflows,
  type WorkflowSearchData,
  type WorkflowSearchEvent,
  type WorkflowSearchItem,
} from "../../libswamp/workflows/search.ts";
import type {
  SearchRenderer,
  SearchRendererOptions,
} from "./search_renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";
import {
  escapeControlCharacters as esc,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";
import { renderInteractivePicker } from "./components/search_picker.tsx";
import { renderMarkdownToTerminal } from "../markdown_renderer.ts";
import { createSearchListRenderer } from "./search_result_list.ts";
import {
  parseWorkflowQuery,
  printWorkflowQuery,
} from "../../domain/workflows/workflow_query.ts";
import { matchWorkflow } from "../../domain/workflows/workflow_match.ts";
import type { WorkflowReferences } from "../../domain/workflows/workflow_summary.ts";
import type {
  CrossWorkspaceWorkflowResult,
  CrossWorkspaceWorkflowScanned,
  CrossWorkspaceWorkflowSearchData,
  CrossWorkspaceWorkflowSearchEvent,
} from "../../libswamp/workspace/cross_workspace_workflow_search.ts";
import type { UnsearchedWorkflowFolder } from "../../domain/workflows/workspace_workflow_source.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import { dim, yellow } from "@std/fmt/colors";
import {
  crossWorkspaceSearchFooter,
  UNTRUSTED_MARKER,
} from "./model_search.tsx";

export interface WorkflowPreviewDetail {
  yaml: string;
  name: string;
}

export type WorkflowPreviewFetcher = (
  item: WorkflowSearchItem,
) => Promise<WorkflowPreviewDetail>;

export interface WorkflowSearchRendererResult {
  item: WorkflowSearchItem;
  action?: string;
}

export interface WorkflowSearchRenderer
  extends SearchRenderer<WorkflowSearchEvent, WorkflowSearchItem> {
  selectedAction(): string | undefined;
}

const FzfOf = Fzf as unknown as new <T>(
  items: readonly T[],
  options: { selector: (item: T) => string },
) => { find(query: string): FzfResultItem<T>[] };

const INDENT_2 = "  ";
const DYNAMIC_REFERENCES_NOTE = "uses references decided at run time";

function workflowPickerLabel(item: WorkflowSearchItem): string {
  return `${item.name} ${item.id} ${item.description ?? ""}`;
}

// fuzzy matches follow word matches so a dropped letter still finds its workflow
export function matchWorkflowPickerItems(
  items: readonly WorkflowSearchItem[],
  queryText: string,
): WorkflowSearchItem[] {
  const query = parseWorkflowQuery(queryText);
  const candidates = filterWorkflows(
    items,
    printWorkflowQuery({ ...query, terms: [] }),
  );
  if (query.terms.length === 0) return candidates;
  const words = filterWorkflows(candidates, queryText);
  const matched = new Set(words);
  const fuzzy = new FzfOf(
    candidates.filter((item) => !matched.has(item)),
    { selector: workflowPickerLabel },
  ).find(query.terms.join(" ")).map((r) => r.item);
  return [...words, ...fuzzy];
}

function formatUses(item: { references?: WorkflowReferences }): string {
  const refs = item.references;
  if (!refs) return "";
  return [...refs.definitions, ...refs.types, ...refs.workflows].map(esc)
    .join(", ");
}

function formatTags(tags: Readonly<Record<string, string>> | undefined) {
  return Object.entries(tags ?? {}).map(([k, v]) => `${esc(k)}=${esc(v)}`)
    .join(", ");
}

class JsonWorkflowSearchRenderer implements WorkflowSearchRenderer {
  private _selected: WorkflowSearchItem | undefined;

  selectedItem(): WorkflowSearchItem | undefined {
    return this._selected;
  }

  selectedAction(): string | undefined {
    return undefined;
  }

  handlers(): EventHandlers<WorkflowSearchEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        const filtered = filterWorkflows(e.data.results, e.data.query);
        const output: WorkflowSearchData = {
          query: e.data.query,
          results: filtered,
        };
        console.log(JSON.stringify(output, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

class InkWorkflowSearchRenderer implements WorkflowSearchRenderer {
  private _selected: WorkflowSearchItem | undefined;
  private _action: string | undefined;
  private readonly fetchPreview: WorkflowPreviewFetcher | undefined;

  constructor(fetchPreview?: WorkflowPreviewFetcher) {
    this.fetchPreview = fetchPreview;
  }

  selectedItem(): WorkflowSearchItem | undefined {
    return this._selected;
  }

  selectedAction(): string | undefined {
    return this._action;
  }

  handlers(): EventHandlers<WorkflowSearchEvent> {
    return {
      resolving: () => {},
      completed: async (e) => {
        const result = await renderInteractivePicker<
          WorkflowSearchItem,
          WorkflowPreviewDetail
        >(
          e.data.results,
          e.data.query,
          workflowPickerLabel,
          renderWorkflowResultLine,
          renderWorkflowPreview,
          renderWorkflowScrollback,
          "workflows",
          {
            fetchPreview: this.fetchPreview,
            previewKeyFn: (item) => item.id,
            match: matchWorkflowPickerItems,
            actions: [
              { key: "r", label: "Run", action: "run" },
            ],
          },
        );
        if (result) {
          this._selected = result.item;
          this._action = result.action;
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createWorkflowSearchRenderer(
  mode: OutputMode,
  fetchPreview?: WorkflowPreviewFetcher,
  options: SearchRendererOptions = {},
): WorkflowSearchRenderer {
  switch (mode) {
    case "json":
      return new JsonWorkflowSearchRenderer();
    case "log":
      if (options.interactive === false) {
        return {
          ...createSearchListRenderer<WorkflowSearchEvent, WorkflowSearchItem>(
            {
              itemLabel: "workflows",
              items: (e) => filterWorkflows(e.data.results, e.data.query),
              renderEntry: (item) => renderWorkflowScrollback(item, undefined),
              toError: (error) => new UserError(error.message),
            },
          ),
          selectedAction: () => undefined,
        };
      }
      return new InkWorkflowSearchRenderer(fetchPreview);
  }
}

function renderWorkflowResultLine(
  item: WorkflowSearchItem,
): React.ReactElement {
  const desc = item.description ? ` ${esc(item.description)}` : "";
  return (
    <Text>
      {`${esc(item.name)} `}
      <Text dimColor>{`(${item.jobCount} jobs)${desc}`}</Text>
    </Text>
  );
}

function renderWorkflowPreview(
  item: WorkflowSearchItem,
  detail: WorkflowPreviewDetail | undefined,
  width: number,
  _height: number,
): React.ReactElement {
  const innerWidth = Math.max(10, width - 1);
  if (!detail) {
    const lines: React.ReactElement[] = [
      <Text key="name" bold wrap="truncate-end">{esc(item.name)}</Text>,
    ];
    if (item.description) {
      lines.push(
        <Text key="desc" wrap="truncate-end">{esc(item.description)}</Text>,
      );
    }
    lines.push(
      <Text key="jobs" dimColor wrap="truncate-end">
        {`${item.jobCount} jobs`}
      </Text>,
    );
    const tags = formatTags(item.tags);
    if (tags) {
      lines.push(
        <Text key="tags" dimColor wrap="truncate-end">{`tags: ${tags}`}</Text>,
      );
    }
    const uses = formatUses(item);
    if (uses) {
      lines.push(
        <Text key="uses" dimColor wrap="truncate-end">{`uses: ${uses}`}</Text>,
      );
    }
    if (item.dynamicReferences) {
      lines.push(
        <Text key="dynamic" dimColor wrap="truncate-end">
          {DYNAMIC_REFERENCES_NOTE}
        </Text>,
      );
    }
    return (
      <Box flexDirection="column" marginLeft={1} width={innerWidth}>
        {lines}
      </Box>
    );
  }

  const lines: React.ReactElement[] = [
    <Text key="name" bold wrap="truncate-end">{esc(detail.name)}</Text>,
    <Text key="spacer" />,
  ];
  const yamlLines = escapeControlCharactersInText(detail.yaml).split("\n");
  for (let i = 0; i < yamlLines.length; i++) {
    lines.push(
      <Text key={`y-${i}`} wrap="truncate-end">{yamlLines[i]}</Text>,
    );
  }
  return (
    <Box flexDirection="column" marginLeft={1} width={innerWidth}>
      {lines}
    </Box>
  );
}

function renderWorkflowScrollback(
  item: WorkflowSearchItem,
  detail: WorkflowPreviewDetail | undefined,
): string {
  if (!detail) {
    const lines = [`${esc(item.name)} (${item.jobCount} jobs)`];
    const tags = formatTags(item.tags);
    if (tags) lines.push(`${INDENT_2}tags: ${tags}`);
    const uses = formatUses(item);
    if (uses) lines.push(`${INDENT_2}uses: ${uses}`);
    if (item.dynamicReferences) {
      lines.push(`${INDENT_2}${DYNAMIC_REFERENCES_NOTE}`);
    }
    return lines.join("\n");
  }

  return renderMarkdownToTerminal(
    `**${detail.name}**\n\n\`\`\`yaml\n${detail.yaml}\n\`\`\``,
  );
}

export type CrossWorkspaceWorkflowSearchRenderer = SearchRenderer<
  CrossWorkspaceWorkflowSearchEvent,
  CrossWorkspaceWorkflowResult
>;

// two checkouts of one repo share workflow ids
function crossWorkspaceResultKey(item: CrossWorkspaceWorkflowResult): string {
  return `${item.workspace.name}\u0000${item.id}`;
}

function crossWorkspacePickerLabel(item: CrossWorkspaceWorkflowResult): string {
  return `${item.workspace.name} ${item.name} ${item.id} ${
    item.description ?? ""
  }`;
}

/**
 * Word matches keep the results' workspace grouping; fuzzy matches follow,
 * and filters hold for both.
 */
export function matchCrossWorkspaceWorkflowPickerItems(
  items: readonly CrossWorkspaceWorkflowResult[],
  queryText: string,
): CrossWorkspaceWorkflowResult[] {
  const query = parseWorkflowQuery(queryText);
  const filtersOnly = { ...query, terms: [] };
  const candidates = items.filter((item) => matchWorkflow(filtersOnly, item));
  if (query.terms.length === 0) return candidates;
  const words = candidates.filter((item) => matchWorkflow(query, item));
  const matched = new Set(words);
  const fuzzy = new FzfOf(
    candidates.filter((item) => !matched.has(item)),
    { selector: crossWorkspacePickerLabel },
  ).find(query.terms.join(" ")).map((r) => r.item);
  return [...words, ...fuzzy];
}

export function crossWorkspaceWorkflowSearchJson(
  data: CrossWorkspaceWorkflowSearchData,
): Record<string, unknown> {
  return {
    query: data.query,
    results: data.results.map((r) => ({
      workspace: r.workspace.name,
      folder: r.workspace.folder,
      trusted: r.trusted,
      id: r.id,
      name: r.name,
      ...(r.description !== undefined ? { description: r.description } : {}),
      tags: Object.fromEntries(Object.entries(r.tags)),
      jobCount: r.jobCount,
      stepCount: r.stepCount,
      references: {
        definitions: [...r.references.definitions],
        types: [...r.references.types],
        workflows: [...r.references.workflows],
      },
      dynamicReferences: r.dynamicReferences,
    })),
    scanned: data.scanned.map((s) => ({
      workspace: s.workspace,
      brokenFiles: s.brokenFiles,
      matched: s.matched,
      ...(s.unsearched !== undefined
        ? { unsearched: s.unsearched.map(unsearchedJson) }
        : {}),
    })),
    skipped: data.skipped.map((s) => ({
      workspace: s.workspace,
      reason: s.reason,
      ...(s.limit !== undefined
        ? { limit: { name: s.limit.name, value: s.limit.value } }
        : {}),
    })),
  };
}

function unsearchedJson(folder: UnsearchedWorkflowFolder) {
  if (folder.kind !== "workflows_dir") return { kind: folder.kind };
  return {
    kind: folder.kind,
    folder: folder.folder,
    reason: folder.reason,
    ...(folder.reason === "too_large"
      ? { limit: { name: folder.limit.name, value: folder.limit.value } }
      : {}),
  };
}

function unsearchedText(folder: UnsearchedWorkflowFolder): string {
  switch (folder.kind) {
    case "extension_sources":
      return "workflows from extension sources";
    case "pulled_extensions":
      return "workflows from pulled extensions";
    case "workflows_dir":
      switch (folder.reason) {
        case "outside_workspace":
          return `${esc(folder.folder)} (outside the workspace)`;
        case "unreadable":
          return `${esc(folder.folder)} (could not be read)`;
        case "too_large":
          return `${
            esc(folder.folder)
          } (over the ${folder.limit.name} scan limit of ${folder.limit.value})`;
      }
  }
}

/** workspaces searched only in part, which the shared footer cannot name */
export function crossWorkspaceUnsearchedFooter(
  scanned: readonly CrossWorkspaceWorkflowScanned[],
): string[] {
  const partial = scanned.filter((s) => s.unsearched !== undefined);
  if (partial.length === 0) return [];
  const lines = [yellow("Not searched:")];
  for (const s of partial) {
    const what = (s.unsearched ?? []).map(unsearchedText).join(", ");
    lines.push(`${INDENT_2}${esc(s.workspace)}: ${what}`);
  }
  return lines;
}

function countsText(item: CrossWorkspaceWorkflowResult): string {
  const plural = (n: number, word: string) =>
    `${n} ${word}${n === 1 ? "" : "s"}`;
  return `${plural(item.jobCount, "job")}, ${plural(item.stepCount, "step")}`;
}

export function renderCrossWorkspaceWorkflowResultLine(
  item: CrossWorkspaceWorkflowResult,
  workspaceWidth: number,
  trustColumn = false,
): React.ReactElement {
  // the picker truncates rows at the end, so the marker sits before the name
  const markerCell = !item.trusted
    ? <Text color="yellow">{`${UNTRUSTED_MARKER} `}</Text>
    : trustColumn
    ? " ".repeat(UNTRUSTED_MARKER.length + 1)
    : null;
  return (
    <Text>
      <Text dimColor>{esc(item.workspace.name).padEnd(workspaceWidth)}</Text>
      {" "}
      {markerCell}
      {esc(item.name)} <Text dimColor>({countsText(item)})</Text>
    </Text>
  );
}

export function renderCrossWorkspaceWorkflowPreview(
  item: CrossWorkspaceWorkflowResult,
  width: number,
): React.ReactElement {
  const innerWidth = Math.max(10, width - 1);
  const tags = formatTags(item.tags);
  const uses = formatUses(item);
  return (
    <Box flexDirection="column" marginLeft={1} width={innerWidth}>
      <Text bold wrap="truncate-end">{esc(item.name)}</Text>
      <Text dimColor wrap="truncate-end">
        workspace: {esc(item.workspace.name)}
        {item.trusted ? "" : " (untrusted)"}
      </Text>
      <Text dimColor wrap="truncate-end">
        folder: {esc(item.workspace.folder)}
      </Text>
      <Text dimColor wrap="truncate-end">{countsText(item)}</Text>
      {item.description !== undefined
        ? <Text wrap="wrap">{esc(item.description)}</Text>
        : null}
      {tags ? <Text dimColor wrap="truncate-end">tags: {tags}</Text> : null}
      {uses ? <Text dimColor wrap="truncate-end">uses: {uses}</Text> : null}
      {item.dynamicReferences
        ? (
          <Text dimColor wrap="truncate-end">
            {DYNAMIC_REFERENCES_NOTE}
          </Text>
        )
        : null}
    </Box>
  );
}

export function renderCrossWorkspaceWorkflowScrollback(
  item: CrossWorkspaceWorkflowResult,
): string {
  const lines = [
    `${esc(item.name)} (${countsText(item)})`,
    `${INDENT_2}id: ${esc(item.id)}`,
    `${INDENT_2}workspace: ${esc(item.workspace.name)}${
      item.trusted ? "" : " (untrusted)"
    }`,
    `${INDENT_2}folder: ${esc(item.workspace.folder)}`,
  ];
  if (item.description !== undefined) {
    lines.push(`${INDENT_2}${esc(item.description)}`);
  }
  const tags = formatTags(item.tags);
  if (tags) lines.push(`${INDENT_2}tags: ${tags}`);
  const uses = formatUses(item);
  if (uses) lines.push(`${INDENT_2}uses: ${uses}`);
  if (item.dynamicReferences) {
    lines.push(`${INDENT_2}${DYNAMIC_REFERENCES_NOTE}`);
  }
  return lines.join("\n");
}

class JsonCrossWorkspaceWorkflowSearchRenderer
  implements CrossWorkspaceWorkflowSearchRenderer {
  selectedItem(): CrossWorkspaceWorkflowResult | undefined {
    return undefined;
  }

  handlers(): EventHandlers<CrossWorkspaceWorkflowSearchEvent> {
    return {
      workspace_scanned: () => {},
      workspace_skipped: () => {},
      completed: (e) => {
        console.log(
          JSON.stringify(crossWorkspaceWorkflowSearchJson(e.data), null, 2),
        );
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

// no run action: a workflow runs in its own repo, never from another's search
class InkCrossWorkspaceWorkflowSearchRenderer
  implements CrossWorkspaceWorkflowSearchRenderer {
  private _selected: CrossWorkspaceWorkflowResult | undefined;

  constructor(private readonly pickerQuery: string | undefined) {}

  selectedItem(): CrossWorkspaceWorkflowResult | undefined {
    return this._selected;
  }

  handlers(): EventHandlers<CrossWorkspaceWorkflowSearchEvent> {
    return {
      workspace_scanned: () => {},
      workspace_skipped: () => {},
      completed: async (e) => {
        const workspaceWidth = e.data.results.reduce(
          (width, r) => Math.max(width, esc(r.workspace.name).length),
          0,
        );
        // picker mode sends an empty query, so the workspace: filter drops
        // nothing and only an empty registry gets here
        if (e.data.scanned.length === 0 && e.data.skipped.length === 0) {
          writeOutput(yellow(`No workspace is registered`));
          writeOutput(
            dim(
              "Register an existing repo with 'swamp workspace import <path>', or make one with 'swamp workspace create <name>'.",
            ),
          );
          return;
        }
        if (e.data.scanned.length === 0) {
          writeOutput(yellow(`No workspace could be searched`));
          for (const line of crossWorkspaceSearchFooter(e.data, "workflow")) {
            writeOutput(line);
          }
          for (const line of crossWorkspaceUnsearchedFooter(e.data.scanned)) {
            writeOutput(line);
          }
          return;
        }
        const trustColumn = e.data.results.some((r) => !r.trusted);
        const result = await renderInteractivePicker<
          CrossWorkspaceWorkflowResult,
          undefined
        >(
          [...e.data.results],
          this.pickerQuery ?? e.data.query,
          crossWorkspacePickerLabel,
          (item) =>
            renderCrossWorkspaceWorkflowResultLine(
              item,
              workspaceWidth,
              trustColumn,
            ),
          (item, _detail, width) =>
            renderCrossWorkspaceWorkflowPreview(item, width),
          (item) => renderCrossWorkspaceWorkflowScrollback(item),
          "workflows",
          {
            previewKeyFn: crossWorkspaceResultKey,
            commandName: "workflow search",
            match: matchCrossWorkspaceWorkflowPickerItems,
          },
        );
        if (result) this._selected = result.item;
        for (const line of crossWorkspaceSearchFooter(e.data, "workflow")) {
          writeOutput(line);
        }
        for (const line of crossWorkspaceUnsearchedFooter(e.data.scanned)) {
          writeOutput(line);
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createCrossWorkspaceWorkflowSearchRenderer(
  mode: OutputMode,
  options: { pickerQuery?: string } = {},
): CrossWorkspaceWorkflowSearchRenderer {
  switch (mode) {
    case "json":
      return new JsonCrossWorkspaceWorkflowSearchRenderer();
    case "log":
      return new InkCrossWorkspaceWorkflowSearchRenderer(options.pickerQuery);
  }
}
