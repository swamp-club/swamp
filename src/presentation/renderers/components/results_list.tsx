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

import React from "react";
import { Box, Text } from "ink";
import type { ScrollMetrics } from "./hooks/mod.ts";

const INDENT = "  ";
const SIMILAR_DIVIDER = "── similar ──";

export interface ResultsListProps<T> {
  visibleItems: T[];
  selectedIndex: number;
  scrollMetrics: ScrollMetrics;
  renderLine: (item: T) => React.ReactElement;
  width: number;
  /** the index of the first similar row, which a dim divider precedes */
  dividerIndex?: number;
}

export function ResultsList<T>(
  props: ResultsListProps<T>,
): React.ReactElement {
  const {
    visibleItems,
    selectedIndex,
    scrollMetrics,
    renderLine,
    width,
    dividerIndex,
  } = props;

  return (
    <Box flexDirection="column" width={width} overflow="hidden">
      {scrollMetrics.hasMoreAbove && (
        <Text dimColor>
          {INDENT}... {scrollMetrics.moreAboveCount} more above
        </Text>
      )}
      {visibleItems.map((item, index) => {
        const absoluteIndex = index + scrollMetrics.moreAboveCount;
        const isSelected = absoluteIndex === selectedIndex;
        const row = (
          <Box key={index} width={width} overflow="hidden">
            {isSelected
              ? (
                <Text inverse bold wrap="truncate-end">
                  {" "}
                  <ResultLineWrapper renderLine={renderLine} item={item} />
                  {" "}
                </Text>
              )
              : (
                <Text wrap="truncate-end">
                  {INDENT}
                  <ResultLineWrapper renderLine={renderLine} item={item} />
                </Text>
              )}
          </Box>
        );
        if (absoluteIndex !== dividerIndex) return row;
        return (
          <React.Fragment key={index}>
            <Text dimColor wrap="truncate-end">
              {INDENT}
              {SIMILAR_DIVIDER}
            </Text>
            {row}
          </React.Fragment>
        );
      })}
      {scrollMetrics.hasMoreBelow && (
        <Text dimColor>
          {INDENT}... {scrollMetrics.moreBelowCount} more below
        </Text>
      )}
    </Box>
  );
}

/** a separate component so the generic T flows through the renderLine callback */
function ResultLineWrapper<T>(
  props: { renderLine: (item: T) => React.ReactElement; item: T },
): React.ReactElement {
  return props.renderLine(props.item);
}
