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

import { type RefObject, useLayoutEffect, useRef } from "react";
import { placeRow, revealScrollTop, scrollParent } from "../lib/jump.ts";

interface Seen {
  readonly name: string;
  readonly top: number;
}

function rowsOf(list: HTMLElement | null): HTMLElement[] {
  return Array.from(
    list?.querySelectorAll<HTMLElement>("tr[data-workspace]") ?? [],
  );
}

function viewOf(box: HTMLElement) {
  return {
    top: box.getBoundingClientRect().top,
    height: box.clientHeight,
    scrollTop: box.scrollTop,
  };
}

/** a narrow window shows the inspector in the list's place */
function isHidden(list: HTMLElement | null): boolean {
  return list !== null && list.getClientRects().length === 0;
}

/** the named row if it is fully on screen, else, when closing, the first row that is */
function seenRow(
  list: HTMLElement | null,
  name: string,
  closing: boolean,
): Seen | null {
  const box = scrollParent(list);
  if (box === null) return null;
  const view = { ...viewOf(box), header: 0 };
  const seen = rowsOf(list).filter((row) =>
    revealScrollTop(view, row.getBoundingClientRect()) === null
  );
  const row = seen.find((r) => r.dataset.workspace === name) ??
    (closing ? seen[0] : undefined);
  return row?.dataset.workspace === undefined
    ? null
    : { name: row.dataset.workspace, top: row.getBoundingClientRect().top };
}

/**
 * Keeps the reader's place when the inspector opens or closes, which changes
 * the height of every row: a row on screen stays put, and one that was not is
 * scrolled to once the list has it.
 */
export function useRowInView(
  selected: string | null,
  /** the list has the selected workspace, whatever the filters */
  listed: boolean,
): RefObject<HTMLDivElement | null> {
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null);
  const seen = useRef<Seen | null>(null);

  // read while rendering, the last moment the old layout is still on screen
  const target = selected ?? shown.current;
  if (selected !== shown.current && target !== null) {
    const closing = selected === null;
    // no row was on screen beside an inspector in the list's place
    seen.current = isHidden(listRef.current)
      ? null
      : seenRow(listRef.current, target, closing);
  }

  useLayoutEffect(() => {
    const was = seen.current;
    const name = was?.name ?? selected ?? shown.current;
    seen.current = null;
    shown.current = selected;
    const row = rowsOf(listRef.current).find((r) =>
      r.dataset.workspace === name
    );
    // from the list, not the row: the table's own wrap also counts as a scroll box
    const box = scrollParent(listRef.current);
    if (row === undefined || box === null || isHidden(listRef.current)) return;
    const top = placeRow(
      viewOf(box),
      row.getBoundingClientRect(),
      was?.top ?? null,
    );
    if (top !== null) box.scrollTop = top;
  }, [selected, listed]);

  return listRef;
}
