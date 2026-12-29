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
import React, { useState } from "react";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { render } from "ink-testing-library";
import { Box, Text, useInput } from "ink";
import { waitFor } from "@swamp-club/swamp-testing";
import type { ActionDef } from "./help_bar.tsx";
import { SearchPicker } from "./search_picker.tsx";
import { pressOnFrame } from "./press_on_frame_test_helpers.ts";

const inkTestOptions = { sanitizeOps: false, sanitizeResources: false };

function tick(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * mirrors the SearchPicker's action-key logic without the fzf/layout/preview
 * stack, to observe what useInput receives for Ctrl+letter bytes
 */
function ActionKeyProbe(props: {
  actions: ActionDef[];
  onAction: (action: string, input: string) => void;
  onChar: (ch: string) => void;
}) {
  const [query, setQuery] = useState("");
  useInput((input, key) => {
    if (key.escape || key.return) return;
    if (key.backspace || key.delete) return;

    if (props.actions && input && key.ctrl && !key.meta) {
      const action = props.actions.find((a) => a.key === input);
      if (action) {
        props.onAction(action.action, input);
        return;
      }
    }

    if (input && !key.ctrl && !key.meta) {
      setQuery((q) => q + input);
      props.onChar(input);
    }
  });

  return (
    <Box>
      <Text>query:{query}</Text>
    </Box>
  );
}

Deno.test({
  name:
    "SearchPicker: Ctrl+letter triggers action via useInput (isolated probe)",
  ...inkTestOptions,
  fn: async () => {
    let firedAction: string | undefined;
    let firedInput: string | undefined;
    const chars: string[] = [];

    const { stdin, lastFrame } = render(
      <ActionKeyProbe
        actions={[{ key: "r", label: "Run", action: "run" }]}
        onAction={(action, input) => {
          firedAction = action;
          firedInput = input;
        }}
        onChar={(ch) => chars.push(ch)}
      />,
    );

    await tick();
    stdin.write("\x12");
    await tick();

    assertEquals(firedAction, "run");
    assertEquals(firedInput, "r");
    assertEquals(chars.length, 0);

    const frame = lastFrame() ?? "";
    assertStringIncludes(frame, "query:");
  },
});

Deno.test({
  name: "SearchPicker: plain letter does NOT trigger action (isolated probe)",
  ...inkTestOptions,
  fn: async () => {
    let firedAction: string | undefined;
    const chars: string[] = [];

    const { stdin, lastFrame } = render(
      <ActionKeyProbe
        actions={[{ key: "r", label: "Run", action: "run" }]}
        onAction={(action) => {
          firedAction = action;
        }}
        onChar={(ch) => chars.push(ch)}
      />,
    );

    await tick();
    stdin.write("r");
    await tick();

    assertEquals(firedAction, undefined);
    assertEquals(chars, ["r"]);
    const frame = lastFrame() ?? "";
    assertStringIncludes(frame, "query:r");
  },
});

function renderPicker(
  initialIndex: number | undefined,
  onSelect: (item: string) => void,
  onCancel: () => void = () => {},
) {
  return render(
    <SearchPicker<string>
      items={["alpha", "bravo", "charlie"]}
      initialQuery=""
      selector={(item) => item}
      renderResultLine={(item) => <Text>{item}</Text>}
      renderPreview={(item) => <Text>{item}</Text>}
      renderScrollback={(item) => item}
      itemLabel="items"
      initialIndex={initialIndex}
      onSelect={(item) => onSelect(item)}
      onCancel={onCancel}
    />,
  );
}

Deno.test({
  name: "SearchPicker: shows a legend in the help bar only when given one",
  ...inkTestOptions,
  fn: async () => {
    const props = {
      items: ["alpha"],
      initialQuery: "",
      selector: (item: string) => item,
      renderResultLine: (item: string) => <Text>{item}</Text>,
      renderPreview: (item: string) => <Text>{item}</Text>,
      renderScrollback: (item: string) => item,
      itemLabel: "items",
      onSelect: () => {},
      onCancel: () => {},
    };
    const withLegend = render(
      <SearchPicker<string> {...props} legend="! untrusted workspace" />,
    );
    const without = render(<SearchPicker<string> {...props} />);
    try {
      await waitFor(
        () => (withLegend.lastFrame() ?? "").includes("Esc cancel"),
        "the picker to draw its help bar",
      );
      await waitFor(
        () => (without.lastFrame() ?? "").includes("Esc cancel"),
        "the plain picker to draw its help bar",
      );
      assertStringIncludes(
        withLegend.lastFrame() ?? "",
        "! untrusted workspace  ↑/↓ navigate",
      );
      assertEquals((without.lastFrame() ?? "").includes("untrusted"), false);
    } finally {
      withLegend.unmount();
      without.unmount();
    }
  },
});

async function enter(
  picker: ReturnType<typeof renderPicker>,
  selected: string[],
): Promise<string> {
  await waitFor(
    () => (picker.lastFrame() ?? "").includes("charlie"),
    "the picker to draw its rows",
  );
  picker.stdin.write("\r");
  await waitFor(() => selected.length > 0, "a selection");
  return selected[0];
}

Deno.test({
  name: "SearchPicker: initialIndex highlights that row first",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderPicker(2, (item) => selected.push(item));

    assertEquals(await enter(picker, selected), "charlie");
  },
});

