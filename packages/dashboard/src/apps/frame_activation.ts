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

/** The parts of the dashboard's document that tell whose click just happened. */
export interface FrameActivationDeps {
  /** The app's frame element, or null once it is gone. */
  frame(): { focus(): void } | null;
  activeElement(): unknown;
  /** `navigator.userActivation`, absent in browsers without the API. */
  userActivation(): { readonly isActive: boolean } | undefined;
}

/** Whether a click or key press in this app's frame has just happened. */
export function personActedInFrame(
  deps: FrameActivationDeps,
  withoutApi: boolean,
): boolean {
  // a click in a frame activates its ancestors too, so the dashboard's own
  // activation counts; focus ties it to this app rather than the dashboard
  const frame = deps.frame();
  return frame !== null && deps.activeElement() === frame &&
    (deps.userActivation()?.isActive ?? withoutApi);
}
