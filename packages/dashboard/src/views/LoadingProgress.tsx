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
import { useSwamp } from "../client/SwampProvider.tsx";
import { type LoadingStatus, loadingStatus } from "./loading_status.ts";

/** Says what a page is waiting for once a read outlasts the skeleton. */
export function LoadingProgress(
  { subject, onRetry }: { subject: string; onRetry: () => void },
) {
  const { connected } = useSwamp();
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <LoadingProgressNotice
      status={loadingStatus(startedAt, now, connected)}
      subject={subject}
      onRetry={onRetry}
    />
  );
}

export function LoadingProgressNotice(
  { status, subject, onRetry }: {
    status: LoadingStatus;
    subject: string;
    onRetry: () => void;
  },
) {
  if (status.kind === "quiet") return null;
  return (
    <div className="notice notice-info" role="status" aria-live="polite">
      {status.kind === "waiting-connection"
        ? <>Waiting for the connection to serve before fetching {subject}.</>
        : (
          <>
            Fetching {subject} · {status.seconds}s{" "}
            <button type="button" className="btn-sm" onClick={onRetry}>
              Retry
            </button>
          </>
        )}
    </div>
  );
}
