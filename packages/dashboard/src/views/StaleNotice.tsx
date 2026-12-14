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
import { RouteLink } from "../components/RouteLink.tsx";
import type { RouteState } from "../routes.ts";
import type { StaleNoticeText } from "./stale_notice.ts";

export function StaleNotice(
  { text, to }: { text: StaleNoticeText; to: RouteState },
) {
  // one message element: .notice is a flex row, so loose <code> would split it
  return (
    <div className="notice notice-warning">
      <span>
        <StaleMessage text={text} />
      </span>
      <RouteLink to={to}>{linkLabel(text)} &rarr;</RouteLink>
    </div>
  );
}

function StaleMessage({ text }: { text: StaleNoticeText }) {
  switch (text.kind) {
    case "plain":
      return <>Viewing v{text.current} · latest is v{text.latest}</>;
    case "same-method":
      return (
        <>
          Viewing v{text.current} · latest is v{text.latest}, also from{" "}
          <code>{text.methodName}</code>
        </>
      );
    case "other-method":
      return (
        <>
          Viewing v{text.current} from{" "}
          <code>{text.currentMethod}</code>. The latest version of{" "}
          {text.reportName}, v{text.latest}, was written by{" "}
          <code>{text.latestMethod}</code>, a different method.
        </>
      );
    case "method-unrecorded":
      return (
        <>
          Viewing v{text.current}{" "}
          · latest is v{text.latest}, from a method that was not recorded; every
          method of the behavior writes this report.
        </>
      );
  }
}

function linkLabel(text: StaleNoticeText): string {
  switch (text.kind) {
    case "plain":
    case "same-method":
      return "View latest";
    case "other-method":
      return `Latest ${text.reportName} · ${text.latestMethod} · v${text.latest}`;
    case "method-unrecorded":
      return `Latest ${text.reportName} · v${text.latest}`;
  }
}
