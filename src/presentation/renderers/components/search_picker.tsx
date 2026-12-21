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
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import { writeOutput } from "../../../infrastructure/logging/logger.ts";
import { Fzf, type FzfResultItem } from "fzf";
import { runInkPrompt } from "../../output/ink_lifecycle.ts";
import { fitSimilarDivider, type PickerMatch } from "./picker_match.ts";

const CURSOR = "\u258F";
import {
  usePreviewFetch,
  usePreviewScroll,
  useScrollableList,
  useTerminalSize,
} from "./hooks/mod.ts";
import { computePickerLayout } from "./picker_layout.ts";
import type { ActionDef } from "./help_bar.tsx";
import { HelpBar } from "./help_bar.tsx";
import { ResultsList } from "./results_list.tsx";
import { previewHeaderRowCount, PreviewPane } from "./preview_pane.tsx";
import { BorderedSplitLayout, StackedLayout } from "./picker_borders.tsx";

/**
 * D is the richer detail the preview renders; without fetchPreview, D defaults
 * to T and detail is always undefined.
 */
export interface SearchPickerProps<T, D = T> {
  items: T[];
  initialQuery: string;
  selector: (item: T) => string;
  /** replaces the fuzzy match over `selector`; similar rows follow a divider */
  match?: (items: T[], query: string) => PickerMatch<T>;
  renderResultLine: (item: T) => React.ReactElement;
  renderPreview: (
    item: T,
    detail: D | undefined,
    width: number,
    height: number,
  ) => React.ReactElement;
  renderScrollback: (item: T, detail: D | undefined) => string;
  /** pinned rows (the element's children); `previewLineCount` excludes them */
  renderPreviewHeader?: (
    item: T,
    detail: D | undefined,
    width: number,
  ) => React.ReactElement;
  /**
   * How many rows the preview renders at `width`, the width `renderPreview`
   * is given. Sets how far the preview scrolls; without it the scrollback's
   * line count stands in, which undercounts a preview that wraps.
   */
  previewLineCount?: (item: T, detail: D | undefined, width: number) => number;
  fetchPreview?: (item: T) => Promise<D>;
  previewKeyFn?: (item: T) => unknown;
  itemLabel: string;
  commandName?: string;
  emptyHint?: (query: string) => React.ReactElement | undefined;
  actions?: ActionDef[];
  initialIndex?: number;
  legend?: string;
  onSelect: (item: T, scrollback: string, action?: string) => void;
  onCancel: () => void;
}

