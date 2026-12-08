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
import type {
  DatastoreTypeSearchData,
  DatastoreTypeSearchEvent,
  DatastoreTypeSearchItem,
} from "../../libswamp/datastores/type_search.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import type {
  SearchRenderer,
  SearchRendererOptions,
} from "./search_renderer.ts";
import { createSearchListRenderer } from "./search_result_list.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";
import { renderInteractivePicker } from "./components/search_picker.tsx";
import {
  escapeControlCharacters,
  escapeControlCharactersInText,
} from "../../domain/control_characters.ts";

function filterDatastoreTypes(
  types: DatastoreTypeSearchItem[],
  query: string,
): DatastoreTypeSearchItem[] {
  if (!query) return types;
  const lowerQuery = query.toLowerCase();
  return types.filter(
    (t) =>
      t.type.toLowerCase().includes(lowerQuery) ||
      t.name.toLowerCase().includes(lowerQuery) ||
      t.description.toLowerCase().includes(lowerQuery),
  );
}

export type DatastoreTypeSearchRenderer = SearchRenderer<
  DatastoreTypeSearchEvent,
  DatastoreTypeSearchItem
>;

class JsonDatastoreTypeSearchRenderer implements DatastoreTypeSearchRenderer {
  private _selected: DatastoreTypeSearchItem | undefined;

  selectedItem(): DatastoreTypeSearchItem | undefined {
    return this._selected;
  }

  handlers(): EventHandlers<DatastoreTypeSearchEvent> {
    return {
      resolving: () => {},
      completed: (e) => {
        const filtered = filterDatastoreTypes(e.data.results, e.data.query);
        const output: DatastoreTypeSearchData = {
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

class InkDatastoreTypeSearchRenderer implements DatastoreTypeSearchRenderer {
  private _selected: DatastoreTypeSearchItem | undefined;

  selectedItem(): DatastoreTypeSearchItem | undefined {
    return this._selected;
  }

  handlers(): EventHandlers<DatastoreTypeSearchEvent> {
    return {
      resolving: () => {},
      completed: async (e) => {
        const result = await renderInteractivePicker<DatastoreTypeSearchItem>(
          e.data.results,
          e.data.query,
          (item) => `${item.type} ${item.name} ${item.description}`,
          renderDatastoreTypeResultLine,
          renderDatastoreTypePreview,
          renderDatastoreTypeScrollback,
          "datastore types",
          {
            previewKeyFn: (item) => item.type,
          },
        );
        if (result) {
          this._selected = result.item;
        }
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

export function createDatastoreTypeSearchRenderer(
  mode: OutputMode,
  options: SearchRendererOptions = {},
): DatastoreTypeSearchRenderer {
  switch (mode) {
    case "json":
      return new JsonDatastoreTypeSearchRenderer();
    case "log":
      if (options.interactive === false) {
        return createSearchListRenderer<
          DatastoreTypeSearchEvent,
          DatastoreTypeSearchItem
        >({
          itemLabel: "datastore types",
          items: (e) => filterDatastoreTypes(e.data.results, e.data.query),
          renderEntry: (item) => renderDatastoreTypeScrollback(item, undefined),
          toError: (error) => new UserError(error.message),
        });
      }
      return new InkDatastoreTypeSearchRenderer();
  }
}

// extension-authored type metadata
function escapedItem(item: DatastoreTypeSearchItem): DatastoreTypeSearchItem {
  return {
    ...item,
    type: escapeControlCharacters(item.type),
    name: escapeControlCharacters(item.name),
    description: escapeControlCharacters(item.description),
  };
}

function renderDatastoreTypeResultLine(
  rawItem: DatastoreTypeSearchItem,
): React.ReactElement {
  const item = escapedItem(rawItem);
  return (
    <Text>
      {item.type} <Text dimColor>- {item.name}</Text>
    </Text>
  );
}

function renderDatastoreTypePreview(
  rawItem: DatastoreTypeSearchItem,
  _detail: DatastoreTypeSearchItem | undefined,
  width: number,
  _height: number,
): React.ReactElement {
  const item = escapedItem(rawItem);
  const innerWidth = Math.max(10, width - 1);
  return (
    <Box flexDirection="column" marginLeft={1} width={innerWidth}>
      <Text bold wrap="truncate-end">{item.type}</Text>
      <Text dimColor wrap="truncate-end">name: {item.name}</Text>
      <Text dimColor wrap="truncate-end">{item.description}</Text>
    </Box>
  );
}

export function renderDatastoreTypeScrollback(
  rawItem: DatastoreTypeSearchItem,
  _detail: DatastoreTypeSearchItem | undefined,
): string {
  const item = escapedItem(rawItem);
  return `${item.type} - ${item.name}\n${
    escapeControlCharactersInText(rawItem.description)
  }`;
}
