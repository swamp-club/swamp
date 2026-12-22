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

import { shellWord } from "./shell_word.ts";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { StartClient } from "./client.ts";
import { copyText } from "../../components/clipboard.ts";
import {
  brokenFileLines,
  canOpenWorkspace,
  groupByWorkspace,
  isCancelledSearch,
  LatestRequest,
  resultCountLine,
  SEARCH_QUERY_MAX,
  searchPayload,
  type SearchReply,
  type SearchResult,
  skippedLines,
  truncationLine,
} from "./behavior_search.ts";
import { ErrorBox, errorMessage } from "./parts.tsx";

/** How long typing must pause before the search runs on its own. */
const SEARCH_PAUSE_MS = 400;

// Definition text comes from other repos: every value below is a text child,
// never markup, a link or an image source, and none of it reaches a task.

/** One search's reply: results grouped by workspace, then the footer. */
export function BehaviorSearchResults(
  { reply, registered, disabled, onOpen, plain = false }: {
    reply: SearchReply;
    registered: readonly string[];
    disabled: boolean;
    /** opens a workspace, and names the behavior when one row asked */
    onOpen: (workspace: string, behavior?: string) => void;
    /** the guided flow: no folders or trust badges, and each row can be used */
    plain?: boolean;
  },
) {
  const groups = groupByWorkspace(reply.results);
  const skipped = skippedLines(reply);
  const broken = brokenFileLines(reply);
  const truncated = truncationLine(reply);
  return (
    <div className="start-search-results">
      <p className="start-search-count" role="status">
        {resultCountLine(reply)}
        {reply.query
          ? (
            <>
              {" "}for <code>{reply.query}</code>
            </>
          )
          : null}
      </p>
      {groups.length === 0 && (
        <p className="start-search-empty">
          No behaviors match{reply.query
            ? (
              <>
                {" "}
                <code>{reply.query}</code>
              </>
            )
            : null} in any workspace searched.
        </p>
      )}
      {groups.map((group) => (
        <section
          key={group.workspace}
          className="start-search-group"
          aria-label={`Workspace ${group.workspace}`}
        >
          <div className="start-search-group-head">
            <b className="start-search-ws">{group.workspace}</b>
            {!plain && !group.trusted && (
              <span className="start-search-untrusted">untrusted</span>
            )}
            {!plain && (
              <span className="start-search-folder">{group.folder}</span>
            )}
            {canOpenWorkspace(group.workspace, registered)
              ? (
                <button
                  type="button"
                  className="start-secondary start-small"
                  aria-label={`Open ${group.workspace}`}
                  disabled={disabled}
                  onClick={() => onOpen(group.workspace)}
                >
                  {plain ? "Open workspace" : "Open"}
                </button>
              )
              : (
                <span className="start-search-gone">
                  No longer registered
                </span>
              )}
          </div>
          <ul className="start-search-rows">
            {group.results.map((result) => (
              plain
                ? (
                  <PlainRow
                    key={result.id}
                    result={result}
                    canOpen={canOpenWorkspace(group.workspace, registered)}
                    disabled={disabled}
                    onOpen={() => onOpen(group.workspace, result.name)}
                  />
                )
                : <ResultRow key={result.id} result={result} />
            ))}
          </ul>
        </section>
      ))}
      {(skipped.length > 0 || broken.length > 0 || truncated) && (
        <div className="start-search-footer">
          {skipped.length > 0 && (
            <FooterList title="Skipped workspaces:" lines={skipped} />
          )}
          {broken.length > 0 && (
            <FooterList title="Unreadable definition files:" lines={broken} />
          )}
          {truncated && <p>{truncated}</p>}
        </div>
      )}
    </div>
  );
}

function ResultRow({ result }: { result: SearchResult }) {
  const tags = Object.entries(result.tags);
  return (
    <li className="start-search-row">
      <span className="start-search-name">{result.name}</span>
      <span className="start-search-type">
        {result.typeVersion
          ? `${result.type}@${result.typeVersion}`
          : result.type}
      </span>
      {result.description && (
        <p className="start-search-desc">{result.description}</p>
      )}
      {tags.length > 0 && (
        <ul className="start-search-tags" aria-label="Tags">
          {tags.map(([key, value]) => <li key={key}>{`${key}=${value}`}</li>)}
        </ul>
      )}
      {result.methods && result.methods.length > 0 && (
        <p className="start-search-methods">
          Methods: {result.methods.join(", ")}
        </p>
      )}
    </li>
  );
}

/** the rerun command for a behavior, run from anywhere */
export function rerunCommand(
  result: SearchResult,
): { shown: string; copied: string } | null {
  // a method the definition configures is the one it was built to run
  const method = result.methodOverrides[0] ?? result.methods?.[0];
  if (!method) return null;
  const shown = `swamp behavior run ${result.name} ${method}`;
  return {
    shown,
    copied: `swamp behavior run ${shellWord(result.name)} ${
      shellWord(method)
    } --repo-dir ${shellWord(result.workspace.folder)}`,
  };
}

