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

function formatUses(item: WorkflowSearchItem): string {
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
