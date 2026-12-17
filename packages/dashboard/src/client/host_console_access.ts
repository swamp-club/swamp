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

export interface ConsoleGrant {
  readonly id: string;
  /** kind:name, as swamp access prints it */
  readonly subject: string;
  /** the name the root knows for a user subject, if any */
  readonly subjectName: string | null;
  readonly effect: "allow" | "deny";
  readonly actions: readonly string[];
  readonly pattern: string;
  readonly condition: string | null;
  readonly methods: readonly string[];
}

export interface ConsoleGrantGroup {
  /** the workspace pattern: *, a prefix ending in *, or one name */
  readonly pattern: string;
  readonly grants: readonly ConsoleGrant[];
}

export interface ConsoleAccess {
  /** grants of admin on access:*, which pass every workspace check */
  readonly rootAdmins: readonly ConsoleGrant[];
  /** workspace:* first, then prefixes, then single workspaces, each by name */
  readonly workspaces: readonly ConsoleGrantGroup[];
}

function strings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((v) => typeof v === "string") ? value as string[] : null;
}

function grantOf(
  entry: unknown,
  names: Readonly<Record<string, unknown>>,
): (ConsoleGrant & { readonly kind: string }) | null {
  if (typeof entry !== "object" || entry === null) return null;
  const g = entry as Record<string, unknown>;
  const subject = g.subject as Record<string, unknown> | undefined;
  const resource = g.resource as Record<string, unknown> | undefined;
  const actions = strings(g.actions);
  if (
    typeof g.id !== "string" || typeof subject?.kind !== "string" ||
    typeof subject.name !== "string" || typeof resource?.kind !== "string" ||
    typeof resource.pattern !== "string" ||
    (g.effect !== "allow" && g.effect !== "deny") || actions === null
  ) return null;
  const name = subject.kind === "user" ? names[subject.name] : undefined;
  return {
    id: g.id,
    kind: resource.kind,
    subject: `${subject.kind}:${subject.name}`,
    subjectName: typeof name === "string" && name !== "" ? name : null,
    effect: g.effect,
    actions,
    pattern: resource.pattern,
    condition: typeof g.condition === "string" && g.condition !== ""
      ? g.condition
      : null,
    methods: strings(g.methods) ?? [],
  };
}

function patternRank(pattern: string): number {
  if (pattern === "*") return 0;
  return pattern.endsWith("*") ? 1 : 2;
}

function bySubject(a: ConsoleGrant, b: ConsoleGrant): number {
  return a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0;
}

/** null when the reply has no grant list; a grant it cannot read is left out */
export function parseConsoleAccess(payload: unknown): ConsoleAccess | null {
  const reply = payload as Record<string, unknown> | null | undefined;
  if (!Array.isArray(reply?.grants)) return null;
  const names = typeof reply.subjectDisplayNames === "object" &&
      reply.subjectDisplayNames !== null
    ? reply.subjectDisplayNames as Record<string, unknown>
    : {};
  const rootAdmins: ConsoleGrant[] = [];
  const byPattern = new Map<string, ConsoleGrant[]>();
  for (const entry of reply.grants) {
    const parsed = grantOf(entry, names);
    if (parsed === null) continue;
    const { kind, ...grant } = parsed;
    if (kind === "access") {
      if (grant.pattern === "*" && grant.actions.includes("admin")) {
        rootAdmins.push(grant);
      }
    } else if (kind === "workspace") {
      const group = byPattern.get(grant.pattern) ?? [];
      group.push(grant);
      byPattern.set(grant.pattern, group);
    }
  }
  const workspaces = [...byPattern.entries()]
    .map(([pattern, grants]) => ({ pattern, grants: grants.sort(bySubject) }))
    .sort((a, b) =>
      patternRank(a.pattern) - patternRank(b.pattern) ||
      (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0)
    );
  return { rootAdmins: rootAdmins.sort(bySubject), workspaces };
}
