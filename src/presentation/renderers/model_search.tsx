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
import type { ModelGetData } from "../../libswamp/models/get.ts";
import type { ModelTypeDetail } from "../../libswamp/models/type_detail.ts";
import {
  filterModelSearchItems,
  type ModelSearchEvent,
  type ModelSearchItem,
} from "../../libswamp/models/search.ts";
import type {
  SearchRenderer,
  SearchRendererOptions,
} from "./search_renderer.ts";
import { createSearchListRenderer } from "./search_result_list.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";
import { escapeControlCharacters as esc } from "../../domain/control_characters.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import {
  parseBehaviorQuery,
  printBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import {
  type PickerResult,
  renderInteractivePicker,
} from "./components/search_picker.tsx";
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
}

const FzfOf = Fzf as unknown as new <T>(
  items: readonly T[],
  options: { selector: (item: T) => string },
) => { find(query: string): FzfResultItem<T>[] };

function modelPickerLabel(item: ModelSearchItem): string {
  return `${item.name} ${item.type} ${item.id}`;
}

/**
 * The picker's match: filters always hold, word matches come first, then fuzzy
 * matches over name, type and id, so a typo still finds its behavior.
 */
export function matchModelPickerItems(
  items: readonly ModelSearchItem[],
  queryText: string,
): ModelSearchItem[] {
  const query = parseBehaviorQuery(queryText);
  const candidates = filterModelSearchItems(
    items,
    printBehaviorQuery({ ...query, terms: [] }),
  );
  if (query.terms.length === 0) return candidates;
  const words = filterModelSearchItems(candidates, queryText);
  const matched = new Set(words);
  const fuzzy = new FzfOf(
    candidates.filter((item) => !matched.has(item)),
    { selector: modelPickerLabel },
  ).find(query.terms.join(" ")).map((r) => r.item);
  return [...words, ...fuzzy];
}

class JsonModelSearchRenderer implements ModelSearchRenderer {
  private _selected: ModelSearchItem | undefined;
  private readonly fetchTypeDetail: ModelTypeDetailFetcher | undefined;

  constructor(fetchTypeDetail?: ModelTypeDetailFetcher) {
    this.fetchTypeDetail = fetchTypeDetail;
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
            JSON.stringify({ query: e.data.query, results: filtered }, null, 2),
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
          JSON.stringify({ query: e.data.query, results }, null, 2),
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

  constructor(
    fetchPreview: ModelPreviewFetcher | undefined,
    surface: CommandSurface,
    pickerQuery: string | undefined,
  ) {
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
            fetchPreview: this.fetchPreview,
            previewKeyFn: (item) => item.id,
            commandName: labels.commandName,
            match: matchModelPickerItems,
          },
        );
        if (result) {
          this._selected = result.item;
        }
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
      return new JsonModelSearchRenderer(fetchers.typeDetail);
    case "log":
      if (options.interactive === false) {
        return createSearchListRenderer<ModelSearchEvent, ModelSearchItem>({
          itemLabel: modelSearchPickerLabels(surface).itemLabel,
          items: (e) => filterModelSearchItems(e.data.results, e.data.query),
          renderEntry: (item) => renderModelScrollback(item, undefined),
          toError: (error) =>
            carryModelWording(error, new UserError(error.message)),
        });
      }
      return new InkModelSearchRenderer(
        fetchers.preview,
        surface,
        options.pickerQuery,
      );
  }
}

function renderModelResultLine(item: ModelSearchItem): React.ReactElement {
  return (
    <Text>
      {esc(item.name)} <Text dimColor>({esc(item.type)})</Text>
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
    return `${esc(item.name)} (${esc(item.type)})`;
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

export type { PickerResult };