export function SearchPicker<T, D = T>(
  props: SearchPickerProps<T, D>,
): React.ReactElement {
  const {
    items,
    initialQuery,
    selector,
    match,
    renderResultLine,
    renderPreview,
    renderScrollback,
    renderPreviewHeader,
    previewLineCount,
    fetchPreview,
    previewKeyFn,
    itemLabel,
    commandName,
    emptyHint,
    actions,
    initialIndex,
    legend,
    onSelect,
    onCancel,
  } = props;
  const effectiveCommandName = commandName ?? `${itemLabel} search`;
  const { exit } = useApp();

  const [query, setQuery] = useState(initialQuery);
  const { width, height } = useTerminalSize();
  const layout = computePickerLayout(width, height);

  const fzf = useMemo(() => {
    const FzfCtor = Fzf as unknown as new (...args: unknown[]) => {
      find(query: string): FzfResultItem<T>[];
    };
    return new FzfCtor(items, { selector });
  }, [items, selector]);

  const { results, matchCount } = useMemo(() => {
    if (!match) {
      const rows = fzf.find(query).map((r) => r.item);
      return { results: rows, matchCount: rows.length };
    }
    const { matches, similar } = match(items, query);
    return { results: [...matches, ...similar], matchCount: matches.length };
  }, [fzf, match, items, query]);
  const similarCount = results.length - matchCount;
  const similarStart = similarCount > 0 ? matchCount : undefined;
  const countText = `${matchCount} / ${items.length}`;
  const similarText = similarCount > 0 ? ` (+${similarCount} similar)` : "";

  const { selectedIndex, setSelectedIndex, scrollOffset: listOffset } =
    useScrollableList(results, layout.resultsHeight, [query], initialIndex);
  const listWindow = fitSimilarDivider(
    listOffset,
    layout.resultsHeight,
    results.length,
    selectedIndex,
    similarStart,
  );
  const visibleResults = results.slice(listWindow.start, listWindow.end);
  const scrollMetrics = {
    hasMoreAbove: listWindow.start > 0,
    hasMoreBelow: listWindow.end < results.length,
    moreAboveCount: listWindow.start,
    moreBelowCount: results.length - listWindow.end,
  };

  const highlightedItem = results.length > 0 && selectedIndex < results.length
    ? results[selectedIndex]
    : undefined;

  const { detail } = usePreviewFetch(
    highlightedItem,
    fetchPreview,
    previewKeyFn,
  );

  // The preview's content height, so scrolling stops at its last row rather
  // than short of it or past it into empty space. Without a line count, the
  // scrollback text stands in for the preview content.
  const contentLines = useMemo(
    () => {
      if (!highlightedItem) return 0;
      return previewLineCount
        ? previewLineCount(highlightedItem, detail, layout.previewWidth)
        : renderScrollback(highlightedItem, detail).split("\n").length;
    },
    [
      highlightedItem,
      detail,
      renderScrollback,
      previewLineCount,
      layout.previewWidth,
    ],
  );
  const previewHeader = useMemo(
    () =>
      highlightedItem && renderPreviewHeader
        ? renderPreviewHeader(highlightedItem, detail, layout.previewWidth)
        : undefined,
    [highlightedItem, detail, renderPreviewHeader, layout.previewWidth],
  );
  // derived in this render with the header the pane draws, so a key handled
  // against this frame scrolls the body it shows
  const previewBodyHeight = layout.previewHeight -
    previewHeaderRowCount(previewHeader, layout.previewHeight);
  const previewContentHeight = Math.max(previewBodyHeight, contentLines);
  const { scrollOffset, scrollUp, scrollDown } = usePreviewScroll(
    previewContentHeight,
    previewBodyHeight,
    highlightedItem,
  );

  // The state this render draws. Ink re-binds the useInput handler in an
  // effect after the frame is written, so a key can reach the handler of an
  // earlier render; reading from here makes it act on what the frame shows.
  const latest = useRef({ results, selectedIndex, detail });
  latest.current = { results, selectedIndex, detail };

  const handleSelect = useCallback(
    (action?: string) => {
      const { results, selectedIndex, detail } = latest.current;
      if (results.length > 0 && selectedIndex < results.length) {
        const selected = results[selectedIndex];
        const scrollbackText = renderScrollback(selected, detail);
        exit();
        onSelect(selected, scrollbackText, action);
      }
    },
    [exit, onSelect, renderScrollback],
  );

  const handleCancel = useCallback(() => {
    exit();
    onCancel();
  }, [exit, onCancel]);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      handleCancel();
      return;
    }

    if (key.return) {
      handleSelect();
      return;
    }

    if (key.upArrow) {
      setSelectedIndex((i) => Math.max(0, i - 1));
      return;
    }

    if (key.downArrow) {
      setSelectedIndex((i) =>
        Math.min(latest.current.results.length - 1, i + 1)
      );
      return;
    }

    if (key.ctrl && input === "u") {
      scrollUp();
      return;
    }

    if (key.ctrl && input === "d") {
      scrollDown();
      return;
    }

    if (key.backspace || key.delete) {
      setQuery((q) => q.slice(0, -1));
      return;
    }

    // Action keys require Ctrl so they don't conflict with query input
    if (actions && input && key.ctrl && !key.meta) {
      const action = actions.find((a) => a.key === input);
      if (action) {
        handleSelect(action.action);
        return;
      }
    }

    if (input && !key.ctrl && !key.meta) {
      setQuery((q) => q + input);
    }
  });

  const hasPreview = layout.previewHeight > 0;

  const promptContent = (
    <Box justifyContent="space-between" width={width}>
      <Box>
        <Text color="cyan" bold>
          {">"}
          {" "}
        </Text>
        <Text>{query}</Text>
        <Text color="gray">{CURSOR}</Text>
      </Box>
      <Text dimColor>
        {countText}
        {similarText}
      </Text>
    </Box>
  );

  const resultsContent = results.length === 0
    ? (
      <Box flexDirection="column" paddingLeft={1}>
        <Text color="yellow">No matching {itemLabel} found</Text>
        {query && emptyHint?.(query)}
      </Box>
    )
    : (
      <ResultsList
        visibleItems={visibleResults}
        selectedIndex={selectedIndex}
        scrollMetrics={scrollMetrics}
        renderLine={renderResultLine}
        width={layout.resultsWidth}
        dividerAt={listWindow.dividerAt}
        similarStart={similarStart}
      />
    );

  const previewContent = hasPreview
    ? (
      <PreviewPane
        item={highlightedItem}
        detail={detail}
        width={layout.previewWidth}
        height={layout.previewHeight}
        scrollOffset={scrollOffset}
        header={previewHeader}
        renderPreview={renderPreview}
      />
    )
    : null;

  const helpContent = (
    <HelpBar hasPreview={hasPreview} actions={actions} legend={legend} />
  );

  if (layout.tier === "bordered-split") {
    return (
      <BorderedSplitLayout
        width={width}
        resultsWidth={layout.resultsWidth}
        previewWidth={layout.previewWidth}
        contentHeight={layout.resultsHeight}
        commandName={effectiveCommandName}
        promptContent={promptContent}
        resultsContent={resultsContent}
        previewContent={previewContent ?? <Box />}
        helpContent={helpContent}
      />
    );
  }

  if (layout.tier === "stacked") {
    return (
      <StackedLayout
        width={width}
        resultsHeight={layout.resultsHeight}
        previewHeight={layout.previewHeight}
        commandName={effectiveCommandName}
        promptContent={promptContent}
        resultsContent={resultsContent}
        previewContent={previewContent ?? <Box />}
        helpContent={helpContent}
      />
    );
  }

  if (layout.tier === "inline") {
    return (
      <Box flexDirection="column">
        {/* Search input */}
        <Box>
          <Text color="cyan" bold>
            Search:{" "}
          </Text>
          <Text>{query}</Text>
          <Text color="gray">{CURSOR}</Text>
        </Box>

        {/* Results count */}
        <Box marginTop={1}>
          <Text dimColor>
            {countText} {itemLabel}
            {similarText}
          </Text>
        </Box>

        {/* Results list with inline preview expansion */}
        <Box
          flexDirection="column"
          marginTop={1}
          width={width}
          overflow="hidden"
        >
          {resultsContent}
          {highlightedItem && previewContent && (
            <Box marginLeft={4} marginTop={1}>
              {previewContent}
            </Box>
          )}
        </Box>

        {/* Help text */}
        <Box marginTop={1}>{helpContent}</Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {/* Search input */}
      <Box>
        <Text color="cyan" bold>
          Search:{" "}
        </Text>
        <Text>{query}</Text>
        <Text color="gray">{CURSOR}</Text>
      </Box>

      {/* Results count */}
      <Box marginTop={1}>
        <Text dimColor>
          {countText} {itemLabel}
          {similarText}
        </Text>
      </Box>

      {/* Results list */}
      <Box
        flexDirection="column"
        marginTop={1}
        width={width}
        overflow="hidden"
      >
        {resultsContent}
      </Box>

      {/* Help text */}
      <Box marginTop={1}>{helpContent}</Box>
    </Box>
  );
}

