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

import type { CeilingDocument } from "../../../domain/access/ceiling.ts";

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

const STYLE = `
:root { color-scheme: light dark; --fg: #1d1d1b; --bg: #fafaf7; --muted: #5d5d58; --accent: #2f6d3a; --warn: #8a4b00; --line: #d9d9d2; }
@media (prefers-color-scheme: dark) { :root { --fg: #ecece6; --bg: #171716; --muted: #a5a59e; --accent: #7cc48a; --warn: #f0b060; --line: #3a3a37; } }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
main { max-width: 34rem; margin: 3rem auto; padding: 0 16px; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; }
p, li { color: var(--fg); }
.muted { color: var(--muted); font-size: .9rem; }
.warn { color: var(--warn); }
ul { padding-left: 1.2rem; }
code { font-size: .9em; }
.host { display: block; overflow-wrap: anywhere; }
button, a.button { display: inline-block; font: inherit; padding: .6rem 1rem; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--bg); text-decoration: none; cursor: pointer; }
button.secondary, a.button.secondary { background: transparent; color: var(--accent); margin-left: .5rem; }
section { border-top: 1px solid var(--line); margin-top: 1.5rem; padding-top: 1rem; }
[hidden] { display: none !important; }
`;

export function pageHeaders(): HeadersInit {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": [
      "default-src 'none'",
      `style-src 'unsafe-inline'`,
      "script-src 'none'",
      "connect-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; "),
  };
}

/** a refusal before the app's redirect is known good: nothing may redirect */
export function errorPage(
  status: number,
  title: string,
  message: string,
): Response {
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign-in refused</title><style>${STYLE}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<p class="muted">You can close this window.</p></main></body></html>`;
  return new Response(body, { status, headers: pageHeaders() });
}

/** a refusal after the redirect is known good: the member reads why, then goes back */
export function refusalPage(
  status: number,
  title: string,
  message: string,
  backUrl: string,
): Response {
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign-in refused</title><style>${STYLE}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>
<p><a class="button" href="${
    escapeHtml(backUrl)
  }">Back to the app</a></p></main></body></html>`;
  return new Response(body, { status, headers: pageHeaders() });
}

export interface WaitPageInput {
  readonly appName: string;
  readonly redirectHost: string;
  readonly localOnly: boolean;
  readonly serveHost: string;
  readonly ceiling: CeilingDocument;
  readonly consentUrl: string;
  /** where Cancel takes the member: the app's redirect with access_denied */
  readonly cancelUrl: string;
}

function ceilingLines(ceiling: CeilingDocument): string {
  return ceiling.ceiling.map((entry) =>
    `<li><code>${escapeHtml(entry.resource)}</code>: ${
      escapeHtml(entry.actions.join(", "))
    }</li>`
  ).join("");
}

/** no script: consent opens in this tab and swamp-club sends the member back */
export function waitPage(input: WaitPageInput): Response {
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to swamp serve</title><style>${STYLE}</style></head>
<body><main>
<h1>${escapeHtml(input.appName)} wants to act as you on ${
    escapeHtml(input.serveHost)
  }</h1>
<p>Once you approve it will be sent back to <strong class="host">${
    escapeHtml(input.redirectHost)
  }</strong></p>
${
    input.localOnly
      ? `<p class="warn">This app runs on your own computer (it returns to localhost). Approve only if you started this sign-in yourself.</p>`
      : ""
  }
<p>It may do at most this, and never more than your own grants allow:</p>
<ul>${ceilingLines(input.ceiling)}</ul>
<section>
<p>Approve it on swamp-club in this browser. You'll come back here and on to the app.</p>
<p><a class="button" href="${
    escapeHtml(input.consentUrl)
  }">Continue to swamp-club</a>
<a class="button secondary" href="${escapeHtml(input.cancelUrl)}">Cancel</a></p>
</section>
</main></body></html>`;
  return new Response(body, { status: 200, headers: pageHeaders() });
}
