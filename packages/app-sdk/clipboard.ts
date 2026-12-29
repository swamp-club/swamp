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

import {
  type AppMessage,
  CLIPBOARD_MAX_CHARS,
  type ClipboardWriteOutcome,
  type ClipboardWriteResult,
} from "./bridge.ts";

/** The capability that lets the dashboard copy text for an app. */
export const CLIPBOARD_CAPABILITY = "clipboard:write";

export type ClipboardDecision =
  | { readonly allowed: true }
  | {
    readonly allowed: false;
    readonly outcome: "denied" | "too_large" | "no_action";
    readonly reason: string;
  };

/** The broker and the mock host both answer a copy with this. */
export function decideClipboardWrite(
  grant: { readonly capabilities: readonly string[] },
  text: string,
  personActed: boolean,
): ClipboardDecision {
  if (!grant.capabilities.includes(CLIPBOARD_CAPABILITY)) {
    return {
      allowed: false,
      outcome: "denied",
      reason: "This app was not approved to copy to the clipboard.",
    };
  }
  if (text.length > CLIPBOARD_MAX_CHARS) {
    return {
      allowed: false,
      outcome: "too_large",
      reason:
        `A copy holds at most ${CLIPBOARD_MAX_CHARS} characters; this one has ${text.length}.`,
    };
  }
  if (!personActed) {
    return {
      allowed: false,
      outcome: "no_action",
      reason:
        "A copy must follow a click or key press in the app, and this one did not.",
    };
  }
  return { allowed: true };
}

/** The bridge as copying sees it; the host answers by request id. */
export interface ClipboardChannel {
  /** False when the host cannot copy for apps (an older dashboard). */
  readonly supported: boolean;
  post(message: AppMessage): void;
  listen(handler: (message: ClipboardWriteResult) => void): () => void;
}

/** Why a copy put nothing on the clipboard. */
export class ClipboardWriteError extends Error {
  readonly code: Exclude<ClipboardWriteOutcome, "copied">;

  constructor(code: ClipboardWriteError["code"], message: string) {
    super(message);
    this.name = "ClipboardWriteError";
    this.code = code;
  }
}

let sequence = 0;

/**
 * Asks the dashboard to copy `text`. Call it from a click or key handler: the
 * request is posted before this returns, while the browser still counts the
 * person's action.
 */
export function copyText(
  channel: ClipboardChannel,
  text: string,
): Promise<void> {
  if (!channel.supported) {
    return Promise.reject(
      new ClipboardWriteError(
        "unsupported",
        "This dashboard cannot copy for apps. Upgrade swamp.",
      ),
    );
  }
  const id = `clipboard:${++sequence}`;
  const result = new Promise<void>((resolve, reject) => {
    const unlisten = channel.listen((message) => {
      if (message.id !== id) return;
      unlisten();
      if (message.outcome === "copied") {
        resolve();
        return;
      }
      reject(
        new ClipboardWriteError(
          message.outcome,
          message.reason ?? `Copy ${message.outcome}.`,
        ),
      );
    });
  });
  channel.post({ kind: "clipboard-write", id, text });
  return result;
}