Deno.test({
  name: "SearchPicker: without initialIndex the first row is highlighted",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderPicker(undefined, (item) => selected.push(item));

    assertEquals(await enter(picker, selected), "alpha");
  },
});

Deno.test({
  name: "SearchPicker: an initialIndex past the end highlights the last row",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderPicker(9, (item) => selected.push(item));

    assertEquals(await enter(picker, selected), "charlie");
  },
});

Deno.test({
  name:
    "SearchPicker: typing a query moves the highlight back to the first match",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderPicker(2, (item) => selected.push(item));

    await waitFor(
      () => (picker.lastFrame() ?? "").includes("charlie"),
      "the picker to draw its rows",
    );
    // "a" matches all three; the highlight must leave charlie for alpha.
    picker.stdin.write("a");
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("a\u258F"),
      "the query to show",
    );
    picker.stdin.write("\r");
    await waitFor(() => selected.length > 0, "a selection");

    assertEquals(selected[0], "alpha");
  },
});

Deno.test({
  name:
    "SearchPicker: Enter pressed as the query frame is drawn selects the first match",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderPicker(2, (item) => selected.push(item));

    await waitFor(
      () => (picker.lastFrame() ?? "").includes("charlie"),
      "the picker to draw its rows",
    );
    pressOnFrame(picker, (frame) => frame.includes("a\u258F"), "\r");
    picker.stdin.write("a");
    await waitFor(() => selected.length > 0, "a selection");

    assertEquals(selected[0], "alpha");
  },
});

Deno.test({
  name:
    "SearchPicker: Enter pressed as the moved highlight is drawn selects that row",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderPicker(undefined, (item) => selected.push(item));

    await waitFor(
      () => (picker.lastFrame() ?? "").includes("charlie"),
      "the picker to draw its rows",
    );
    const frameCount = picker.frames.length;
    pressOnFrame(picker, () => picker.frames.length > frameCount, "\r");
    picker.stdin.write("\x1b[B");
    await waitFor(() => selected.length > 0, "a selection");

    assertEquals(selected[0], "bravo");
  },
});

const LONG_PREVIEW_ROWS = 200;

/**
 * A picker whose preview is far taller than any terminal, while its
 * scrollback is one line, as a preview that wraps can be.
 */
function renderLongPreview(
  previewLineCount:
    | ((item: string, detail: unknown, width: number) => number)
    | undefined,
  widths: { preview: number[] },
) {
  return render(
    <SearchPicker<string>
      items={["alpha"]}
      initialQuery=""
      selector={(item) => item}
      renderResultLine={(item) => <Text>{item}</Text>}
      renderPreview={(_item, _detail, width) => {
        widths.preview.push(width);
        return (
          <Box flexDirection="column">
            {Array.from(
              { length: LONG_PREVIEW_ROWS },
              (_, i) => <Text key={i}>row-{i}.</Text>,
            )}
          </Box>
        );
      }}
      renderScrollback={() => "alpha"}
      previewLineCount={previewLineCount}
      itemLabel="items"
      onSelect={() => {}}
      onCancel={() => {}}
    />,
  );
}

Deno.test({
  name:
    "SearchPicker: previewLineCount lets the preview scroll to its last row",
  ...inkTestOptions,
  fn: async () => {
    const widths = { preview: [] as number[], counted: [] as number[] };
    const picker = renderLongPreview((_item, _detail, width) => {
      widths.counted.push(width);
      return LONG_PREVIEW_ROWS;
    }, widths);
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("row-0."),
      "the preview to draw",
    );
    const last = `row-${LONG_PREVIEW_ROWS - 1}.`;
    for (let i = 0; i < LONG_PREVIEW_ROWS; i++) {
      if ((picker.lastFrame() ?? "").includes(last)) break;
      const frames = picker.frames.length;
      picker.stdin.write("\x04");
      await waitFor(() => picker.frames.length > frames, "a scrolled frame");
    }
    assertStringIncludes(picker.lastFrame() ?? "", last);
    assertEquals(widths.counted.at(-1), widths.preview.at(-1));
  },
});

