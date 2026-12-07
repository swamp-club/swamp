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

/** The capability that lets an app read the repository files its `files:` patterns match. */
export const FILES_CAPABILITY = "files:read";

export const FILE_READ_REQUEST = "file.read";
export const FILE_LIST_REQUEST = "file.list";

/** One read, text or bytes; a larger file is refused, never cut. */
export const FILE_READ_MAX_BYTES = 2 * 1024 * 1024;
export const FILE_LIST_MAX_ENTRIES = 5000;
/** Entries a listing may look at before it stops and says it is truncated. */
export const FILE_LIST_MAX_VISITED = 50_000;
export const FILES_MAX_PATTERNS = 50;
export const FILE_PATTERN_MAX_LENGTH = 200;
export const FILE_PATH_MAX_LENGTH = 1024;
/** File requests one connection may have in flight; a read holds up to the cap in memory. */
export const FILE_READS_IN_FLIGHT = 8;

export type RepoPathCheck =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

// a name ending in a dot or space, a stream (name:stream) or an 8.3 short name
// (GIT~1) can open another file on Windows, so no such spelling is accepted
function segmentProblem(segment: string): string | null {
  if (segment === "") return "has an empty segment";
  if (segment === "." || segment === "..") return "has a . or .. segment";
  if (
    [...segment].some((c) => c < " " || c === "\u007f") ||
    /[\\:]/.test(segment)
  ) {
    return "has a control character, backslash or colon";
  }
  if (/[. ]$/.test(segment)) return "has a segment ending in a dot or space";
  if (/~\d/.test(segment)) return "has a segment shaped like a short name";
  return null;
}

/**
 * The one spelling serve reads. Anything else is refused rather than
 * rewritten, so the path a pattern matched is the path read.
 */
export function checkRepoPath(path: unknown): RepoPathCheck {
  if (typeof path !== "string" || path === "") {
    return { ok: false, reason: "A file path must be a non-empty string." };
  }
  if (path.length > FILE_PATH_MAX_LENGTH) {
    return {
      ok: false,
      reason: `A file path may be at most ${FILE_PATH_MAX_LENGTH} characters.`,
    };
  }
  if (path.startsWith("/")) {
    return {
      ok: false,
      reason: "A file path is relative to the repository root.",
    };
  }
  for (const segment of path.split("/")) {
    const problem = segmentProblem(segment);
    if (problem !== null) {
      return { ok: false, reason: `The file path ${problem}.` };
    }
  }
  return { ok: true, path };
}

const SECRET_NAMES: readonly RegExp[] = [
  /^\.env$/,
  /^\.env\./,
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /^\.npmrc$/,
  /^\.netrc$/,
  /^\.pgpass$/,
];

/**
 * Why a checked path is never served, or null. Compared without case, since
 * on macOS and Windows `.GIT/config` opens `.git/config`.
 */
export function excludedReason(path: string): string | null {
  const segments = path.toLowerCase().split("/");
  if (segments.some((s) => s === ".git" || s === ".swamp")) {
    return "Files under .git and .swamp are never served.";
  }
  // .swamp.yaml can hold a datastore token typed in directly
  if (segments.some((s) => s.startsWith(".swamp"))) {
    return "Swamp's own files (.swamp.yaml and other .swamp names) are never served.";
  }
  if (segments[0] === "vaults") {
    return "Files under vaults/ are never served.";
  }
  if (segments.some((s) => SECRET_NAMES.some((name) => name.test(s)))) {
    return "Secret files (.env, keys, certificates, credentials) are never served.";
  }
  return null;
}

function isWildcard(segment: string): boolean {
  return segment.includes("*") || segment.includes("?");
}

/** Why a `files:` pattern is not accepted, or null. */
export function patternProblem(pattern: unknown): string | null {
  if (typeof pattern !== "string" || pattern === "") {
    return "A pattern must be a non-empty string.";
  }
  if (pattern.length > FILE_PATTERN_MAX_LENGTH) {
    return `A pattern may be at most ${FILE_PATTERN_MAX_LENGTH} characters.`;
  }
  if (pattern.startsWith("/")) {
    return "A pattern is relative to the repository root.";
  }
  if (/[[\]{}!]/.test(pattern)) {
    return "A pattern may use only *, ** and ? as wildcards.";
  }
  const segments = pattern.split("/");
  for (const segment of segments) {
    if (segment.includes("**") && segment !== "**") {
      return "** must be a whole segment, as in docs/**/*.md.";
    }
    const problem = segmentProblem(segment);
    if (problem !== null) return `The pattern ${problem}.`;
  }
  // the literal part alone decides when every match would be excluded
  const literal: string[] = [];
  for (const segment of segments) {
    if (isWildcard(segment)) break;
    literal.push(segment);
  }
  if (literal.length > 0) {
    const reason = excludedReason(literal.join("/"));
    if (reason !== null) {
      return `The pattern matches only excluded files. ${reason}`;
    }
  }
  return null;
}

