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
  DOWNLOAD_MAX_BYTES,
  type DownloadOutcome,
  type DownloadResult,
} from "./bridge.ts";

/** The capability that lets the dashboard start a download for an app. */
export const DOWNLOADS_CAPABILITY = "downloads:write";

const TEXT = "text/plain";
const YAML = "application/yaml";
const JPEG = "image/jpeg";
const GZIP = "application/gzip";

/** What an app may offer; html, svg, scripts and executables run when opened, so they stay out. */
const TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  json: "application/json",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: TEXT,
  log: TEXT,
  md: "text/markdown",
  xml: "application/xml",
  yaml: YAML,
  yml: YAML,
  pdf: "application/pdf",
  png: "image/png",
  jpg: JPEG,
  jpeg: JPEG,
  webp: "image/webp",
  zip: "application/zip",
  gz: GZIP,
  tgz: GZIP,
  tar: "application/x-tar",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** File systems hold names of 255 bytes; this leaves room for a browser's " (1)". */
const MAX_STEM_BYTES = 200;
const MAX_NAME_READ = 4096;

const RESERVED_ON_WINDOWS =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

export interface DownloadFile {
  readonly name: string;
  readonly type: string;
}

/** The only name a download may use, with the content type its extension gives; null when refused. */
export function safeDownloadName(name: string): DownloadFile | null {
  const last = name.slice(-MAX_NAME_READ).split(/[/\\]/).at(-1) ?? "";
  const clean = last
    // \p{C} covers control, bidi and zero-width characters and lone surrogates
    .replace(/[\p{C}\p{Zl}\p{Zp}<>:"|?*]/gu, "")
    .replace(/^[\s.]+/, "")
    .replace(/[\s.]+$/, "");
  const dot = clean.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = clean.slice(dot + 1).toLowerCase();
  if (!Object.hasOwn(TYPE_BY_EXTENSION, extension)) return null;
  const stem = clean.slice(0, dot);
  const reserved = RESERVED_ON_WINDOWS.test(stem.split(".")[0].trim());
  return {
    name: `${capBytes(reserved ? `_${stem}` : stem)}.${extension}`,
    type: TYPE_BY_EXTENSION[extension],
  };
}

function capBytes(text: string): string {
  const encoder = new TextEncoder();
  let kept = "";
  let bytes = 0;
  for (const character of text) {
    bytes += encoder.encode(character).length;
    if (bytes > MAX_STEM_BYTES) break;
    kept += character;
  }
  return kept;
}

export type DownloadDecision =
  | { readonly allowed: true; readonly file: DownloadFile }
  | {
    readonly allowed: false;
    readonly outcome: "denied" | "too_large" | "refused_name" | "no_action";
    readonly reason: string;
  };

function tooLarge(size: string): string {
  return `A download holds at most ${DOWNLOAD_MAX_BYTES} bytes; this one has ${size}.`;
}

/** The broker and the mock host both answer a download with this, and start it under `file` alone. */
export function decideDownload(
  grant: { readonly capabilities: readonly string[] },
  request: { readonly name: string; readonly bytes: ArrayBuffer },
  mayStart: boolean,
): DownloadDecision {
  if (!grant.capabilities.includes(DOWNLOADS_CAPABILITY)) {
    return {
      allowed: false,
      outcome: "denied",
      reason: "This app was not approved to offer downloads.",
    };
  }
  if (request.bytes.byteLength > DOWNLOAD_MAX_BYTES) {
    return {
      allowed: false,
      outcome: "too_large",
      reason: tooLarge(String(request.bytes.byteLength)),
    };
  }
  const file = safeDownloadName(request.name);
  if (file === null) {
    return {
      allowed: false,
      outcome: "refused_name",
      reason: `A download needs a file name ending in one of: ${
        Object.keys(TYPE_BY_EXTENSION).join(", ")
      }.`,
    };
  }
  if (!mayStart) {
    return {
      allowed: false,
      outcome: "no_action",
      reason:
        "A download must follow a click or key press in the app, at most one each second.",
    };
  }
  return { allowed: true, file };
}

/** The bridge as downloads see it; the host answers by request id. */
export interface DownloadChannel {
  /** False when the host cannot start downloads for apps (an older dashboard). */
  readonly supported: boolean;
  post(message: AppMessage): void;
  listen(handler: (message: DownloadResult) => void): () => void;
}

/** Why no download started. */
export class SaveFileError extends Error {
  readonly code: Exclude<DownloadOutcome, "started">;

  constructor(code: SaveFileError["code"], message: string) {
    super(message);
    this.name = "SaveFileError";
    this.code = code;
  }
}

export interface SaveFile {
  /** Its extension decides the content type; see the app guide for those allowed. */
  readonly name: string;
  /** Text is saved as UTF-8. */
  readonly data: string | Uint8Array | ArrayBuffer;
}

let sequence = 0;

/**
 * Asks the dashboard to download a file. Call it from a click or key handler:
 * the request is posted before this returns, while the browser still counts the
 * person's action. Resolves once the browser has the file; whether the person
 * keeps it is never known.
 */
export function saveFile(
  channel: DownloadChannel,
  { name, data }: SaveFile,
): Promise<void> {
  if (!channel.supported) {
    return Promise.reject(
      new SaveFileError(
        "unsupported",
        "This dashboard cannot start downloads for apps. Upgrade swamp.",
      ),
    );
  }
  // UTF-8 is never shorter than the string, so neither case copies an oversized file
  const least = typeof data === "string" ? data.length : data.byteLength;
  if (least > DOWNLOAD_MAX_BYTES) {
    return Promise.reject(
      new SaveFileError("too_large", tooLarge(`at least ${least}`)),
    );
  }
  const bytes = typeof data === "string"
    ? new TextEncoder().encode(data).buffer
    : data instanceof ArrayBuffer
    ? data
    : new Uint8Array(data).buffer;
  const id = `download:${++sequence}`;
  const result = new Promise<void>((resolve, reject) => {
    const unlisten = channel.listen((message) => {
      if (message.id !== id) return;
      unlisten();
      if (message.outcome === "started") {
        resolve();
        return;
      }
      reject(
        new SaveFileError(
          message.outcome,
          message.reason ?? `Download ${message.outcome}.`,
        ),
      );
    });
  });
  channel.post({ kind: "download", id, name, bytes });
  return result;
}
