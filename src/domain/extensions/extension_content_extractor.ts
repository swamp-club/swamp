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

import { relative, SEPARATOR } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { normalizeBehaviorTask } from "../workflows/step_task.ts";
import type {
  ExtensionContentMetadata,
  ExtractedArgument,
  ExtractedAuditSink,
  ExtractedDatastore,
  ExtractedExtension,
  ExtractedFile,
  ExtractedMethod,
  ExtractedModel,
  ExtractedReport,
  ExtractedResource,
  ExtractedVault,
  ExtractedWebhook,
  ExtractedWorkflow,
  ExtractedWorkflowJob,
  ExtractedWorkflowStep,
} from "./extension_content.ts";
import { MARKED_SENSITIVE } from "@swamp-club/extension-scoring/secret-docs";

/**
 * refuses a symlink: the safety gate refuses it later, and what its target
 * declares must not reach the content-collective check, which quotes it
 */
async function readSourceText(path: string): Promise<string> {
  if ((await Deno.lstat(path)).isSymlink) {
    throw new Error("symlinked source");
  }
  return await Deno.readTextFile(path);
}

/**
 * relative to dir with forward slashes on every OS, so a Windows push sends
 * what macOS and Linux send
 */
export function contentFileName(dir: string, filePath: string): string {
  const rel = relative(dir, filePath);
  return SEPARATOR === "/" ? rel : rel.split(SEPARATOR).join("/");
}

/**
 * extraction is best-effort: files that fail to read or parse are skipped and
 * partial results returned
 */