Deno.test({
  name:
    "SearchPicker: without previewLineCount the scrollback's line count bounds the scroll",
  ...inkTestOptions,
  fn: async () => {
    const picker = renderLongPreview(undefined, { preview: [] });
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("row-0."),
      "the preview to draw",
    );
    const before = picker.lastFrame();
    picker.stdin.write("\x04");
    picker.stdin.write("a");
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("a▏"),
      "the next frame",
    );
    // A one-line scrollback leaves nothing to scroll: row 0 still shows.
    assertStringIncludes(picker.lastFrame() ?? "", "row-0.");
    assertEquals(before?.includes("row-0."), true);
  },
});

Deno.test({
  name:
    "SearchPicker: match replaces the fuzzy match, and backspacing the initial query widens the rows",
  ...inkTestOptions,
  fn: async () => {
    const picker = render(
      <SearchPicker<string>
        items={["alpha", "bravo", "charlie"]}
        initialQuery="b"
        selector={(item) => item}
        match={(items, query) => ({
          matches: items.filter((item) => item.startsWith(query)),
          similar: [],
        })}
        renderResultLine={(item) => <Text>{item}</Text>}
        renderPreview={(item) => <Text>{item}</Text>}
        renderScrollback={(item) => item}
        itemLabel="items"
        onSelect={() => {}}
        onCancel={() => {}}
      />,
    );

    await waitFor(
      () => (picker.lastFrame() ?? "").includes("b\u258F"),
      "the initial query to show",
    );
    const narrowed = picker.lastFrame() ?? "";
    assertStringIncludes(narrowed, "1 / 3");
    assertEquals(narrowed.includes("charlie"), false);

    picker.stdin.write("\x7f");
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("3 / 3"),
      "the rows to widen",
    );
    assertStringIncludes(picker.lastFrame() ?? "", "charlie");
  },
});

for (const [keyName, key] of [["Ctrl-C", "\x03"], ["Esc", "\x1b"]]) {
  Deno.test({
    name: `SearchPicker: ${keyName} cancels without selecting`,
    ...inkTestOptions,
    fn: async () => {
      const selected: string[] = [];
      let cancels = 0;
      const picker = renderPicker(
        undefined,
        (item) => selected.push(item),
        () => cancels++,
      );
      await waitFor(
        () => (picker.lastFrame() ?? "").includes("charlie"),
        "the picker to draw its rows",
      );

      picker.stdin.write(key);
      await waitFor(() => cancels > 0, "the picker to cancel");

      assertEquals(cancels, 1);
      assertEquals(selected, []);
    },
  });
}

function renderSplitPicker(
  initialQuery: string,
  onSelect: (item: string) => void = () => {},
) {
  return render(
    <SearchPicker<string>
      items={["alpha", "bravo", "charlie", "delta"]}
      initialQuery={initialQuery}
      selector={(item) => item}
      match={(items, query) => ({
        matches: items.filter((item) => item.startsWith(query)),
        similar: query
          ? items.filter((item) =>
            !item.startsWith(query) && item.includes(query)
          )
          : [],
      })}
      renderResultLine={(item) => <Text>{item}</Text>}
      renderPreview={(item) => <Text>{item}</Text>}
      renderScrollback={(item) => item}
      itemLabel="items"
      onSelect={(item) => onSelect(item)}
      onCancel={() => {}}
    />,
  );
}

Deno.test({
  name:
    "SearchPicker: the header counts matches only, and a divider precedes the similar rows",
  ...inkTestOptions,
  fn: async () => {
    const picker = renderSplitPicker("a");
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("delta"),
      "the rows to draw",
    );
    const frame = picker.lastFrame() ?? "";
    assertStringIncludes(frame, "1 / 4");
    assertStringIncludes(frame, "(+3 similar)");
    const divider = frame.indexOf("── similar ──");
    assert(divider > frame.indexOf("alpha"), "the divider follows the match");
    assert(divider < frame.indexOf("bravo"), "the divider precedes similar");
  },
});