// two pointers with the last star saved, so a crafted pattern costs at most
// its length times the name's, never a backtracking regex's exponential time
function matchesSegment(name: string, glob: string): boolean {
  let n = 0;
  let g = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (g < glob.length && (glob[g] === "?" || glob[g] === name[n])) {
      n++;
      g++;
    } else if (g < glob.length && glob[g] === "*") {
      star = g++;
      resume = n;
    } else if (star !== -1) {
      g = star + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  while (g < glob.length && glob[g] === "*") g++;
  return g === glob.length;
}

/** `*` and `?` stay within a segment; `**` spans any number of them, none included. */
export function matchesPattern(path: string, pattern: string): boolean {
  const parts = path.split("/");
  const globs = pattern.split("/");

  // memoised over (glob, part) so repeated ** stays polynomial
  const memo = new Map<number, boolean>();
  const match = (gi: number, pi: number): boolean => {
    const key = gi * (parts.length + 1) + pi;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (gi === globs.length) {
      result = pi === parts.length;
    } else if (globs[gi] === "**") {
      result = match(gi + 1, pi) || (pi < parts.length && match(gi, pi + 1));
    } else {
      result = pi < parts.length && matchesSegment(parts[pi], globs[gi]) &&
        match(gi + 1, pi + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

export function matchesAnyPattern(
  path: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => matchesPattern(path, pattern));
}

/** Whether a file below `dir` could match, so a listing never walks a folder it cannot use. */
export function patternReachesBelow(dir: string, pattern: string): boolean {
  if (dir === "") return true;
  const parts = dir.split("/");
  const globs = pattern.split("/");
  for (let i = 0; i < parts.length; i++) {
    if (i >= globs.length - 1) return globs[i] === "**";
    if (globs[i] === "**") return true;
    if (!matchesSegment(parts[i], globs[i])) return false;
  }
  return true;
}

/** The folder a listing starts from: the pattern's segments before its first wildcard. */
export function patternRoot(pattern: string): string {
  const literal: string[] = [];
  const globs = pattern.split("/");
  for (const segment of globs.slice(0, -1)) {
    if (isWildcard(segment)) break;
    literal.push(segment);
  }
  return literal.join("/");
}

export type FileRequestDecision =
  | { readonly allowed: true; readonly payload: Record<string, unknown> }
  | { readonly allowed: false; readonly reason: string };

/**
 * Decides a file request against an app's patterns and returns the only
 * payload to send on: the checked path, or the patterns it may list.
 */
export function decideFileRequest(
  patterns: readonly string[],
  type: string,
  payload: unknown,
): FileRequestDecision {
  const fields = (payload ?? {}) as Record<string, unknown>;
  if (type === FILE_READ_REQUEST) {
    const checked = checkRepoPath(fields.path);
    if (!checked.ok) return { allowed: false, reason: checked.reason };
    const excluded = excludedReason(checked.path);
    if (excluded !== null) return { allowed: false, reason: excluded };
    if (!matchesAnyPattern(checked.path, patterns)) {
      return {
        allowed: false,
        reason:
          `This app may not read ${checked.path}: no files: pattern in its app.yaml matches it.`,
      };
    }
    const out: Record<string, unknown> = { path: checked.path };
    if (fields.encoding === "text" || fields.encoding === "bytes") {
      out.encoding = fields.encoding;
    }
    if (typeof fields.ifDigest === "string") out.ifDigest = fields.ifDigest;
    return { allowed: true, payload: out };
  }
  if (type === FILE_LIST_REQUEST) {
    const asked = fields.patterns;
    if (asked === undefined) {
      if (patterns.length === 0) {
        return {
          allowed: false,
          reason: "This app declares no files: patterns.",
        };
      }
      return { allowed: true, payload: { patterns: [...patterns] } };
    }
    if (
      !Array.isArray(asked) || asked.length === 0 ||
      asked.length > FILES_MAX_PATTERNS
    ) {
      return {
        allowed: false,
        reason:
          `patterns must list 1 to ${FILES_MAX_PATTERNS} of this app's files: patterns.`,
      };
    }
    for (const pattern of asked) {
      if (typeof pattern !== "string" || !patterns.includes(pattern)) {
        return {
          allowed: false,
          reason: `This app may not list ${
            String(pattern)
          }: it is not one of its files: patterns.`,
        };
      }
    }
    return { allowed: true, payload: { patterns: [...new Set(asked)] } };
  }
  return { allowed: false, reason: `${type} is not a file request.` };
}
