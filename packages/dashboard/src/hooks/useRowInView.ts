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
import {
  placeRow,
  prefersReducedMotion,
  revealScrollTop,
  scrollBehavior,
  scrollParent,
} from "../lib/jump.ts";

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

function isBelow(details: HTMLElement | null, list: HTMLElement | null) {
  return details !== null && list !== null &&
    details.getBoundingClientRect().top >= list.getBoundingClientRect().bottom;
}

/** the named row if it is fully on screen, else, for a closing panel, the first row that is */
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
 * Keeps the reader's place when the details panel opens or closes, which
 * changes the height of every row: a row on screen stays put, and one that was
 * not is scrolled to once the list has it. Where the panel sits below the list,
 * choosing a row on screen scrolls to the panel instead.
 */
export function useRowInView(
  selected: string | null,
  /** the list has the selected workspace, whatever the filters */
  listed: boolean,
): {
  listRef: RefObject<HTMLDivElement | null>;
  detailsRef: RefObject<HTMLElement | null>;
} {
  const listRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const shown = useRef<string | null>(null);
  const seen = useRef<Seen | null>(null);

  // read while rendering, the last moment the old layout is still on screen
  const target = selected ?? shown.current;
  if (selected !== shown.current && target !== null) {
    const closing = selected === null;
    // a panel below the list filled the screen, so closing it goes back to its row
    seen.current = closing && isBelow(detailsRef.current, listRef.current)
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
    if (row === undefined || box === null) return;
    const details = detailsRef.current;
    if (was !== null && isBelow(details, listRef.current)) {
      details?.scrollIntoView({
        block: "start",
        behavior: scrollBehavior(prefersReducedMotion()),
      });
      return;
    }
    const top = placeRow(
      viewOf(box),
      row.getBoundingClientRect(),
      was?.top ?? null,
    );
    if (top !== null) box.scrollTop = top;
  }, [selected, listed]);

  return { listRef, detailsRef };
}
