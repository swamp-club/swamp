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

export interface VersionSide {
  readonly version: number;
  readonly methodName?: string;
}

/** every method of a behavior writes one report item, so a newer version can come from another method */
export type StaleNoticeText =
  | {
    readonly kind: "plain";
    readonly current: number;
    readonly latest: number;
  }
  | {
    readonly kind: "same-method";
    readonly reportName: string;
    readonly methodName: string;
    readonly current: number;
    readonly latest: number;
  }
  | {
    readonly kind: "other-method";
    readonly reportName: string;
    readonly currentMethod: string;
    readonly latestMethod: string;
    readonly current: number;
    readonly latest: number;
  }
  | {
    readonly kind: "method-unrecorded";
    readonly reportName: string;
    readonly current: number;
    readonly latest: number;
  };

/**
 * `latestSide` is null until the latest version's metadata has loaded; the
 * notice stays plain until then rather than guess.
 */
export function staleNoticeText(
  reportName: string | undefined,
  current: VersionSide,
  latest: number,
  latestSide: VersionSide | null,
): StaleNoticeText {
  const versions = { current: current.version, latest };
  if (!reportName || !latestSide || latestSide.version !== latest) {
    return { kind: "plain", ...versions };
  }
  const { methodName: currentMethod } = current;
  const { methodName: latestMethod } = latestSide;
  if (!currentMethod || !latestMethod) {
    return { kind: "method-unrecorded", reportName, ...versions };
  }
  if (currentMethod === latestMethod) {
    return {
      kind: "same-method",
      reportName,
      methodName: currentMethod,
      ...versions,
    };
  }
  return {
    kind: "other-method",
    reportName,
    currentMethod,
    latestMethod,
    ...versions,
  };
}
