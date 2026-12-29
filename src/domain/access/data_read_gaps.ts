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

import type { Grant } from "../models/access/grant_model.ts";
import { resourceSelectorMatches } from "./resource_selector.ts";

/** a subject that may use a model on v2 but not read its data on v3 */
export interface DataReadGap {
  readonly subject: string;
  readonly pattern: string;
  /** the grant that closes it; swamp never runs it for the operator */
  readonly command: string;
}

const covers = (grant: Grant, pattern: string) =>
  grant.resource.kind === "data" &&
  resourceSelectorMatches(grant.resource, pattern) &&
  grant.actions.some((action) => action === "read" || action === "admin");

/**
 * v3 serves a model's partition only to a caller who may read both the model
 * and its data; v2 asked only for the model, so these subjects lose reads
 */
export function dataReadGaps(grants: readonly Grant[]): DataReadGap[] {
  const active = grants.filter((grant) => grant.state === "active");
  const allows = active.filter((grant) => grant.effect === "allow");
  // a grant cannot lift a deny, so a denied read is no gap to close
  const denies = active.filter((grant) => grant.effect === "deny");
  const gaps = new Map<string, DataReadGap>();
  for (const grant of allows) {
    if (grant.resource.kind !== "model") continue;
    if (
      !grant.actions.some((action) => action === "run" || action === "read")
    ) {
      continue;
    }
    const subject = `${grant.subject.kind}:${grant.subject.name}`;
    const pattern = grant.resource.pattern;
    const held = [...allows, ...denies].some((other) =>
      `${other.subject.kind}:${other.subject.name}` === subject &&
      covers(other, pattern)
    );
    if (held) continue;
    gaps.set(`${subject}\0${pattern}`, {
      subject,
      pattern,
      command: `swamp access grant create --subject ${
        shellWord(subject)
      } --allow read --on ${shellWord(`data:${pattern}`)}`,
    });
  }
  return [...gaps.values()].sort((a, b) =>
    a.subject === b.subject
      ? (a.pattern < b.pattern ? -1 : 1)
      : (a.subject < b.subject ? -1 : 1)
  );
}

/** quoted only when a shell would read it otherwise, as a glob in a pattern */
function shellWord(word: string): string {
  return /^[A-Za-z0-9._:\/@=+-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", `'\\''`)}'`;
}
