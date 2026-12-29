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

import { getTicket, listTickets, searchTickets } from "./tickets_data.ts";

const HELP = `tickets — read-only ticket tracker client

Usage:
  tickets get <id> [--journals]        Show one ticket (add --journals for its history)
  tickets list [--status open|closed|all] [--limit N] [--offset N]
                                       List tickets, most recently updated first (default: open, 25)
  tickets search <query> [--limit N]   Full-text search over subjects, descriptions and journals
  tickets help                         Show this help

All output is JSON.`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const [cmd, ...rest] = Deno.args;
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
switch (cmd) {
  case "get": {
    const t = getTicket(Number(rest[0]));
    if (!t) { console.error(`ticket ${rest[0]} not found`); Deno.exit(1); }
    if (rest.includes("--journals")) print(t);
    else { const { journals: _j, ...r } = t; print(r); }
    break;
  }
  case "list":
    print(listTickets({
      status: (flag(rest, "--status") as "open" | "closed" | "all") ?? "open",
      limit: Number(flag(rest, "--limit") ?? 25),
      offset: Number(flag(rest, "--offset") ?? 0),
    }));
    break;
  case "search":
    print(searchTickets(rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--limit").join(" "), Number(flag(rest, "--limit") ?? 25)));
    break;
  default:
    console.log(HELP);
}
