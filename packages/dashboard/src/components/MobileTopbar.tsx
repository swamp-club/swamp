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

import type { RefObject } from "react";
import { Logo } from "./Logo.tsx";
import { SIDEBAR_ID } from "./Sidebar.tsx";

/** The bar that opens the sidebar drawer on a narrow screen. */
export function MobileTopbar(
  { drawerOpen, onOpen, buttonRef }: {
    drawerOpen: boolean;
    onOpen: () => void;
    buttonRef: RefObject<HTMLButtonElement | null>;
  },
) {
  return (
    <div className="mobile-topbar">
      <button
        type="button"
        ref={buttonRef}
        className="mobile-menu-button"
        aria-label="Open navigation"
        aria-expanded={drawerOpen}
        aria-controls={SIDEBAR_ID}
        onClick={onOpen}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <path d="M3 5h14M3 10h14M3 15h14" />
        </svg>
      </button>
      <Logo size="sm" />
    </div>
  );
}