export interface PickerResult<T> {
  item: T;
  action?: string;
}

export async function renderInteractivePicker<T, D = T>(
  items: T[],
  initialQuery: string,
  selector: (item: T) => string,
  renderResultLine: (item: T) => React.ReactElement,
  renderPreview: (
    item: T,
    detail: D | undefined,
    width: number,
    height: number,
  ) => React.ReactElement,
  renderScrollback: (item: T, detail: D | undefined) => string,
  itemLabel: string,
  options?: {
    renderPreviewHeader?: (
      item: T,
      detail: D | undefined,
      width: number,
    ) => React.ReactElement;
    previewLineCount?: (
      item: T,
      detail: D | undefined,
      width: number,
    ) => number;
    fetchPreview?: (item: T) => Promise<D>;
    previewKeyFn?: (item: T) => unknown;
    commandName?: string;
    emptyHint?: (query: string) => React.ReactElement | undefined;
    actions?: ActionDef[];
    initialIndex?: number;
    match?: (items: T[], query: string) => PickerMatch<T>;
    legend?: string;
    /** printed instead of opening an empty picker when nothing was searched */
    noneYet?: readonly string[];
  },
): Promise<PickerResult<T> | undefined> {
  if (items.length === 0 && !initialQuery && options?.noneYet) {
    for (const line of options.noneYet) writeOutput(line);
    return undefined;
  }
  let pendingScrollback: string | undefined;
  const isTTY = Deno.stdout.isTerminal();

  // the alternate screen buffer keeps the picker out of scrollback; leaving it
  // restores the terminal with no blank lines or border remnants
  if (isTTY) {
    Deno.stdout.writeSync(new TextEncoder().encode("\x1b[?1049h"));
  }

  const result = await runInkPrompt<PickerResult<T>>((settle) => (
    <SearchPicker
      items={items}
      initialQuery={initialQuery}
      selector={selector}
      match={options?.match}
      renderResultLine={renderResultLine}
      renderPreview={renderPreview}
      renderScrollback={renderScrollback}
      renderPreviewHeader={options?.renderPreviewHeader}
      previewLineCount={options?.previewLineCount}
      fetchPreview={options?.fetchPreview}
      previewKeyFn={options?.previewKeyFn}
      itemLabel={itemLabel}
      commandName={options?.commandName}
      emptyHint={options?.emptyHint}
      actions={options?.actions}
      initialIndex={options?.initialIndex}
      legend={options?.legend}
      onSelect={(item, scrollback, action) => {
        // Only print scrollback for default select (Enter), not action keys
        if (!action) {
          pendingScrollback = scrollback;
        }
        settle({ item, action });
      }}
      onCancel={() => {
        settle(undefined);
      }}
    />
  ));

  if (isTTY) {
    Deno.stdout.writeSync(new TextEncoder().encode("\x1b[?1049l"));
  }

  if (pendingScrollback) {
    console.log(pendingScrollback);
  }

  return result;
}
