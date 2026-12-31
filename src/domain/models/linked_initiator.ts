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

export interface LinkedInitiatorView {
  /** the integration's id alone, not the client it signs in as */
  readonly app: string;
  readonly link: string;
  readonly consentedAt: string;
}

/**
 * an app started exactly this run for a person whose link to it stands. It
 * proves the link, not a click, so it is never an InitiatorCheck. Only an
 * instance counts, so data shaped like one is never taken for it
 */
export class LinkedInitiator {
  readonly #view: LinkedInitiatorView;

  constructor({ app, link, consentedAt }: LinkedInitiatorView) {
    this.#view = Object.freeze({ app, link, consentedAt });
  }

  /** what a method sees; a copy of it is no longer an instance */
  static forMethod(linked: unknown): LinkedInitiatorView | undefined {
    return typeof linked === "object" && linked !== null && #view in linked
      ? linked.#view
      : undefined;
  }
}
