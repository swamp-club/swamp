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

/** Many views may hold unsaved changes; the host hears one state, and only when it changes. */
export class UnsavedReports {
  readonly #holders = new Set<symbol>();
  readonly #post: (unsaved: boolean) => void;
  #sent = false;

  constructor(post: (unsaved: boolean) => void) {
    this.#post = post;
  }

  report(holder: symbol, unsaved: boolean): void {
    if (unsaved) this.#holders.add(holder);
    else this.#holders.delete(holder);
    const now = this.#holders.size > 0;
    if (now === this.#sent) return;
    this.#sent = now;
    this.#post(now);
  }
}
