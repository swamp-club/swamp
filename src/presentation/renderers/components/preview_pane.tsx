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
import { previewTextRows } from "./preview_text.ts";

export interface PreviewPaneProps<T, D> {
  item: T | undefined;
  detail: D | undefined;
  width: number;
  height: number;
  scrollOffset?: number;
  /** rows pinned above the scrolled body; its children are the rows */
  header?: React.ReactElement;
  renderPreview: (
    item: T,
    detail: D | undefined,
    width: number,
    height: number,
  ) => React.ReactElement;
}

function rowsOf(element: React.ReactElement): React.ReactNode[] {
  const props = element.props as { children?: React.ReactNode };
  return React.Children.toArray(props.children);
}

/** the header keeps at most height - 1 rows, so one body row always shows */
export function previewHeaderRowCount(
  header: React.ReactElement | undefined,
  height: number,
): number {
  if (header === undefined) return 0;
  return Math.min(rowsOf(header).length, Math.max(0, height - 1));
}

function moreLines(n: number): string {
  return `… ${n} more ${n === 1 ? "line" : "lines"}`;
}

/**
 * renders only the rows that fit: Ink's overflow hidden affects only layout
 * math, so excess children would overwrite content below the pane.
 */
export function PreviewPane<T, D>(
  props: PreviewPaneProps<T, D>,
): React.ReactElement {
  const {
    item,
    detail,
    width,
    height,
    scrollOffset = 0,
    header,
    renderPreview,
  } = props;

  if (item === undefined) {
    return <Box width={width} height={height} />;
  }

  const headerRows = header === undefined
    ? []
    : rowsOf(header).slice(0, previewHeaderRowCount(header, height));
  const bodyHeight = height - headerRows.length;

  const content = renderPreview(item, detail, width, bodyHeight + scrollOffset);
  const allChildren = rowsOf(content);
  let visibleChildren = allChildren.slice(
    scrollOffset,
    scrollOffset + bodyHeight,
  );
  const below = allChildren.length - (scrollOffset + bodyHeight);
  // only a headered preview counts rows exactly; a lone body row stays content
  if (header !== undefined && below > 0 && visibleChildren.length > 1) {
    visibleChildren = [
      ...visibleChildren.slice(0, -1),
      <Text key="preview-more" dimColor wrap="truncate-end">
        {moreLines(below + 1)}
      </Text>,
    ];
  }

  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      overflow="hidden"
    >
      {header !== undefined && headerRows.length > 0
        ? React.cloneElement(header, undefined, ...headerRows)
        : null}
      {React.cloneElement(content, undefined, ...visibleChildren)}
    </Box>
  );
}

/** a preview split into pinned header rows and scrolled body rows */
export interface PreviewSections {
  header: React.ReactElement;
  body: React.ReactElement;
  bodyRowCount: number;
}

export interface SectionedPreview<T> {
  renderPreviewHeader: (
    item: T,
    detail: unknown,
    width: number,
  ) => React.ReactElement;
  renderPreview: (
    item: T,
    detail: unknown,
    width: number,
  ) => React.ReactElement;
  previewLineCount: (item: T, detail: unknown, width: number) => number;
}

/**
 * caches each item's sections for the last width, so header, body and line
 * count agree and a keystroke that keeps the highlight re-wraps nothing
 */
export function sectionedPreview<T extends object>(
  build: (item: T, width: number) => PreviewSections,
): SectionedPreview<T> {
  const built = new WeakMap<T, { width: number; sections: PreviewSections }>();
  const sectionsOf = (item: T, width: number): PreviewSections => {
    const hit = built.get(item);
    if (hit !== undefined && hit.width === width) return hit.sections;
    const sections = build(item, width);
    built.set(item, { width, sections });
    return sections;
  };
  return {
    renderPreviewHeader: (item, _detail, width) =>
      sectionsOf(item, width).header,
    renderPreview: (item, _detail, width) => sectionsOf(item, width).body,
    previewLineCount: (item, _detail, width) =>
      sectionsOf(item, width).bodyRowCount,
  };
}

/** untrusted multi-line text as one element per row, ending in a note if cut short */
export function previewTextRowElements(
  text: string,
  width: number,
  keyPrefix: string,
): React.ReactElement[] {
  const { rows, truncated } = previewTextRows(text, width);
  const elements = rows.map((row, i) => (
    <Text key={`${keyPrefix}-${i}`} wrap="truncate-end">
      {row === "" ? " " : row}
    </Text>
  ));
  if (truncated) {
    elements.push(
      <Text key={`${keyPrefix}-cut`} dimColor wrap="truncate-end">
        … the rest prints when you press Enter
      </Text>,
    );
  }
  return elements;
}
