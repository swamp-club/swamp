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

import type { ModelType } from "../models/model_type.ts";
import type { UserError } from "../errors.ts";
import type { Definition } from "./definition.ts";

/** what can be done about the definition of a create that was refused */
export type RefusedCreateFound =
  /** as swamp last queued it, never as its file stands */
  | {
    readonly kind: "ready";
    readonly definition: Definition;
    readonly type: ModelType;
    /** when its newest data was recorded */
    readonly recordedAt?: string;
  }
  /** a create queued behind the refused one would be refused with it */
  | { readonly kind: "offline" }
  /** a person changed the file, so which content they want is not known */
  | { readonly kind: "edited"; readonly path: string }
  /** no usable copy of the definition is left in this checkout */
  | { readonly kind: "unreadable" }
  /** whether it was refused cannot be told now, so nothing may run */
  | { readonly kind: "unknown"; readonly error: UserError };

/** the creates this checkout had refused whose data landed all the same */
export interface RefusedCreateRecovery {
  /** undefined when the id is not one this checkout had refused */
  find(type: string, id: string): Promise<RefusedCreateFound | undefined>;
  /**
   * after a save of the definition that did not fail: false when it is only
   * queued in this checkout. One that landed is no longer refused, for good
   */
  saved(id: string): Promise<boolean>;
  /**
   * offline only: whether an earlier offline create of the name was refused
   * here, so that one made now may be refused too
   */
  refusedBefore(type: string, name: string): Promise<boolean>;
  /** after a save that failed: another commit may have landed it */
  refresh(): Promise<void>;
}
