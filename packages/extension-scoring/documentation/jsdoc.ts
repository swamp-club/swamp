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

/**
 * Reading JSDoc comments the way `deno doc` reads them: the description is
 * the text before the first tag line, and a module doc carries `@module`.
 *
 * @module
 */

/** A comment as the parser reports it. */
export interface CommentSpan {
  type?: unknown;
  value?: unknown;
  start?: number | null;
  end?: number | null;
}

/** True for a block comment written `/** … *\/`. */
export function isJsDoc(comment: CommentSpan): boolean {
  return comment.type === "CommentBlock" &&
    typeof comment.value === "string" && comment.value.startsWith("*");
}

function bodyLines(value: string): string[] {
  return value.slice(1).split(/\r?\n/).map((line) =>
    line.replace(/^\s*\*?\s?/, "")
  );
}

// as deno doc reads them: any line holding ``` opens or closes a code block,
// once per line, and a tag line inside a code block is description text
function split(value: string): { description: string[]; tags: string[] } {
  const description: string[] = [];
  const tags: string[] = [];
  let fenced = false;
  let inTags = false;
  for (const line of bodyLines(value)) {
    const isTag = !fenced && line.trimStart().startsWith("@");
    if (line.includes("```")) fenced = !fenced;
    if (isTag) {
      inTags = true;
      tags.push(line);
    } else if (!inTags) description.push(line);
  }
  return { description, tags };
}

/** The description of a JSDoc comment's value: the lines before the first tag, trimmed. */
export function jsDocDescription(value: string): string {
  return split(value).description.join("\n").trim();
}

/** True when a JSDoc comment's value has an `@module` tag line. */
export function hasModuleTag(value: string): boolean {
  return split(value).tags.some((line) => /^\s*@module(\s|$)/.test(line));
}