Deno.test({
  name: "SearchPicker: without similar rows there is no divider or suffix",
  ...inkTestOptions,
  fn: async () => {
    const picker = renderSplitPicker("");
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("delta"),
      "the rows to draw",
    );
    const frame = picker.lastFrame() ?? "";
    assertStringIncludes(frame, "4 / 4");
    assertEquals(frame.includes("similar"), false);
  },
});

Deno.test({
  name: "SearchPicker: arrowing past the divider selects the first similar row",
  ...inkTestOptions,
  fn: async () => {
    const selected: string[] = [];
    const picker = renderSplitPicker("a", (item) => selected.push(item));
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("delta"),
      "the rows to draw",
    );
    const before = picker.lastFrame();
    picker.stdin.write("\x1b[B");
    await waitFor(
      () => picker.lastFrame() !== before,
      "the highlight to move",
    );
    picker.stdin.write("\r");
    await waitFor(() => selected.length > 0, "a selection");
    assertEquals(selected[0], "bravo");
  },
});

Deno.test({
  name:
    "SearchPicker: similar rows alone still list, and only no rows at all reads as no match",
  ...inkTestOptions,
  fn: async () => {
    const similarOnly = renderSplitPicker("l");
    await waitFor(
      () => (similarOnly.lastFrame() ?? "").includes("delta"),
      "the similar rows to draw",
    );
    const frame = similarOnly.lastFrame() ?? "";
    assertStringIncludes(frame, "0 / 4");
    assertStringIncludes(frame, "(+3 similar)");
    assertEquals(frame.includes("No matching"), false);

    const none = renderSplitPicker("zz");
    await waitFor(
      () => (none.lastFrame() ?? "").includes("No matching items found"),
      "the empty state",
    );
  },
});

function renderHeaderedPreview(headerRows: number, bodyRows: number) {
  return render(
    <SearchPicker<string>
      items={["alpha"]}
      initialQuery=""
      selector={(item) => item}
      renderResultLine={(item) => <Text>{item}</Text>}
      renderPreviewHeader={() => (
        <Box flexDirection="column">
          {Array.from(
            { length: headerRows },
            (_, i) => <Text key={i}>head-{i}.</Text>,
          )}
        </Box>
      )}
      renderPreview={() => (
        <Box flexDirection="column">
          {Array.from(
            { length: bodyRows },
            (_, i) => <Text key={i}>row-{i}.</Text>,
          )}
        </Box>
      )}
      renderScrollback={() => "alpha"}
      previewLineCount={() => bodyRows}
      itemLabel="items"
      onSelect={() => {}}
      onCancel={() => {}}
    />,
  );
}

Deno.test({
  name:
    "SearchPicker: a preview header stays pinned while the body scrolls to its last row",
  ...inkTestOptions,
  fn: async () => {
    const picker = renderHeaderedPreview(3, LONG_PREVIEW_ROWS);
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("row-0."),
      "the preview to draw",
    );
    const first = picker.lastFrame() ?? "";
    assertStringIncludes(first, "more lines");
    const last = `row-${LONG_PREVIEW_ROWS - 1}.`;
    for (let i = 0; i < LONG_PREVIEW_ROWS; i++) {
      const frame = picker.lastFrame() ?? "";
      for (const head of ["head-0.", "head-1.", "head-2."]) {
        assertStringIncludes(frame, head);
      }
      if (frame.includes(last)) break;
      const frames = picker.frames.length;
      picker.stdin.write("\x04");
      await waitFor(() => picker.frames.length > frames, "a scrolled frame");
    }
    const bottom = picker.lastFrame() ?? "";
    assertStringIncludes(bottom, last);
    assertEquals(bottom.includes("more lines"), false);
  },
});

Deno.test({
  name:
    "SearchPicker: a pane shorter than its header keeps one body row, and it scrolls",
  ...inkTestOptions,
  fn: async () => {
    const picker = renderHeaderedPreview(LONG_PREVIEW_ROWS, 5);
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("row-0."),
      "the body row to draw",
    );
    assertEquals((picker.lastFrame() ?? "").includes("more lines"), false);
    picker.stdin.write("\x04");
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("row-1."),
      "the body to scroll",
    );
    assertStringIncludes(picker.lastFrame() ?? "", "head-0.");
  },
});

Deno.test({
  name: "SearchPicker: a preview without a header shows no overflow hint",
  ...inkTestOptions,
  fn: async () => {
    const picker = renderLongPreview(() => LONG_PREVIEW_ROWS, { preview: [] });
    await waitFor(
      () => (picker.lastFrame() ?? "").includes("row-0."),
      "the preview to draw",
    );
    assertEquals((picker.lastFrame() ?? "").includes("more lines"), false);
  },
});
