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

/** The dashboard's clipboard as the broker uses it for one app. */
export interface HostClipboard {
  /** Whether a click or key press in this app's frame has just happened. */
  personActed(): boolean;
  /** Resolves false when the browser refused the write. */
  write(text: string): Promise<boolean>;
}

/** The parts of the dashboard's document the clipboard reads. */
export interface FrameClipboardDeps {
  /** The app's frame element, or null once it is gone. */
  frame(): { focus(): void } | null;
  activeElement(): unknown;
  /** `navigator.userActivation`, absent in browsers without the API. */
  userActivation(): { readonly isActive: boolean } | undefined;
  /** The dashboard's own copy, with its fallback for plain http. */
  copy(text: string): Promise<boolean>;
}

export function frameClipboard(deps: FrameClipboardDeps): HostClipboard {
  return {
    // a click in a frame activates its ancestors too, so the dashboard's own
    // activation counts; focus ties it to this app rather than the dashboard
    personActed: () => {
      const frame = deps.frame();
      return frame !== null && deps.activeElement() === frame &&
        // a browser without this API refuses an unactivated write itself
        (deps.userActivation()?.isActive ?? true);
    },
    write: async (text) => {
      const copied = await deps.copy(text);
      // the textarea fallback takes focus; hand it back to the app
      const frame = deps.frame();
      if (frame !== null && deps.activeElement() !== frame) frame.focus();
      return copied;
    },
  };
}
