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
import { useState } from "react";
import type { CopyFn } from "../AuditStates.tsx";

export function CopyButton(
  { text, label, copy }: {
    /** a function is called on the click, for text worth building only then */
    text: string | (() => string);
    label: string;
    copy: CopyFn;
  },
) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      className="btn-sm"
      onClick={() => {
        copy(typeof text === "string" ? text : text()).then(
          (ok) => setCopied(ok ? "copied" : "failed"),
          () => setCopied("failed"),
        );
      }}
      onBlur={() => setCopied("idle")}
    >
      {copied === "copied"
        ? "Copied"
        : copied === "failed"
        ? "Copy failed"
        : label}
    </button>
  );
}
