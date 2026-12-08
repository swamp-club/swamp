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
import { Text } from "ink";

export interface ActionDef {
  key: string;
  label: string;
  action: string;
}

export interface HelpBarProps {
  hasPreview: boolean;
  actions?: ActionDef[];
  /**
   * The whole set of hints, in place of the navigate, scroll, action, select
   * and cancel hints, for a component whose keys are not a picker's.
   */
  keys?: string[];
  legend?: string;
}

export function HelpBar(props: HelpBarProps): React.ReactElement {
  const { hasPreview, actions, keys, legend } = props;
  if (keys !== undefined) {
    return <Text dimColor wrap="truncate-end">{keys.join("  ")}</Text>;
  }

  // first, so a narrow terminal cuts key hints before the meaning of a mark
  const parts: string[] = legend ? [legend] : [];
  parts.push("\u2191/\u2193 navigate");

  if (hasPreview) {
    parts.push("Ctrl-u/d scroll preview");
  }

  if (actions && actions.length > 0) {
    for (const action of actions) {
      parts.push(`Ctrl-${action.key} ${action.label.toLowerCase()}`);
    }
  }

  parts.push("Enter select");
  parts.push("Esc cancel");

  // truncated, not wrapped: layouts budget one line for the hints
  return <Text dimColor wrap="truncate-end">{parts.join("  ")}</Text>;
}
