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


export interface Journal {
  id: number;
  author: string;
  createdOn: string;
  notes: string;
  changes: { field: string; from: string; to: string }[];
}

export interface Ticket {
  id: number;
  project: string;
  tracker: string;
  status: "New" | "In Progress" | "Resolved" | "Closed";
  priority: "Low" | "Normal" | "High" | "Urgent";
  subject: string;
  description: string;
  author: string;
  assignee: string | null;
  createdOn: string;
  updatedOn: string;
  journals: Journal[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PEOPLE = [
  "Ana Costa", "Ben Okafor", "Chen Wei", "Dana Kim", "Eli Novak",
  "Fatima Zahra", "Gus Lindqvist", "Hana Sato", "Ivan Petrov", "Jo Mensah",
];
const PROJECTS = ["platform", "billing", "mobile", "infra"];
const TRACKERS = ["Bug", "Feature", "Support"];
const COMPONENTS = [
  "login page", "invoice export", "push notifications", "search index",
  "payment gateway", "user settings", "API gateway", "report builder",
  "file upload", "webhook delivery", "session store", "audit log",
];
const PROBLEMS = [
  "returns 500 on large payloads", "is slow under load",
  "shows stale data after refresh", "drops requests intermittently",
  "fails with a timeout after 30s", "ignores the locale setting",
  "leaks memory over long sessions", "needs pagination",
  "should support bulk actions", "logs too verbosely",
];
const NOTES = [
  "Reproduced on staging.", "Could not reproduce locally, need logs.",
  "Root cause is a missing index.", "Patch is up for review.",
  "Deployed the fix to production.", "Customer confirmed it works now.",
  "Raising priority, three more reports today.",
  "Increased the upstream timeout from 30s to 60s as a stopgap.",
  "Waiting on the vendor.", "Added a regression test.",
];
const STATUSES = ["New", "In Progress", "Resolved", "Closed"] as const;
const PRIORITIES = ["Low", "Normal", "High", "Urgent"] as const;

function pick<T>(rnd: () => number, xs: readonly T[]): T {
  return xs[Math.floor(rnd() * xs.length)];
}

function iso(base: number, offsetMinutes: number): string {
  return new Date(base + offsetMinutes * 60_000).toISOString().replace(
    ".000",
    "",
  );
}

let cache: Ticket[] | undefined;

export function allTickets(): Ticket[] {
  if (cache) return cache;
  const rnd = mulberry32(4890);
  const base = Date.UTC(2026, 8, 1);
  const out: Ticket[] = [];
  let journalId = 1000;
  for (let id = 1; id <= 240; id++) {
    const component = pick(rnd, COMPONENTS);
    const problem = pick(rnd, PROBLEMS);
    const created = Math.floor(id * 300 + rnd() * 200);
    const journals: Journal[] = [];
    const nj = Math.floor(rnd() * 6);
    let last = created;
    for (let j = 0; j < nj; j++) {
      last += Math.floor(60 + rnd() * 4000);
      journals.push({
        id: journalId++,
        author: pick(rnd, PEOPLE),
        createdOn: iso(base, last),
        notes: pick(rnd, NOTES),
        changes: rnd() < 0.4
          ? [{ field: "status", from: "New", to: "In Progress" }]
          : [],
      });
    }
    out.push({
      id,
      project: pick(rnd, PROJECTS),
      tracker: pick(rnd, TRACKERS),
      status: pick(rnd, STATUSES),
      priority: pick(rnd, PRIORITIES),
      subject: `The ${component} ${problem}`,
      description:
        `Reported by a customer: the ${component} ${problem}. Steps: open the ${component}, repeat the action a few times, observe the behaviour.`,
      author: pick(rnd, PEOPLE),
      assignee: rnd() < 0.15 ? null : pick(rnd, PEOPLE),
      createdOn: iso(base, created),
      updatedOn: iso(base, last + Math.floor(rnd() * 500)),
      journals,
    });
  }
  cache = out;
  return out;
}

export function summary(t: Ticket) {
  const { journals: _j, description: _d, ...rest } = t;
  return rest;
}

export function getTicket(id: number): Ticket | undefined {
  return allTickets().find((t) => t.id === id);
}

export function listTickets(
  opts: { status?: "open" | "closed" | "all"; limit?: number; offset?: number },
) {
  const status = opts.status ?? "open";
  const closed = (t: Ticket) => t.status === "Closed";
  const rows = allTickets()
    .filter((t) =>
      status === "all" ? true : status === "open" ? !closed(t) : closed(t)
    )
    .sort((a, b) => b.updatedOn.localeCompare(a.updatedOn));
  const offset = opts.offset ?? 0;
  const limit = opts.limit ?? 25;
  return {
    totalCount: rows.length,
    offset,
    limit,
    issues: rows.slice(offset, offset + limit).map(summary),
  };
}

export function searchTickets(query: string, limit = 25) {
  const q = query.toLowerCase();
  const hits = allTickets().filter((t) =>
    t.subject.toLowerCase().includes(q) ||
    t.description.toLowerCase().includes(q) ||
    t.journals.some((j) => j.notes.toLowerCase().includes(q))
  );
  return {
    query,
    totalCount: hits.length,
    results: hits.slice(0, limit).map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      updatedOn: t.updatedOn,
    })),
  };
}
