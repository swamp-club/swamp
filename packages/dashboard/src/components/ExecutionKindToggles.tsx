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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { EXECUTION_KINDS, type ExecutionKind } from "../lib/executions.ts";

const KIND_LABELS: Record<ExecutionKind, string> = {
  workflow: "Workflows",
  behavior: "Behaviors",
};

export function ExecutionKindToggles(
  { kinds, onToggle }: {
    kinds: readonly ExecutionKind[];
    onToggle: (kind: ExecutionKind) => void;
  },
) {
  return (
    <div className="exec-kinds" role="group" aria-label="Show runs of">
      {EXECUTION_KINDS.map((kind) => {
        const on = kinds.includes(kind);
        const last = on && kinds.length === 1;
        return (
          <button
            type="button"
            key={kind}
            aria-pressed={on}
            aria-disabled={last}
            title={last
              ? "At least one type stays on"
              : `${on ? "Hide" : "Show"} ${KIND_LABELS[kind].toLowerCase()}`}
            onClick={() => onToggle(kind)}
          >
            {KIND_LABELS[kind]}
          </button>
        );
      })}
    </div>
  );
}