export async function extractContentMetadata(
  modelFiles: string[],
  modelsDir: string,
  workflowFiles: Array<{ sourcePath: string; archiveName: string }>,
  vaultFiles: string[] = [],
  vaultsDir = "",
  datastoreFiles: string[] = [],
  datastoresDir = "",
  reportFiles: string[] = [],
  reportsDir = "",
  webhookFiles: string[] = [],
  webhooksDir = "",
  auditSinkFiles: string[] = [],
  auditSinksDir = "",
): Promise<ExtensionContentMetadata> {
  const models: ExtractedModel[] = [];
  const extensions: ExtractedExtension[] = [];
  const workflows: ExtractedWorkflow[] = [];
  const vaults: ExtractedVault[] = [];
  const datastores: ExtractedDatastore[] = [];
  const reports: ExtractedReport[] = [];
  const webhooks: ExtractedWebhook[] = [];
  const auditSinks: ExtractedAuditSink[] = [];

  for (const filePath of modelFiles) {
    try {
      const content = await readSourceText(filePath);
      const model = extractModelFromSource(content, filePath, modelsDir);
      if (model) {
        models.push(model);
      } else {
        const ext = extractExtensionFromSource(content, filePath, modelsDir);
        if (ext) {
          extensions.push(ext);
        }
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }

  for (const wf of workflowFiles) {
    try {
      const content = await readSourceText(wf.sourcePath);
      const workflow = extractWorkflowFromYaml(content, wf.archiveName);
      if (workflow) {
        workflows.push(workflow);
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }

  for (const filePath of vaultFiles) {
    try {
      const content = await readSourceText(filePath);
      const vault = extractVaultFromSource(content, filePath, vaultsDir);
      if (vault) {
        vaults.push(vault);
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }

  for (const filePath of datastoreFiles) {
    try {
      const content = await readSourceText(filePath);
      const ds = extractDatastoreFromSource(
        content,
        filePath,
        datastoresDir,
      );
      if (ds) {
        datastores.push(ds);
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }

  for (const filePath of reportFiles) {
    try {
      const content = await readSourceText(filePath);
      const report = extractReportFromSource(content, filePath, reportsDir);
      if (report) {
        reports.push(report);
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }

  for (const filePath of webhookFiles) {
    try {
      const content = await readSourceText(filePath);
      const webhook = extractWebhookFromSource(content, filePath, webhooksDir);
      if (webhook) {
        webhooks.push(webhook);
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }
  for (const filePath of auditSinkFiles) {
    try {
      const content = await readSourceText(filePath);
      const auditSink = extractAuditSinkFromSource(
        content,
        filePath,
        auditSinksDir,
      );
      if (auditSink) {
        auditSinks.push(auditSink);
      }
    } catch {
      // Non-fatal: skip files that can't be read or parsed
    }
  }

  return {
    models,
    extensions,
    workflows,
    vaults,
    datastores,
    reports,
    webhooks,
    auditSinks,
    skills: [],
  };
}

function extractModelFromSource(
  content: string,
  filePath: string,
  modelsDir: string,
): ExtractedModel | null {
  const type = extractModelType(content);
  if (!type) return null;

  const version = extractModelVersion(content);
  if (!version) return null;

  const globalArguments = extractGlobalArguments(content);
  const methods = modelMethodListing(content).methods;
  const resources = extractResources(content);
  const files = extractFiles(content);

  return {
    fileName: contentFileName(modelsDir, filePath),
    type,
    version,
    globalArguments,
    methods,
    resources,
    files,
  };
}

function extractExtensionFromSource(
  content: string,
  filePath: string,
  modelsDir: string,
): ExtractedExtension | null {
  const extension = extensionExport(content);
  if (!extension) return null;

  return {
    fileName: contentFileName(modelsDir, filePath),
    extendsType: extension.extendsType,
    methods: extensionMethodListing(extension.body, content).methods,
    resources: extractResources(extension.body),
  };
}

function extensionExport(
  content: string,
): { body: string; extendsType: string } | null {
  const extensionMatch = content.match(
    /export\s+const\s+extension\s*=\s*\{/,
  );
  if (!extensionMatch || extensionMatch.index === undefined) return null;

  const bodyStart = extensionMatch.index + extensionMatch[0].length;
  const body = extractBalancedBraces(content, bodyStart);
  if (!body) return null;

  const typeMatch = body.match(/type:\s*["']([^"']+)["']/);
  if (!typeMatch) return null;
  return { body, extendsType: typeMatch[1] };
}

function extensionMethodListing(
  extensionBody: string,
  fullContent: string,
): MethodListing {
  const listing = new MethodListingBuilder(fullContent);

  const methodsBlockMatch = extensionBody.match(/methods:\s*\[/);
  if (!methodsBlockMatch || methodsBlockMatch.index === undefined) {
    return listing.result();
  }

  const arrayStart = methodsBlockMatch.index + methodsBlockMatch[0].length;
  const arrayBody = extractBalancedBrackets(extensionBody, arrayStart);
  if (!arrayBody) return listing.result();

  for (const record of extractArrayObjectBodies(arrayBody)) {
    listing.addEntries(record);
  }
  return listing.result();
}

function extractBalancedBrackets(
  text: string,
  startAfterBracket: number,
): string | null {
  let depth = 1;
  let i = startAfterBracket;

  while (i < text.length && depth > 0) {
    if (text[i] === "[") depth++;
    else if (text[i] === "]") depth--;
    i++;
  }

  if (depth !== 0) return null;
  return text.slice(startAfterBracket, i - 1);
}

/**
 * both spellings read the same; the model spelling is tried first so a model
 * file that also exports an unrelated behavior object reads as before
 */
function matchModelExportObject(content: string): RegExpMatchArray | null {
  const model = content.match(/export\s+const\s+model\s*=\s*\{/);
  if (model) return model;
  // the behavior spelling is read only in a file with a behavior definition (an
  // object declaring methods); a helper exporting an unrelated config like {
  // type: "retry" } has none
  return hasBehaviorDefinition(content)
    ? content.match(/export\s+const\s+behavior\s*=\s*\{/)
    : null;
}

/**
 * the first object after the = counts, whether plain, wrapped in a call or
 * annotated; an unrelated config like { type: "retry" } does not
 */
export function hasBehaviorDefinition(content: string): boolean {
  for (
    const match of content.matchAll(/export\s+const\s+behavior\b[^=;]*=/g)
  ) {
    if (match.index === undefined) continue;
    const after = match.index + match[0].length;
    const brace = content.indexOf("{", after);
    const end = content.indexOf(";", after);
    if (brace === -1 || (end !== -1 && end < brace)) continue;
    const body = extractBalancedBraces(content, brace + 1);
    if (body !== null && declaresMethods(body)) return true;
  }
  return false;
}

export function declaresMethods(body: string): boolean {
  return /(?<![.\w])methods\s*(?:[:,}(]|$)/.test(body);
}

/**
 * the type: literal search is scoped to the model export body to avoid false
 * positives from strings elsewhere, such as embedded LLM prompts
 */
export function extractModelType(content: string): string | null {
  const modelTypeMatch = content.match(
    /ModelType\.create\(\s*["']([^"']+)["']\s*\)/,
  );
  if (modelTypeMatch) return modelTypeMatch[1];

  const body = extractModelExportBody(content);
  if (!body) return null;

  const typeLiteralMatch = body.match(/type:\s*["']([^"']+)["']/);
  if (typeLiteralMatch) return typeLiteralMatch[1];

  return null;
}

/**
 * null when the export is not a plain object literal or its braces do not
 * balance; every catalog field for a model comes from this body
 */
export function extractModelExportBody(content: string): string | null {
  const modelExportMatch = matchModelExportObject(content);
  if (!modelExportMatch || modelExportMatch.index === undefined) return null;

  const bodyStart = modelExportMatch.index + modelExportMatch[0].length;
  return extractBalancedBraces(content, bodyStart);
}

export function extractModelVersion(content: string): string | null {
  const body = extractModelExportBody(content);
  if (!body) return null;

  const match = body.match(/version:\s*["']([^"']+)["']/);
  return match ? match[1] : null;
}

export function extractLastUpgradeToVersion(
  content: string,
): string | null {
  const modelExportMatch = matchModelExportObject(content);
  if (!modelExportMatch || modelExportMatch.index === undefined) return null;

  const bodyStart = modelExportMatch.index + modelExportMatch[0].length;
  const body = extractBalancedBraces(content, bodyStart);
  if (!body) return null;

  const upgradesMatch = body.match(/upgrades:\s*\[/);
  if (!upgradesMatch || upgradesMatch.index === undefined) return null;

  const arrayStart = upgradesMatch.index + upgradesMatch[0].length;
  const arrayBody = extractBalancedBrackets(body, arrayStart);
  if (!arrayBody) return null;

  const toVersionMatches = [
    ...arrayBody.matchAll(/toVersion:\s*["']([^"']+)["']/g),
  ];
  if (toVersionMatches.length === 0) return null;

  return toVersionMatches[toVersionMatches.length - 1][1];
}

function extractGlobalArguments(content: string): ExtractedArgument[] {
  // the negative lookbehind avoids matching nested keys, such as inside a
  // method entry
  const inlineMatch = content.match(
    /(?<![.\w])globalArguments:\s*z\.object\(\s*\{/,
  );
  if (inlineMatch && inlineMatch.index !== undefined) {
    const start = inlineMatch.index + inlineMatch[0].length;
    const schemaBody = extractBalancedBraces(content, start);
    if (schemaBody) {
      return parseZodObjectFields(schemaBody);
    }
  }

  const refMatch = content.match(/(?<![.\w])globalArguments:\s*(\w+)/);
  if (refMatch) {
    const schemaName = refMatch[1];
    if (schemaName !== "z") {
      const namedPattern = new RegExp(
        `(?:const|let)\\s+${schemaName}\\s*=\\s*z\\.object\\(\\s*\\{`,
      );
      const namedMatch = content.match(namedPattern);
      if (namedMatch && namedMatch.index !== undefined) {
        const start = namedMatch.index + namedMatch[0].length;
        const schemaBody = extractBalancedBraces(content, start);
        if (schemaBody) {
          return parseZodObjectFields(schemaBody);
        }
      }
    }
  }

  return [];
}

export function extractVaultFromSource(
  content: string,
  filePath: string,
  vaultsDir: string,
): ExtractedVault | null {
  if (!/createProvider/.test(content)) return null;

  const vaultMatch = content.match(/export\s+const\s+vault\s*=\s*\{/);
  if (!vaultMatch || vaultMatch.index === undefined) return null;

  const vaultStart = vaultMatch.index + vaultMatch[0].length;
  const vaultBody = extractBalancedBraces(content, vaultStart);
  if (!vaultBody) return null;

  const typeMatch = vaultBody.match(/type:\s*["']([^"']+)["']/);
  if (!typeMatch) return null;

  // Name and description are read at the top level of the definition only,
  // so a nested `name:` is never mistaken for the vault's own.
  const topLevel = topLevelStringValues(vaultBody);

  const hasConfigSchema = /configSchema\s*[:,}]/.test(vaultBody);

  let configFields: ExtractedArgument[] = [];
  const configInline = vaultBody.match(/configSchema:\s*z\.object\(\s*\{/);
  if (configInline && configInline.index !== undefined) {
    const start = configInline.index + configInline[0].length;
    const schemaBody = extractBalancedBraces(vaultBody, start);
    if (schemaBody) {
      configFields = parseZodObjectFields(schemaBody);
    }
  } else if (hasConfigSchema) {
    const configRef = vaultBody.match(/configSchema:\s*(\w+)/);
    const shorthandRef = !configRef
      ? vaultBody.match(/configSchema\s*[,\n}]/)
      : null;
    const schemaName = configRef?.[1] ??
      (shorthandRef ? "configSchema" : null);
    if (schemaName && schemaName !== "z") {
      const namedPattern = new RegExp(
        `(?:const|let)\\s+${schemaName}\\s*=\\s*z\\.object\\(\\s*\\{`,
      );
      const namedMatch = content.match(namedPattern);
      if (namedMatch && namedMatch.index !== undefined) {
        const start = namedMatch.index + namedMatch[0].length;
        const schemaBody = extractBalancedBraces(content, start);
        if (schemaBody) {
          configFields = parseZodObjectFields(schemaBody);
        }
      }
    }
  }

  return {
    fileName: contentFileName(vaultsDir, filePath),
    type: typeMatch[1],
    name: topLevel.get("name") ?? "",
    description: topLevel.get("description") ?? "",
    hasConfigSchema,
    configFields,
  };
}

/**
 * only a whole constant-string value counts; computed values like "Foo" +
 * suffix or a template with a substitution are left out; a repeated key takes
 * its last entry, as at runtime
 */
function topLevelStringValues(body: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of extractTopLevelEntries(body)) {
    if (entry.form) continue;
    const value = entry.raw === undefined
      ? undefined
      : evaluateStringExpression(entry.raw);
    if (value === undefined) values.delete(entry.key);
    else values.set(entry.key, value);
  }
  return values;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};

const TYPE_ONLY_SUFFIX = /(?:as\s+const|satisfies\s+string)\b/y;

function evaluateStringExpression(expression: string): string | undefined {
  let result = "";
  let i = 0;
  const skipSpace = () => {
    while (i < expression.length) {
      if (/\s/.test(expression[i])) {
        i++;
      } else if (expression.startsWith("//", i)) {
        const end = expression.indexOf("\n", i);
        i = end === -1 ? expression.length : end + 1;
      } else if (expression.startsWith("/*", i)) {
        const end = expression.indexOf("*/", i + 2);
        i = end === -1 ? expression.length : end + 2;
      } else {
        return;
      }
    }
  };
  while (true) {
    skipSpace();
    const quote = expression[i];
    if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
    i++;
    while (true) {
      if (i >= expression.length) return undefined;
      const c = expression[i];
      if (c === quote) break;
      if (c === "\n" && quote !== "`") return undefined;
      // A template's CRLF line ending reads as a line feed.
      if (c === "\r" && expression[i + 1] === "\n") {
        i++;
        continue;
      }
      if (quote === "`" && c === "$" && expression[i + 1] === "{") {
        return undefined;
      }
      if (c !== "\\") {
        result += c;
        i++;
        continue;
      }
      const escaped = expression[i + 1];
      if (escaped === undefined) return undefined;
      const hex = escaped === "x"
        ? /^[0-9a-fA-F]{2}/.exec(expression.slice(i + 2))?.[0]
        : escaped === "u"
        ? /^(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/.exec(
          expression.slice(i + 2),
        )?.[0]
        : undefined;
      if (hex !== undefined) {
        const codePoint = parseInt(hex.replace(/[{}]/g, ""), 16);
        if (codePoint > 0x10ffff) return undefined;
        result += String.fromCodePoint(codePoint);
        i += 2 + hex.length;
        continue;
      }
      result += SIMPLE_ESCAPES[escaped] ?? escaped;
      i += 2;
    }
    i++;
    skipSpace();
    if (i >= expression.length) return result;
    if (expression[i] === "+") {
      i++;
      continue;
    }
    TYPE_ONLY_SUFFIX.lastIndex = i;
    if (!TYPE_ONLY_SUFFIX.test(expression)) return undefined;
    i = TYPE_ONLY_SUFFIX.lastIndex;
    skipSpace();
    return i >= expression.length ? result : undefined;
  }
}

/**
 * unreadKeys are listed by name only; unreadSources (a spread as ...x, or a
 * whole methods value) add nothing, since their keys are unknown
 */
export interface MethodListing {
  methods: ExtractedMethod[];
  unreadKeys: string[];
  unreadSources: string[];
}

/** chooses model or model extension exactly as extractContentMetadata does */
export function readMethodListing(content: string): MethodListing | null {
  if (extractModelType(content) && extractModelVersion(content)) {
    return modelMethodListing(content);
  }
  const extension = extensionExport(content);
  return extension ? extensionMethodListing(extension.body, content) : null;
}

function modelMethodListing(content: string): MethodListing {
  const listing = new MethodListingBuilder(content);
  const body = extractModelExportBody(content);
  const found: MethodsLookup = body === null
    ? { kind: "absent" }
    : listing.addMethodsOf(body);
  if (found.kind === "read") return listing.result();
  if (found.kind === "unread" && found.keyed) {
    return listing.result(found.sources);
  }

  // an export whose methods cannot be read or are absent falls back to the
  // first methods: { in the file, keeping only the methods it can read
  const block = methodsObjectBody(content);
  if (block !== null) {
    const anywhere = new MethodListingBuilder(content);
    anywhere.addEntries(block);
    const read = anywhere.readOnlyResult();
    if (read.methods.length > 0) {
      return {
        ...read,
        unreadSources: found.kind === "unread" ? found.sources : [],
      };
    }
  }
  return listing.result(found.kind === "unread" ? found.sources : []);
}

function methodsObjectBody(searchContent: string): string | null {
  const methodsBlockMatch = searchContent.match(/methods:\s*\{/);
  if (!methodsBlockMatch || methodsBlockMatch.index === undefined) {
    return null;
  }
  const methodsStart = methodsBlockMatch.index + methodsBlockMatch[0].length;
  return extractBalancedBraces(searchContent, methodsStart);
}

/**
 * keyed: an object's own methods entry could not be read, which settles the
 * listing; otherwise only spreads that might carry methods could not be read
 */
type MethodsLookup =
  | { kind: "read" }
  | { kind: "unread"; sources: string[]; keyed: boolean }
  | { kind: "absent" };

const MAX_REFERENCE_DEPTH = 8;

const METHOD_KEYS = new Set(["description", "arguments", "execute"]);

/** a repeated key keeps its first position and its last definition, as in an object literal */
class MethodListingBuilder {
  readonly #content: string;
  readonly #resolver: ObjectLiteralResolver;
  readonly #methods = new Map<
    string,
    { method: ExtractedMethod; read: boolean }
  >();
  readonly #unreadSources = new Set<string>();
  // a spread expanded once is skipped after, which ends cycles and keeps a
  // spread repeated at every level from expanding exponentially
  readonly #expanded = new Set<string>();
  readonly #lookedUp = new Set<string>();

  constructor(content: string) {
    this.#content = content;
    this.#resolver = new ObjectLiteralResolver(content);
  }

  /** the last methods entry wins, keyed or spread in; a spread it cannot read is taken not to replace one */
  addMethodsOf(objectBody: string, depth = 0): MethodsLookup {
    const entries = extractTopLevelEntries(objectBody);
    // groups in source order; reading back to front, each is put in front
    const sources: string[][] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.form === "spread") {
        const spread = entry.expression ?? "";
        if (this.#lookedUp.has(spread)) continue;
        this.#lookedUp.add(spread);
        const body = depth < MAX_REFERENCE_DEPTH
          ? this.#resolver.resolve(spread)
          : null;
        if (body === null) {
          sources.unshift([sourceLabel(`...${spread}`)]);
          continue;
        }
        const inner = this.addMethodsOf(body, depth + 1);
        if (inner.kind === "read" || (inner.kind === "unread" && inner.keyed)) {
          return inner;
        }
        if (inner.kind === "unread") sources.unshift(inner.sources);
        continue;
      }
      if (entry.key !== "methods") continue;
      if (entry.body !== undefined) {
        this.addEntries(entry.body);
        return { kind: "read" };
      }
      if (entry.expression === undefined) continue;
      const body = this.#resolver.resolve(entry.expression);
      if (body === null) {
        return {
          kind: "unread",
          sources: [sourceLabel(entry.expression)],
          keyed: true,
        };
      }
      this.addEntries(body);
      return { kind: "read" };
    }
    return sources.length > 0
      ? { kind: "unread", sources: sources.flat(), keyed: false }
      : { kind: "absent" };
  }

  addEntries(block: string, depth = 0): void {
    for (const entry of extractTopLevelEntries(block)) {
      if (entry.form === "spread") {
        const spread = entry.expression ?? "";
        if (this.#expanded.has(spread)) continue;
        const body = depth < MAX_REFERENCE_DEPTH
          ? this.#resolver.resolve(spread)
          : null;
        if (body === null) {
          this.#unreadSources.add(sourceLabel(`...${spread}`));
          continue;
        }
        this.#expanded.add(spread);
        this.addEntries(body, depth + 1);
        continue;
      }
      if (entry.body === undefined && entry.expression === undefined) continue;
      const body = entry.body ??
        this.#resolver.resolve(entry.expression ?? "");
      // a referenced object counts as a method only when it reads like one,
      // so a wrapper call returning { ...m, retries } is reported, not read
      const read = body !== null &&
        (entry.body !== undefined || hasMethodShape(body));
      this.#methods.set(
        entry.key,
        read ? { method: this.#readMethod(entry.key, body), read: true } : {
          method: { name: entry.key, description: "", arguments: [] },
          read: false,
        },
      );
    }
  }

  result(moreSources: string[] = []): MethodListing {
    const entries = [...this.#methods.values()];
    return {
      methods: entries.map((e) => e.method),
      unreadKeys: entries.filter((e) => !e.read).map((e) => e.method.name),
      unreadSources: [...new Set([...this.#unreadSources, ...moreSources])],
    };
  }

  readOnlyResult(): MethodListing {
    return {
      methods: [...this.#methods.values()].filter((e) => e.read).map((e) =>
        e.method
      ),
      unreadKeys: [],
      unreadSources: [],
    };
  }

  #readMethod(name: string, body: string): ExtractedMethod {
    const description =
      extractTopLevelEntries(body).find((e) =>
        e.key === "description" && !e.form
      )?.value ?? "";
    return {
      name,
      description,
      arguments: extractMethodArguments(body, this.#content),
    };
  }
}

/** a source is named in a one-line warning, so long or multi-line ones are shortened */
function sourceLabel(source: string): string {
  const line = source.replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function hasMethodShape(body: string): boolean {
  return extractTopLevelEntries(body).some((e) =>
    e.form !== "spread" && METHOD_KEYS.has(e.key)
  );
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
// tested on trimmed text with comments removed, so no comment can make it backtrack
const REFERENCE_TAIL = /^(?:(?:as|satisfies)\b[\s\S]*)?;?$/;
const STATEMENT_END = /^[ \t]*(?:(?:as|satisfies)\b[^;\n]*)?(?:;|\r?\n|$)/;

interface Reference {
  name: string;
  call: boolean;
  members: string[];
  end: number;
}

function parseReference(text: string, start: number): Reference | null {
  let i = start;
  const skipSpace = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const identifier = (): string | null => {
    IDENTIFIER.lastIndex = i;
    const match = IDENTIFIER.exec(text);
    if (!match) return null;
    i = IDENTIFIER.lastIndex;
    return match[0];
  };

  skipSpace();
  const name = identifier();
  if (name === null) return null;
  let end = i;
  let call = false;
  skipSpace();
  if (text[i] === "(") {
    const close = findClosingParen(text, i);
    if (close === -1) return null;
    call = true;
    i = close + 1;
    end = i;
  }
  const members: string[] = [];
  while (true) {
    skipSpace();
    if (text[i] !== "." || text[i + 1] === ".") break;
    i++;
    skipSpace();
    const member = identifier();
    if (member === null) return null;
    members.push(member);
    end = i;
  }
  return { name, call, members, end };
}

/** an identifier holds only word characters and the dollar sign */
function identifierPattern(name: string): string {
  return name.replaceAll("$", "\\$");
}

/**
 * same file only, and declarations are found by name anywhere in its text, so a
 * shadowed nested local or a commented-out declaration can be read first
 */
class ObjectLiteralResolver {
  readonly #content: string;
  readonly #resolved = new Map<string, string | null>();
  readonly #members = new Map<string, MemberLookup>();
  #depthLimited = false;

  constructor(content: string) {
    this.#content = content;
  }

  resolve(expression: string, depth = 0): string | null {
    const key = expression.trim();
    const known = this.#resolved.get(key);
    if (known !== undefined) return known;
    if (depth >= MAX_REFERENCE_DEPTH) {
      this.#depthLimited = true;
      return null;
    }
    // a reference met again while it is still being resolved is a cycle
    this.#resolved.set(key, null);
    const outer = this.#depthLimited;
    this.#depthLimited = false;
    const body = this.#resolveReference(key, depth);
    // a failure caused by the depth cap could succeed from a shallower start
    if (body === null && this.#depthLimited) this.#resolved.delete(key);
    else this.#resolved.set(key, body);
    this.#depthLimited ||= outer;
    return body;
  }

  #resolveReference(expression: string, depth: number): string | null {
    const ref = parseReference(expression, 0);
    if (
      !ref ||
      !REFERENCE_TAIL.test(withoutComments(expression.slice(ref.end)).trim())
    ) return null;
    let body = ref.call
      ? this.#functionResult(ref.name, depth)
      : this.#constValue(ref.name, depth);
    for (const member of ref.members) {
      if (body === null) return null;
      body = this.#member(body, member, depth);
    }
    return body;
  }

  #constValue(name: string, depth: number): string | null {
    const declaration = new RegExp(
      `(?<![\\w$.])(?:const|let|var)\\s+${
        identifierPattern(name)
      }\\s*(?::[^=;]*)?=(?![=>])\\s*`,
    );
    const match = this.#content.match(declaration);
    if (!match || match.index === undefined) return null;
    const content = this.#content;
    const start = match.index + match[0].length;
    if (content[start] === "{") {
      return extractBalancedBraces(content, start + 1);
    }
    // a reference must end the statement: arithmetic or a ternary is unresolved
    const ref = parseReference(content, start);
    if (!ref || !STATEMENT_END.test(content.slice(ref.end))) return null;
    return this.resolve(content.slice(start, ref.end), depth + 1);
  }

  #functionResult(name: string, depth: number): string | null {
    const content = this.#content;
    const pattern = identifierPattern(name);
    const declared = content.match(
      new RegExp(
        `(?<![\\w$.])function\\s*\\*?\\s+${pattern}\\s*(?:<[^>(]*>)?\\s*\\(`,
      ),
    );
    if (declared && declared.index !== undefined) {
      const close = findClosingParen(
        content,
        declared.index + declared[0].length - 1,
      );
      if (close === -1) return null;
      const head = content.slice(close + 1).match(/^\s*(?::[^{;]*)?\{/);
      if (!head) return null;
      const body = extractBalancedBraces(content, close + 1 + head[0].length);
      return body === null ? null : this.#returnedObject(body, depth);
    }

    const arrow = content.match(
      new RegExp(
        `(?<![\\w$.])(?:const|let|var)\\s+${pattern}\\s*(?::[^=;]*)?=(?![=>])\\s*(?:async\\s+)?`,
      ),
    );
    if (!arrow || arrow.index === undefined) return null;
    let i = arrow.index + arrow[0].length;
    if (content[i] === "(") {
      const close = findClosingParen(content, i);
      if (close === -1) return null;
      i = close + 1;
    } else {
      IDENTIFIER.lastIndex = i;
      if (!IDENTIFIER.exec(content)) return null;
      i = IDENTIFIER.lastIndex;
    }
    const arrowHead = content.slice(i).match(/^\s*(?::[^=;{]*)?=>\s*/);
    if (!arrowHead) return null;
    i += arrowHead[0].length;
    if (content[i] === "(") {
      const inner = content.slice(i + 1).match(/^\s*\{/);
      if (!inner) return null;
      return extractBalancedBraces(content, i + 1 + inner[0].length);
    }
    if (content[i] === "{") {
      const body = extractBalancedBraces(content, i + 1);
      return body === null ? null : this.#returnedObject(body, depth);
    }
    return null;
  }

  /** only a function body with exactly one return at its own depth is read */
  #returnedObject(body: string, depth: number): string | null {
    const returns = topLevelReturns(body);
    if (returns.length !== 1) return null;
    let i = returns[0];
    while (i < body.length && /\s/.test(body[i])) i++;
    if (body[i] === "(") {
      i++;
      while (i < body.length && /\s/.test(body[i])) i++;
      if (body[i] !== "{") return null;
    }
    if (body[i] === "{") return extractBalancedBraces(body, i + 1);
    const ref = parseReference(body, i);
    if (!ref || !/^\s*(?:;|$)/.test(body.slice(ref.end))) return null;
    return this.resolve(body.slice(i, ref.end), depth + 1);
  }

  #member(body: string, member: string, depth: number): string | null {
    const found = this.#lookupMember(body, member, depth);
    return found.kind === "found" ? found.body : null;
  }

  /** the last definition of the member wins, whether keyed or spread in */
  #lookupMember(body: string, member: string, depth: number): MemberLookup {
    if (depth >= MAX_REFERENCE_DEPTH) {
      this.#depthLimited = true;
      return { kind: "unread" };
    }
    const entries = extractTopLevelEntries(body);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.form === "spread") {
        const found = this.#lookupInSpread(
          entry.expression ?? "",
          member,
          depth + 1,
        );
        if (found.kind === "absent") continue;
        return found;
      }
      if (entry.key !== member) continue;
      if (entry.body !== undefined) return { kind: "found", body: entry.body };
      if (entry.expression === undefined) return { kind: "unread" };
      const resolved = this.resolve(entry.expression, depth + 1);
      return resolved === null
        ? { kind: "unread" }
        : { kind: "found", body: resolved };
    }
    return { kind: "absent" };
  }

  #lookupInSpread(
    expression: string,
    member: string,
    depth: number,
  ): MemberLookup {
    const key = `${expression.trim()}\0${member}`;
    const known = this.#members.get(key);
    if (known) return known;
    // memoised, and unread while in progress, so cycles end and a spread
    // repeated at every level is searched once
    this.#members.set(key, { kind: "unread" });
    const outer = this.#depthLimited;
    this.#depthLimited = false;
    const spread = this.resolve(expression, depth);
    const found: MemberLookup = spread === null
      ? { kind: "unread" }
      : this.#lookupMember(spread, member, depth);
    if (found.kind === "unread" && this.#depthLimited) {
      this.#members.delete(key);
    } else this.#members.set(key, found);
    this.#depthLimited ||= outer;
    return found;
  }
}

/** absent: the object certainly lacks the member; unread: something that might carry it could not be read */
type MemberLookup =
  | { kind: "found"; body: string }
  | { kind: "unread" }
  | { kind: "absent" };

function topLevelReturns(body: string): number[] {
  const positions: number[] = [];
  const scan = newScanState();
  let depth = 0;
  let prev = "";
  let i = 0;
  while (i < body.length) {
    const next = skipNonCode(body, i, prev, scan);
    if (next !== i) {
      if (!isComment(body, i)) prev = '"';
      i = next;
      continue;
    }
    const c = body[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (
      depth === 0 && body.startsWith("return", i) &&
      !/[\w$.]/.test(body[i - 1] ?? "") && !/[\w$]/.test(body[i + 6] ?? "")
    ) {
      positions.push(i + 6);
      i += 6;
      prev = "n";
      continue;
    } else trackParen(body, i, scan);
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return positions;
}

/** comments become spaces; strings, templates and regexes are kept as written */
function withoutComments(text: string): string {
  const scan = newScanState();
  let out = "";
  let prev = "";
  let i = 0;
  while (i < text.length) {
    const next = skipNonCode(text, i, prev, scan);
    if (next !== i) {
      if (isComment(text, i)) out += " ";
      else {
        out += text.slice(i, next);
        prev = '"';
      }
      i = next;
      continue;
    }
    const c = text[i];
    trackParen(text, i, scan);
    if (!/\s/.test(c)) prev = c;
    out += c;
    i++;
  }
  return out;
}

function findClosingParen(source: string, start: number): number {
  const scan = newScanState();
  let depth = 0;
  let prev = "";
  let i = start;
  while (i < source.length) {
    const next = skipNonCode(source, i, prev, scan);
    if (next !== i) {
      if (!isComment(source, i)) prev = '"';
      i = next;
      continue;
    }
    const c = source[i];
    trackParen(source, i, scan);
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return -1;
}

function extractArrayObjectBodies(arrayBody: string): string[] {
  const bodies: string[] = [];
  let i = 0;
  while (i < arrayBody.length) {
    if (arrayBody[i] !== "{") {
      i++;
      continue;
    }
    const body = extractBalancedBraces(arrayBody, i + 1);
    if (body === null) break;
    bodies.push(body);
    i += body.length + 2;
  }
  return bodies;
}

/** value is the first string literal only, so "a " + "b" yields "a " */
interface TopLevelEntry {
  key: string;
  body?: string;
  value?: string;
  raw?: string;
  /** a value that is neither an inline object nor a string literal */
  expression?: string;
  /** a spread has an empty key; both forms carry what they read in expression */
  form?: "spread" | "shorthand";
}

const TOP_LEVEL_KEY =
  /\s*(?:([A-Za-z_$][\w$]*)|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')\s*:/y;
const LEADING_STRING_LITERAL =
  /\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/y;
const SHORTHAND_PROPERTY = /([A-Za-z_$][\w$]*)\s*(?=,|$|\/[/*])/y;

/**
 * only brace-depth-0 text is interpreted; nested bodies are skipped with the
 * same literal-aware scan as extractBalancedBraces, so braces or quotes in
 * strings, comments or regexes cannot throw it off
 */
function extractTopLevelEntries(block: string): TopLevelEntry[] {
  const entries: TopLevelEntry[] = [];
  let i = 0;

  // noRegexBefore stays shared because it holds positions in this block; paren
  // tracking starts afresh for each value so one value's unbalanced paren
  // cannot change how a later value is read.
  const scan = newScanState();

  // Advances past the rest of the current value to just after the next
  // comma at depth 0. Parentheses and brackets are tracked here because, at
  // depth 0 of the block, they can only be call arguments or arrays.
  const skipValue = () => {
    let nesting = 0;
    let prev = ":";
    scan.controlParens = [];
    scan.lastParenWasControl = false;
    while (i < block.length) {
      const next = skipNonCode(block, i, prev, scan);
      if (next !== i) {
        if (!isComment(block, i)) prev = '"';
        i = next;
        continue;
      }
      const c = block[i];
      if (c === "{") {
        const body = extractBalancedBraces(block, i + 1);
        if (body === null) {
          i = block.length;
          return;
        }
        i += body.length + 2;
        prev = "}";
        continue;
      }
      if (c === "(" || c === "[") nesting++;
      else if (c === ")" || c === "]") nesting--;
      else if (c === "," && nesting <= 0) {
        i++;
        return;
      }
      trackParen(block, i, scan);
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  };

  // kept for the method resolver, which reads references from it
  const valueFrom = (start: number) =>
    block.slice(start, i).replace(/,\s*$/, "").trim();

  while (i < block.length) {
    const c = block[i];
    if (c === "," || /\s/.test(c)) {
      i++;
      continue;
    }
    if (block.startsWith("//", i)) {
      const end = block.indexOf("\n", i);
      i = end === -1 ? block.length : end + 1;
      continue;
    }
    if (block.startsWith("/*", i)) {
      const end = block.indexOf("*/", i + 2);
      i = end === -1 ? block.length : end + 2;
      continue;
    }

    if (block.startsWith("...", i)) {
      i += 3;
      const start = i;
      skipValue();
      entries.push({ key: "", expression: valueFrom(start), form: "spread" });
      continue;
    }

    TOP_LEVEL_KEY.lastIndex = i;
    const keyMatch = TOP_LEVEL_KEY.exec(block);
    if (!keyMatch) {
      SHORTHAND_PROPERTY.lastIndex = i;
      const shorthand = SHORTHAND_PROPERTY.exec(block);
      if (shorthand) {
        i = SHORTHAND_PROPERTY.lastIndex;
        entries.push({
          key: shorthand[1],
          expression: shorthand[1],
          form: "shorthand",
        });
        continue;
      }
      skipValue();
      continue;
    }
    const key = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3];
    i = TOP_LEVEL_KEY.lastIndex;
    while (i < block.length && /\s/.test(block[i])) i++;

    if (block[i] === "{") {
      const body = extractBalancedBraces(block, i + 1);
      if (body === null) break;
      entries.push({ key, body });
      i += body.length + 2;
      continue;
    }

    LEADING_STRING_LITERAL.lastIndex = i;
    const literal = LEADING_STRING_LITERAL.exec(block);
    if (literal) {
      const valueStart = i;
      i = LEADING_STRING_LITERAL.lastIndex;
      skipValue();
      entries.push({
        key,
        value: literal[1] ?? literal[2] ?? literal[3],
        raw: block.slice(valueStart, i).replace(/,\s*$/, ""),
      });
      continue;
    }
    const start = i;
    skipValue();
    entries.push({ key, expression: valueFrom(start) });
  }

  return entries;
}

function extractMethodArguments(
  methodEntry: string,
  fullContent: string,
): ExtractedArgument[] {
  const inlineMatch = methodEntry.match(/arguments:\s*z\.object\(\s*\{/);
  if (inlineMatch && inlineMatch.index !== undefined) {
    const start = inlineMatch.index + inlineMatch[0].length;
    const schemaBody = extractBalancedBraces(methodEntry, start);
    if (schemaBody) {
      return parseZodObjectFields(schemaBody);
    }
  }

  const refMatch = methodEntry.match(/arguments:\s*(\w+)/);
  if (refMatch) {
    const schemaName = refMatch[1];
    const namedPattern = new RegExp(
      `(?:const|let)\\s+${schemaName}\\s*=\\s*z\\.object\\(\\s*\\{`,
    );
    const namedMatch = fullContent.match(namedPattern);
    if (namedMatch && namedMatch.index !== undefined) {
      const start = namedMatch.index + namedMatch[0].length;
      const schemaBody = extractBalancedBraces(fullContent, start);
      if (schemaBody) {
        return parseZodObjectFields(schemaBody);
      }
    }
  }

  return [];
}

/**
 * A `.describe("...")` call, removed from a field's chain before looking for
 * the sensitive marker so describe text that mentions it does not count.
 */
const DESCRIBE_CALL =
  /\.describe\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)\s*\)/g;

function parseZodObjectFields(schemaBody: string): ExtractedArgument[] {
  const args: ExtractedArgument[] = [];

  // Find field starts: fieldName: z.type( or "field-name": z.type(, where
  // the type may be namespaced, as in z.iso.datetime( or z.coerce.number(
  const fieldStartPattern =
    /(?:(\w+)|"([^"\\\n]+)"|'([^'\\\n]+)')\s*:\s*z\.(\w+(?:\.\w+)*)\(/g;
  let startMatch;
  while ((startMatch = fieldStartPattern.exec(schemaBody)) !== null) {
    const name = startMatch[1] ?? startMatch[2] ?? startMatch[3];
    const baseType = startMatch[4];
    const afterParen = startMatch.index + startMatch[0].length;

    const parenEnd = findBalancedParen(schemaBody, afterParen);
    if (parenEnd === -1) continue;

    let chain = "";
    const calls: ChainCall[] = [];
    let pos = parenEnd + 1;
    while (pos < schemaBody.length) {
      const chainMatch = schemaBody.slice(pos).match(/^\s*\.(\w+)\(/);
      if (!chainMatch) break;
      const chainCallStart = pos + chainMatch[0].length;
      const chainCallEnd = findBalancedParen(schemaBody, chainCallStart);
      if (chainCallEnd === -1) break;
      chain += schemaBody.slice(pos, chainCallEnd + 1);
      calls.push({
        method: chainMatch[1],
        args: schemaBody.slice(chainCallStart, chainCallEnd),
      });
      pos = chainCallEnd + 1;
    }

    const description = fieldDescription(calls, chain);

    // required unless the chain lets undefined through or replaces it
    // (optional, nullish, default, catch, prefault); nullable counts too, kept
    // for compatibility though Zod rejects undefined for it
    const wrapperBase = baseType === "optional" || baseType === "nullish";
    const required = !wrapperBase &&
      !chain.includes(".optional()") &&
      !chain.includes(".nullable()") &&
      !chain.includes(".nullish()") &&
      !chain.includes(".default(") &&
      !chain.includes(".catch(") &&
      !chain.includes(".prefault(");

    args.push({
      name,
      type: baseType,
      description,
      required,
      ...(MARKED_SENSITIVE.test(chain.replace(DESCRIBE_CALL, ""))
        ? { sensitive: true as const }
        : {}),
    });

    fieldStartPattern.lastIndex = pos;
  }

  return args;
}

interface ChainCall {
  method: string;
  args: string;
}

/**
 * reads up to the first quote of the same kind; a template literal counts only
 * without interpolation
 */
function leadingStringLiteral(text: string): string | undefined {
  const match = text.match(/^\s*(?:"([^"]*?)"|'([^']*?)'|`([^`]*?)`)/);
  if (!match) return undefined;
  if (match[3] !== undefined) {
    return match[3].includes("${") ? undefined : match[3];
  }
  return match[1] ?? match[2];
}

const META_DESCRIPTION_KEY = /^(?:description|"description"|'description')\s*:/;

function metaDescription(args: string): string | undefined {
  const body = args.trimStart();
  if (!body.startsWith("{")) return undefined;
  let depth = 0;
  let quote: string | undefined;
  let previous = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (depth === 1 && (previous === "{" || previous === ",")) {
      const key = body.slice(i).match(META_DESCRIPTION_KEY);
      if (key) {
        return leadingStringLiteral(body.slice(i + key[0].length)) ?? "";
      }
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") {
      depth--;
      if (depth === 0) return undefined;
    }
    if (!/\s/.test(ch)) previous = ch;
  }
  return undefined;
}

/**
 * the first .describe with a quoted string wins; otherwise the last call that
 * sets a description decides, as zod keeps the last
 */
function fieldDescription(calls: ChainCall[], chain: string): string {
  const descMatch = chain.match(
    /\.describe\(\s*(?:"([^"]*?)"|'([^']*?)')/,
  );
  if (descMatch) return descMatch[1] ?? descMatch[2] ?? "";
  for (let i = calls.length - 1; i >= 0; i--) {
    const { method, args } = calls[i];
    if (method === "describe") return leadingStringLiteral(args) ?? "";
    if (method === "meta") {
      const text = metaDescription(args);
      if (text !== undefined) return text;
    }
  }
  return "";
}

function findBalancedParen(text: string, start: number): number {
  let depth = 1;
  let i = start;

  while (i < text.length && depth > 0) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    i++;
  }

  return depth === 0 ? i - 1 : -1;
}

function extractResources(content: string): ExtractedResource[] {
  const resources: ExtractedResource[] = [];

  const match = content.match(/(?<![.\w])resources:\s*\{/);
  if (!match || match.index === undefined) return resources;

  const start = match.index + match[0].length;
  const block = extractBalancedBraces(content, start);
  if (!block) return resources;

  const keyPattern = /["']?(\w[\w-]*)["']?\s*:\s*\{/g;
  let keyMatch;
  while ((keyMatch = keyPattern.exec(block)) !== null) {
    const entryStart = keyMatch.index! + keyMatch[0].length;
    const entryBody = extractBalancedBraces(block, entryStart);
    if (!entryBody) continue;

    const descMatch = entryBody.match(
      /description:\s*(?:"([^"]*?)"|'([^']*?)')/,
    );
    const lifetimeMatch = entryBody.match(/lifetime:\s*["'](\w+)["']/);
    if (!descMatch || !lifetimeMatch) continue;

    resources.push({
      key: keyMatch[1],
      description: descMatch[1] ?? descMatch[2] ?? "",
      lifetime: lifetimeMatch[1],
    });

    keyPattern.lastIndex = entryStart + (entryBody?.length ?? 0) + 1;
  }

  return resources;
}

function extractFiles(content: string): ExtractedFile[] {
  const files: ExtractedFile[] = [];

  const match = content.match(/(?<![.\w])files:\s*\{/);
  if (!match || match.index === undefined) return files;

  const start = match.index + match[0].length;
  const block = extractBalancedBraces(content, start);
  if (!block) return files;

  const keyPattern = /["']?(\w[\w-]*)["']?\s*:\s*\{/g;
  let keyMatch;
  while ((keyMatch = keyPattern.exec(block)) !== null) {
    const entryStart = keyMatch.index! + keyMatch[0].length;
    const entryBody = extractBalancedBraces(block, entryStart);
    if (!entryBody) continue;

    const descMatch = entryBody.match(
      /description:\s*(?:"([^"]*?)"|'([^']*?)')/,
    );
    const ctMatch = entryBody.match(/contentType:\s*["']([^"']+)["']/);
    if (!descMatch || !ctMatch) continue;

    files.push({
      key: keyMatch[1],
      description: descMatch[1] ?? descMatch[2] ?? "",
      contentType: ctMatch[1],
    });

    keyPattern.lastIndex = entryStart + (entryBody?.length ?? 0) + 1;
  }

  return files;
}

/**
 * a behavior-spelled task is rewritten to model_method; extraction is
 * best-effort, so a task the rewrite refuses is read as written
 */
function readTask(raw: unknown): Record<string, unknown> | undefined {
  let task: unknown = raw;
  try {
    task = normalizeBehaviorTask(raw);
  } catch {
    // A mixed-spelling task: leave it as written.
  }
  return task && typeof task === "object"
    ? task as Record<string, unknown>
    : undefined;
}

function extractWorkflowFromYaml(
  content: string,
  fileName: string,
): ExtractedWorkflow | null {
  const parsed = parseYaml(content);
  if (!parsed || typeof parsed !== "object") return null;

  const data = parsed as Record<string, unknown>;

  const id = typeof data.id === "string" ? data.id : "";
  const name = typeof data.name === "string" ? data.name : "";
  if (!name) return null;

  const description = typeof data.description === "string"
    ? data.description
    : "";

  const jobs: ExtractedWorkflowJob[] = [];
  if (Array.isArray(data.jobs)) {
    for (const job of data.jobs) {
      if (!job || typeof job !== "object") continue;
      const jobData = job as Record<string, unknown>;

      const jobName = typeof jobData.name === "string" ? jobData.name : "";
      const jobDescription = typeof jobData.description === "string"
        ? jobData.description
        : "";

      const steps: ExtractedWorkflowStep[] = [];
      if (Array.isArray(jobData.steps)) {
        for (const step of jobData.steps) {
          if (!step || typeof step !== "object") continue;
          const stepData = step as Record<string, unknown>;

          const stepName = typeof stepData.name === "string"
            ? stepData.name
            : "";
          const stepDescription = typeof stepData.description === "string"
            ? stepData.description
            : "";

          const task = readTask(stepData.task);
          const taskType = task && typeof task.type === "string"
            ? task.type
            : "";
          const modelIdOrName = task && typeof task.modelIdOrName === "string"
            ? task.modelIdOrName
            : "";
          const methodName = task && typeof task.methodName === "string"
            ? task.methodName
            : "";

          steps.push({
            name: stepName,
            description: stepDescription,
            taskType,
            modelIdOrName,
            methodName,
          });
        }
      }

      jobs.push({ name: jobName, description: jobDescription, steps });
    }
  }

  return { fileName, id, name, description, jobs };
}

export function extractDatastoreFromSource(
  content: string,
  filePath: string,
  datastoresDir: string,
): ExtractedDatastore | null {
  const datastoreMatch = content.match(
    /export\s+const\s+datastore\s*=\s*\{/,
  );
  if (!datastoreMatch || datastoreMatch.index === undefined) return null;

  if (!/createProvider/.test(content)) return null;

  const datastoreStart = datastoreMatch.index + datastoreMatch[0].length;
  const datastoreBody = extractBalancedBraces(content, datastoreStart);
  if (!datastoreBody) return null;

  const typeMatch = datastoreBody.match(/type:\s*["']([^"']+)["']/);
  if (!typeMatch) return null;

  const topLevel = topLevelStringValues(datastoreBody);
  const hasConfigSchema = /configSchema\s*[:,}]/.test(datastoreBody);

  let configFields: ExtractedArgument[] = [];
  const configInline = datastoreBody.match(
    /configSchema:\s*z\.object\(\s*\{/,
  );
  if (configInline && configInline.index !== undefined) {
    const start = configInline.index + configInline[0].length;
    const schemaBody = extractBalancedBraces(datastoreBody, start);
    if (schemaBody) {
      configFields = parseZodObjectFields(schemaBody);
    }
  } else if (hasConfigSchema) {
    const configRef = datastoreBody.match(/configSchema:\s*(\w+)/);
    const shorthandRef = !configRef
      ? datastoreBody.match(/configSchema\s*[,\n}]/)
      : null;
    const schemaName = configRef?.[1] ??
      (shorthandRef ? "configSchema" : null);
    if (schemaName && schemaName !== "z") {
      const namedPattern = new RegExp(
        `(?:const|let)\\s+${schemaName}\\s*=\\s*z\\.object\\(\\s*\\{`,
      );
      const namedMatch = content.match(namedPattern);
      if (namedMatch && namedMatch.index !== undefined) {
        const start = namedMatch.index + namedMatch[0].length;
        const schemaBody = extractBalancedBraces(content, start);
        if (schemaBody) {
          configFields = parseZodObjectFields(schemaBody);
        }
      }
    }
  }

  return {
    fileName: contentFileName(datastoresDir, filePath),
    type: typeMatch[1],
    name: topLevel.get("name") ?? "",
    description: topLevel.get("description") ?? "",
    hasConfigSchema,
    configFields,
  };
}

function extractReportFromSource(
  content: string,
  filePath: string,
  reportsDir: string,
): ExtractedReport | null {
  const reportMatch = content.match(/export\s+const\s+report\s*=\s*\{/);
  if (!reportMatch || reportMatch.index === undefined) return null;

  if (!/execute/.test(content)) return null;

  const reportStart = reportMatch.index + reportMatch[0].length;
  const reportBody = extractBalancedBraces(content, reportStart);
  if (!reportBody) return null;

  const nameMatch = reportBody.match(/(?<![.\w])name:\s*["']([^"']+)["']/);
  if (!nameMatch) return null;

  const descMatch = reportBody.match(
    /(?<![.\w])description:\s*(?:"([^"]*?)"|'([^']*?)')/,
  );

  const scopeMatch = reportBody.match(/(?<![.\w])scope:\s*["']([^"']+)["']/);

  const labels: string[] = [];
  const labelsMatch = reportBody.match(/(?<![.\w])labels:\s*\[([^\]]*)\]/);
  if (labelsMatch) {
    const labelsContent = labelsMatch[1];
    const labelPattern = /["']([^"']+)["']/g;
    let labelMatch;
    while ((labelMatch = labelPattern.exec(labelsContent)) !== null) {
      labels.push(labelMatch[1]);
    }
  }

  return {
    fileName: contentFileName(reportsDir, filePath),
    name: nameMatch[1],
    description: descMatch ? (descMatch[1] ?? descMatch[2] ?? "") : "",
    scope: scopeMatch ? scopeMatch[1] : "",
    labels,
  };
}

function extractWebhookFromSource(
  content: string,
  filePath: string,
  webhooksDir: string,
): ExtractedWebhook | null {
  const webhookMatch = content.match(
    /export\s+const\s+webhook\s*(?::[^=]*)?=\s*\{/,
  );
  if (!webhookMatch || webhookMatch.index === undefined) return null;

  if (!/createHandler/.test(content)) return null;

  const webhookStart = webhookMatch.index + webhookMatch[0].length;
  const webhookBody = extractBalancedBraces(content, webhookStart);
  if (!webhookBody) return null;

  const typeMatch = webhookBody.match(/type:\s*["']([^"']+)["']/);
  if (!typeMatch) return null;

  const nameMatch = webhookBody.match(/(?<![.\w])name:\s*["']([^"']+)["']/);
  const descMatch = webhookBody.match(
    /(?<![.\w])description:\s*(?:"([^"]*?)"|'([^']*?)')/,
  );

  return {
    fileName: contentFileName(webhooksDir, filePath),
    type: typeMatch[1],
    name: nameMatch ? nameMatch[1] : "",
    description: descMatch ? (descMatch[1] ?? descMatch[2] ?? "") : "",
  };
}

function extractAuditSinkFromSource(
  content: string,
  filePath: string,
  auditSinksDir: string,
): ExtractedAuditSink | null {
  const auditSinkMatch = content.match(
    /export\s+const\s+auditSink\s*(?::[^=]*)?=\s*\{/,
  );
  if (!auditSinkMatch || auditSinkMatch.index === undefined) return null;

  if (!/createSink/.test(content)) return null;

  const auditSinkStart = auditSinkMatch.index + auditSinkMatch[0].length;
  const auditSinkBody = extractBalancedBraces(content, auditSinkStart);
  if (!auditSinkBody) return null;

  const typeMatch = auditSinkBody.match(/type:\s*["']([^"']+)["']/);
  if (!typeMatch) return null;

  const nameMatch = auditSinkBody.match(/(?<![.\w])name:\s*["']([^"']+)["']/);
  const descMatch = auditSinkBody.match(
    /(?<![.\w])description:\s*(?:"([^"]*?)"|'([^']*?)')/,
  );

  return {
    fileName: contentFileName(auditSinksDir, filePath),
    type: typeMatch[1],
    name: nameMatch ? nameMatch[1] : "",
    description: descMatch ? (descMatch[1] ?? descMatch[2] ?? "") : "",
  };
}

function extractBalancedBraces(
  text: string,
  startAfterBrace: number,
): string | null {
  const start = startAfterBrace - 1;
  if (text[start] !== "{") return null;
  const end = findClosingBrace(text, start, newScanState());
  return end === -1 ? null : text.slice(startAfterBrace, end);
}

function findClosingBrace(
  source: string,
  start: number,
  scan: ScanState,
): number {
  let depth = 0;
  let prev = "";
  let i = start;
  while (i < source.length) {
    const next = skipNonCode(source, i, prev, scan);
    if (next !== i) {
      if (!isComment(source, i)) prev = '"';
      i = next;
      continue;
    }
    const c = source[i];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
    else trackParen(source, i, scan);
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return -1;
}

const REGEX_PRECEDERS = "(,=:[!&|?{};+-*%<>~^";
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "throw",
  "yield",
  "await",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "else",
  "do",
]);
const CONTROL_KEYWORDS = new Set(["if", "while", "for", "with"]);
const MAX_TEMPLATE_DEPTH = 64;

/**
 * after a regex fails to close, later slashes on that line read as division (a
 * heuristic that keeps the scan linear); controlParens flags if/while/for/with
 * headers, after which a slash starts a regex
 */
interface ScanState {
  noRegexBefore: number;
  controlParens: boolean[];
  lastParenWasControl: boolean;
  templateDepth: number;
}

function newScanState(): ScanState {
  return {
    noRegexBefore: -1,
    controlParens: [],
    lastParenWasControl: false,
    templateDepth: 0,
  };
}

function trackParen(source: string, i: number, scan: ScanState): void {
  if (source[i] === "(") {
    let word = wordBefore(source, i);
    if (word === "await") {
      word = wordBefore(source, source.lastIndexOf("await", i));
    }
    scan.controlParens.push(CONTROL_KEYWORDS.has(word));
  } else if (source[i] === ")") {
    scan.lastParenWasControl = scan.controlParens.pop() ?? false;
  }
}

function wordBefore(source: string, i: number): string {
  let end = i;
  while (end > 0 && /\s/.test(source[end - 1])) end--;
  let start = end;
  while (start > 0 && /[\w$]/.test(source[start - 1])) start--;
  return start > 0 && source[start - 1] === "." ? "" : source.slice(start, end);
}

function isComment(source: string, i: number): boolean {
  return source.startsWith("//", i) || source.startsWith("/*", i);
}

/**
 * regex vs division is a heuristic: a keyword-named variable (of, in, yield,
 * await) before division reads as a regex, and JSX text can read as regex or
 * string; damage ends at the newline
 */
function skipNonCode(
  source: string,
  i: number,
  prev: string,
  scan: ScanState,
): number {
  const c = source[i];
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === "\\") j++;
      else if (source[j] === c) return j + 1;
      else if (source[j] === "\n") return j;
    }
    return source.length;
  }
  if (c === "`") {
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === "\\") j++;
      else if (source[j] === "`") return j + 1;
      else if (source[j] === "$" && source[j + 1] === "{") {
        // Past the cap the template reads as unterminated rather than
        // recursing toward a stack overflow.
        if (scan.templateDepth >= MAX_TEMPLATE_DEPTH) return source.length;
        scan.templateDepth++;
        const close = findClosingBrace(source, j + 1, scan);
        scan.templateDepth--;
        if (close === -1) return source.length;
        j = close;
      }
    }
    return source.length;
  }
  if (c !== "/") return i;
  if (source[i + 1] === "/") {
    const end = source.indexOf("\n", i);
    return end === -1 ? source.length : end + 1;
  }
  if (source[i + 1] === "*") {
    const end = source.indexOf("*/", i + 2);
    return end === -1 ? source.length : end + 2;
  }
  // A slash after a value is division; after an operator, opener, keyword or
  // control header it starts a regex. A postfix `++` or `--` ends a value, so
  // the slash after it is division.
  if (
    prev !== "" && !REGEX_PRECEDERS.includes(prev) &&
    !REGEX_KEYWORDS.has(wordBefore(source, i)) &&
    !(prev === ")" && scan.lastParenWasControl)
  ) return i;
  if (prev === "+" || prev === "-") {
    let k = i - 1;
    while (k > 0 && /\s/.test(source[k])) k--;
    if (source[k - 1] === prev) return i;
  }
  if (i < scan.noRegexBefore) return i;
  let inClass = false;
  for (let j = i + 1; j < source.length; j++) {
    const ch = source[j];
    if (ch === "\\") j++;
    else if (ch === "\n") {
      scan.noRegexBefore = j;
      return i;
    } else if (inClass) inClass = ch !== "]";
    else if (ch === "[") inClass = true;
    else if (ch === "/") {
      let k = j + 1;
      while (k < source.length && /\w/.test(source[k])) k++;
      return k;
    }
  }
  scan.noRegexBefore = source.length;
  return i;
}