export function CopyCommand(
  { command }: { command: { shown: string; copied: string } },
) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="start-search-cmd">
      <code>{command.shown}</code>
      <button
        type="button"
        className="start-link"
        onClick={() =>
          void copyText(command.copied).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

function PlainRow(
  { result, canOpen, disabled, onOpen }: {
    result: SearchResult;
    canOpen: boolean;
    disabled: boolean;
    onOpen: () => void;
  },
) {
  const command = rerunCommand(result);
  return (
    <li className="start-search-row">
      <span className="start-search-name">{result.name}</span>
      {result.description && (
        <p className="start-search-desc">{result.description}</p>
      )}
      {command && <CopyCommand command={command} />}
      {canOpen && (
        <button
          type="button"
          className="start-link start-search-see"
          disabled={disabled}
          onClick={onOpen}
        >
          See it in its workspace
        </button>
      )}
    </li>
  );
}

function FooterList({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div>
      <p className="start-search-footer-title">{title}</p>
      <ul>
        {lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </div>
  );
}

/**
 * Searches behaviors across registered workspaces through
 * `start.behaviors.search`, on submit and once typing pauses.
 */
export function BehaviorSearchPanel(
  { client, workspaces, disabled, onOpen, plain = false }: {
    client: StartClient;
    /** The registered workspace names the screen already loaded. */
    workspaces: readonly string[];
    disabled: boolean;
    onOpen: (workspace: string, behavior?: string) => void;
    /** the guided flow's plainer wording */
    plain?: boolean;
  },
) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState("");
  const [reply, setReply] = useState<SearchReply | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [latest] = useState(() => new LatestRequest());
  useEffect(() => {
    latest.attach();
    return () => latest.detach();
  }, [latest]);
  // A pick the registry no longer holds falls back to every workspace.
  const workspace = workspaces.includes(picked) ? picked : "";

  const search = useCallback(async (text: string, scope: string) => {
    const token = latest.next();
    setSearching(true);
    setError(null);
    try {
      const next = await client.request<SearchReply>(
        "start.behaviors.search",
        searchPayload(text, scope),
      );
      if (latest.isLatest(token)) setReply(next);
    } catch (err) {
      if (latest.isLatest(token) && !isCancelledSearch(err)) {
        setReply(null);
        setError(errorMessage(err, "Couldn't search your workspaces."));
      }
    } finally {
      if (latest.isLatest(token)) setSearching(false);
    }
  }, [client, latest]);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (query.trim() === "") return;
    timer.current = setTimeout(
      () => void search(query, workspace),
      SEARCH_PAUSE_MS,
    );
    return () => clearTimeout(timer.current);
  }, [query, workspace, search]);

  // An empty query is allowed here: it lists every behavior, up to the cap.
  const submit = (e: FormEvent) => {
    e.preventDefault();
    clearTimeout(timer.current);
    void search(query, workspace);
  };

  return (
    <div className="start-search">
      <form className="start-search-form" role="search" onSubmit={submit}>
        <input
          className="start-input"
          type="search"
          aria-label="Search behaviors"
          aria-describedby="start-search-hint"
          value={query}
          maxLength={SEARCH_QUERY_MAX}
          placeholder={plain
            ? "e.g. certificates, disk, staging"
            : "aws type:command/shell tag:env=prod"}
          onChange={(e) => setQuery(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <select
          className="start-search-select"
          aria-label="Workspace to search"
          value={workspace}
          onChange={(e) => {
            const next = e.target.value;
            setPicked(next);
            // A typed query searches again on its own once typing pauses.
            if (reply !== null && query.trim() === "") void search(query, next);
          }}
        >
          <option value="">All workspaces</option>
          {workspaces.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
        <button type="submit" className="start-primary start-small">
          Search
        </button>
      </form>
      <p id="start-search-hint" className="start-hint">
        {plain ? "Matches behavior names, descriptions and tags." : (
          <>
            Free text, plus <code>type:</code>, <code>tag:</code> and{" "}
            <code>workspace:</code> filters.
          </>
        )}
      </p>
      <ErrorBox message={error} />
      {searching && (
        <div className="login-waiting" role="status">
          <div className="login-spinner" />
          Searching your workspaces…
        </div>
      )}
      {reply
        ? (
          <BehaviorSearchResults
            reply={reply}
            registered={workspaces}
            disabled={disabled}
            onOpen={onOpen}
            plain={plain}
          />
        )
        : !searching && !error && (
          <p className="start-hint">
            Results show up here, grouped by workspace.
          </p>
        )}
    </div>
  );
}
