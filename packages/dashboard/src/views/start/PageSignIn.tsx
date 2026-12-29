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
import { useEffect, useState } from "react";
import {
  beginPageSignIn,
  type PageSignInCode,
  pollPageSignIn,
} from "./page_sign_in.ts";

/** only a web address is offered as a link */
function safeLink(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url : null;
}

export function PageSignIn(
  { token, onSignedIn, fetchFn = fetch, initialCode = null }: {
    token: string;
    onSignedIn: () => void;
    fetchFn?: typeof fetch;
    initialCode?: PageSignInCode | null;
  },
) {
  const [code, setCode] = useState<PageSignInCode | null>(initialCode);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (code === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      pollPageSignIn(fetchFn, token, code.pendingId)
        .then((result) => {
          if (!live) return;
          if (result.kind === "signed_in") {
            onSignedIn();
          } else if (result.kind === "pending") {
            timer = setTimeout(tick, code.intervalMs);
          } else {
            setCode(null);
            setMessage(
              result.kind === "expired"
                ? "The code expired before it was approved. Try again."
                : result.message,
            );
          }
        })
        .catch(() => {
          if (!live) return;
          setCode(null);
          setMessage("The sign-in stopped. Try again.");
        });
    };
    timer = setTimeout(tick, code.intervalMs);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [code, token, fetchFn, onSignedIn]);

  const begin = () => {
    setBusy(true);
    setMessage(null);
    beginPageSignIn(fetchFn, token)
      .then(setCode)
      .catch((error: unknown) =>
        setMessage(
          error instanceof Error ? error.message : "The sign-in did not start.",
        )
      )
      .finally(() => setBusy(false));
  };

  const link = code
    ? safeLink(code.verificationUriComplete ?? code.verificationUri)
    : null;
  return (
    <div className="login-card start-card">
      <h2>Sign in to use this page here</h2>
      <p className="start-lead">
        This swamp start runs on another machine. Sign in with the swamp-club
        account that machine is signed in as; no other account can use it.
      </p>
      {code
        ? (
          <>
            <p>Approve this code on swamp-club:</p>
            <p>
              <code className="start-signin-code">{code.userCode}</code>
            </p>
            {link && (
              <p>
                <a
                  className="start-link"
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open swamp-club to approve it
                </a>
              </p>
            )}
            <p className="start-note">Waiting for you to approve it…</p>
          </>
        )
        : (
          <div className="start-actions start-signin-actions">
            <button
              type="button"
              className="start-primary"
              disabled={busy}
              onClick={begin}
            >
              {busy ? "Starting…" : "Sign in with swamp-club"}
            </button>
          </div>
        )}
      {message && <p role="alert">{message}</p>}
    </div>
  );
}
