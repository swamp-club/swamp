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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useState } from "react";
import { RouteLink } from "../components/RouteLink.tsx";
import { buildPath } from "../routes.ts";
import { formatCount } from "../lib/format.ts";
import type { ItemLink } from "./artifact_links.ts";

/** What the behavior page's data search loads at most. */
export const DATA_LIMIT = 1000;

/** Saved items from this many on get a name filter. */
export const SEARCH_FROM = 8;
/** The links whose label contains `query`, case ignored. */
export function filterLinks(links: ItemLink[], query: string): ItemLink[] {
  const q = query.trim().toLowerCase();
  return q === ""
    ? links
    : links.filter((l) => l.label.toLowerCase().includes(q));
}

export function LinkPanel(
  { title, links, filterId, capped = false, initialQuery = "" }: {
    title: string;
    links: ItemLink[];
    /** Gives the list a name filter, with this id, once it is long. */
    filterId?: string;
    /** The page loaded only the first rows the search allows. */
    capped?: boolean;
    initialQuery?: string;
  },
) {
  const [query, setQuery] = useState(initialQuery);
  if (links.length === 0) return null;
  const filterable = filterId !== undefined && links.length >= SEARCH_FROM;
  const shown = filterable ? filterLinks(links, query) : links;
  return (
    <section className="panel">
      <div className="panel-header">
        <h2 className="panel-title">{title}</h2>
        <span className="panel-count">
          {filterable && query.trim() !== ""
            ? `${shown.length} of ${links.length}`
            : links.length}
          {capped && "+"}
        </span>
      </div>
      {filterable && (
        <div className="model-link-filter">
          <input
            id={filterId}
            type="search"
            className="model-link-filter-input"
            placeholder="Filter by name"
            aria-label={`Filter ${title.toLowerCase()} by name`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {capped && (
            <p className="model-muted">
              Covers the first {formatCount(DATA_LIMIT)}{" "}
              items loaded; this behavior has more.
            </p>
          )}
        </div>
      )}
      {shown.length === 0
        ? <p className="model-muted model-link-none">No names match.</p>
        : (
          <ul className="version-list">
            {shown.map((link) => (
              <li key={link.to ? buildPath(link.to) : link.label}>
                {link.to
                  ? <RouteLink to={link.to}>{link.label}</RouteLink>
                  : link.label}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
