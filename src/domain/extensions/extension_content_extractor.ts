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
  ExtractedEventSource,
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
import {
  MARKED_SENSITIVE,
  namesSecretValue,
} from "@swamp-club/extension-scoring/secret-docs";
import { REGISTRY_LISTING_LIMITS } from "./registry_listing_limits.ts";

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

/** a file's text, and how to find what a name it imports refers to */
export interface SourceFile {
  /** tells files apart; empty for text read on its own */
  readonly path: string;
  readonly content: string;
  /** where an imported name is declared; null when that cannot be followed */
  locate(name: string): { source: SourceFile; name: string } | null;
}

export interface ListingSources {
  file(path: string, content: string): SourceFile;
}

function loneSource(content: string): SourceFile {
  return { path: "", content, locate: () => null };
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
  eventSourceFiles: string[] = [],
  eventSourcesDir = "",
  sources?: ListingSources,
): Promise<ExtensionContentMetadata> {
  const models: ExtractedModel[] = [];
  const extensions: ExtractedExtension[] = [];
  const workflows: ExtractedWorkflow[] = [];
  const vaults: ExtractedVault[] = [];
  const datastores: ExtractedDatastore[] = [];
  const reports: ExtractedReport[] = [];
  const webhooks: ExtractedWebhook[] = [];
  const auditSinks: ExtractedAuditSink[] = [];
  const eventSources: ExtractedEventSource[] = [];

  for (const filePath of modelFiles) {
    try {
      const content = await readSourceText(filePath);
      const source = sources?.file(filePath, content) ?? loneSource(content);
      const model = extractModelFromSource(source, filePath, modelsDir);
      if (model) {
        models.push(model);
      } else {
        const ext = extractExtensionFromSource(source, filePath, modelsDir);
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
  for (const filePath of eventSourceFiles) {
    try {
      const content = await readSourceText(filePath);
      const eventSource = extractEventSourceFromSource(
        content,
        filePath,
        eventSourcesDir,
      );
      if (eventSource) {
        eventSources.push(eventSource);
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
    ...(eventSources.length > 0 ? { eventSources } : {}),
    skills: [],
  };
}

function extractModelFromSource(
  source: SourceFile,
  filePath: string,
  modelsDir: string,
): ExtractedModel | null {
  const { content } = source;
  const model = modelExport(content);
  const type = model && typeIn(content, () => model.body);
  if (!type) return null;

  const version = versionIn(model.body);
  if (!version) return null;

  const globalArguments = globalArgumentListing(source, model).arguments;
  const methods = modelMethodListing(source, model).methods;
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
  source: SourceFile,
  filePath: string,
  modelsDir: string,
): ExtractedExtension | null {
  const extension = extensionExport(source.content);
  if (!extension) return null;

  return {
    fileName: contentFileName(modelsDir, filePath),
    extendsType: extension.extendsType,
    methods: extensionMethodListing(extension.body, source).methods,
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
  source: SourceFile,
): MethodListing {
  const listing = new MethodListingBuilder(source);

  const methodsBlockMatch = extensionBody.match(/methods:\s*\[/);
  if (!methodsBlockMatch || methodsBlockMatch.index === undefined) {
    return listing.result();
  }

  const arrayStart = methodsBlockMatch.index + methodsBlockMatch[0].length;
  const arrayBody = extractBalancedBrackets(extensionBody, arrayStart);
  if (!arrayBody) return listing.result();

  for (const record of extractArrayObjectBodies(arrayBody)) {
    listing.addEntries({ text: record, source });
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
  return typeIn(content, () => extractModelExportBody(content));
}

function typeIn(
  content: string,
  exportBody: () => string | null,
): string | null {
  const modelTypeMatch = content.match(
    /ModelType\.create\(\s*["']([^"']+)["']\s*\)/,
  );
  if (modelTypeMatch) return modelTypeMatch[1];

  const body = exportBody();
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
  return body && versionIn(body);
}

function versionIn(body: string): string | null {
  const match = body.match(/version:\s*["']([^"']+)["']/);
  return match ? match[1] : null;
}

/** read once per file, since scanning a long body is costly */
interface ModelExport {
  body: string;
  entries: TopLevelEntry[];
}

function modelExport(content: string): ModelExport | null {
  const body = extractModelExportBody(content);
  return body === null ? null : { body, entries: extractTopLevelEntries(body) };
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
    configFields: listSchemaArguments(
      schemaExpression(
        extractTopLevelEntries(vaultBody),
        "configSchema",
        loneSource(content),
      ),
      configFields,
      new SchemaReader(),
      REGISTRY_LISTING_LIMITS.configFieldsPerVault,
    ).arguments,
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
  argumentGaps: ArgumentGap[];
  /** left out because the registry discards a longer listing whole */
  overLimit: string[];
}

export interface ArgumentGap {
  /** absent for the global arguments */
  method?: string;
  /** listed by name, without a type */
  untyped: string[];
  /** listed without the description the schema sets */
  undescribed: string[];
  /** objects, spreads and computed keys that add nothing */
  unread: string[];
  /** calls such as pick or partial, whose effect on the list is not read */
  approximate: string[];
  /** left out because the registry discards a longer listing whole */
  overLimit: string[];
}

/** chooses model or model extension exactly as extractContentMetadata does */
export function readMethodListing(
  content: string,
  source: SourceFile = loneSource(content),
): MethodListing | null {
  const model = modelExport(content);
  if (model && typeIn(content, () => model.body) && versionIn(model.body)) {
    const listing = modelMethodListing(source, model);
    const { gap } = globalArgumentListing(source, model);
    return gap
      ? { ...listing, argumentGaps: [gap, ...listing.argumentGaps] }
      : listing;
  }
  const extension = extensionExport(content);
  return extension ? extensionMethodListing(extension.body, source) : null;
}

function modelMethodListing(
  source: SourceFile,
  model: ModelExport,
): MethodListing {
  const listing = new MethodListingBuilder(source);
  const found = listing.addMethodsOf(model.entries, source);
  if (found.kind === "read") return listing.result();
  if (found.kind === "unread" && found.keyed) {
    return listing.result(found.sources);
  }

  // an export whose methods cannot be read or are absent falls back to the
  // first methods: { in the file, keeping only the methods it can read
  const block = methodsObjectBody(source.content);
  if (block !== null) {
    const anywhere = new MethodListingBuilder(source);
    anywhere.addEntries({ text: block, source });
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

/** text, and the file whose names it refers to */
interface Scoped {
  text: string;
  source: SourceFile;
}

function scopedKey(text: string, source: SourceFile): string {
  return `${source.path}\0${text}`;
}

interface ListedMethod {
  method: ExtractedMethod;
  read: boolean;
  gap?: ArgumentGap;
  /** its key is written in the entry point */
  own: boolean;
}

/** a repeated key keeps its first position and its last definition, as in an object literal */
class MethodListingBuilder {
  readonly #entryPoint: SourceFile;
  readonly #resolver = new ObjectLiteralResolver();
  readonly #schemas = new SchemaReader(this.#resolver);
  readonly #methods = new Map<string, ListedMethod>();
  readonly #unreadSources = new Set<string>();
  // a spread expanded once is skipped after, which ends cycles and keeps a
  // spread repeated at every level from expanding exponentially
  readonly #expanded = new Set<string>();
  readonly #lookedUp = new Set<string>();

  constructor(entryPoint: SourceFile) {
    this.#entryPoint = entryPoint;
  }

  /** the last methods entry wins, keyed or spread in; a spread it cannot read is taken not to replace one */
  addMethodsOf(
    entries: TopLevelEntry[],
    source: SourceFile,
    depth = 0,
  ): MethodsLookup {
    // groups in source order; reading back to front, each is put in front
    const sources: string[][] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.form === "spread") {
        const spread = entry.expression ?? "";
        const key = scopedKey(spread, source);
        if (this.#lookedUp.has(key)) continue;
        this.#lookedUp.add(key);
        const body = depth < MAX_REFERENCE_DEPTH
          ? this.#resolver.resolve(spread, source)
          : null;
        if (body === null) {
          sources.unshift([sourceLabel(`...${spread}`)]);
          continue;
        }
        const inner = this.addMethodsOf(
          extractTopLevelEntries(body.text),
          body.source,
          depth + 1,
        );
        if (inner.kind === "read" || (inner.kind === "unread" && inner.keyed)) {
          return inner;
        }
        if (inner.kind === "unread") sources.unshift(inner.sources);
        continue;
      }
      if (entry.key !== "methods") continue;
      if (entry.body !== undefined) {
        this.addEntries({ text: entry.body, source });
        return { kind: "read" };
      }
      if (entry.expression === undefined) continue;
      const body = this.#resolver.resolve(entry.expression, source);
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

  addEntries({ text, source }: Scoped, depth = 0): void {
    for (const entry of extractTopLevelEntries(text)) {
      if (entry.form === "spread") {
        const spread = entry.expression ?? "";
        const key = scopedKey(spread, source);
        if (this.#expanded.has(key)) continue;
        const body = depth < MAX_REFERENCE_DEPTH
          ? this.#resolver.resolve(spread, source)
          : null;
        if (body === null) {
          this.#unreadSources.add(sourceLabel(`...${spread}`));
          continue;
        }
        this.#expanded.add(key);
        this.addEntries(body, depth + 1);
        continue;
      }
      if (entry.body === undefined && entry.expression === undefined) continue;
      const body = entry.body !== undefined
        ? { text: entry.body, source }
        : this.#resolver.resolve(entry.expression ?? "", source);
      // a referenced object counts as a method only when it reads like one,
      // so a wrapper call returning { ...m, retries } is reported, not read
      const read = body !== null &&
        (entry.body !== undefined || hasMethodShape(body.text));
      const own = source === this.#entryPoint ||
        this.#methods.get(entry.key)?.own === true;
      this.#methods.set(
        entry.key,
        read ? { ...this.#readMethod(entry.key, body), read: true, own } : {
          method: { name: entry.key, description: "", arguments: [] },
          read: false,
          own,
        },
      );
    }
  }

  result(moreSources: string[] = []): MethodListing {
    const { entries, overLimit } = withinLimit([...this.#methods.values()]);
    return {
      methods: entries.map((e) => e.method),
      unreadKeys: entries.filter((e) => !e.read).map((e) => e.method.name),
      unreadSources: [...new Set([...this.#unreadSources, ...moreSources])],
      argumentGaps: entries.flatMap((e) => e.gap ?? []),
      overLimit,
    };
  }

  readOnlyResult(): MethodListing {
    const { entries: read, overLimit } = withinLimit(
      [...this.#methods.values()].filter((e) => e.read),
    );
    return {
      methods: read.map((e) => e.method),
      unreadKeys: [],
      unreadSources: [],
      argumentGaps: read.flatMap((e) => e.gap ?? []),
      overLimit,
    };
  }

  #readMethod(
    name: string,
    body: Scoped,
  ): { method: ExtractedMethod; gap?: ArgumentGap } {
    const entries = extractTopLevelEntries(body.text);
    const described = this.#property(entries, body.source, "description");
    const own = entries.find((e) => e.key === "description" && !e.form);
    const schema = this.#property(entries, body.source, "arguments");
    const expression = schema.found?.entry.expression;
    const listed = listSchemaArguments(
      schema.found && expression !== undefined
        ? { text: expression, source: schema.found.source }
        : undefined,
      // the pattern reader never sees another file, which keeps the score still
      body.source === this.#entryPoint
        ? extractMethodArguments(body.text, body.source.content)
        : [],
      this.#schemas,
      REGISTRY_LISTING_LIMITS.argumentsPerMethod,
      schema.unread,
    );
    return {
      method: {
        name,
        description: described.found?.entry.value ?? own?.value ?? "",
        arguments: listed.arguments,
      },
      gap: listed.gap && { method: name, ...listed.gap },
    };
  }

  /** the last definition wins; spreads after it that might replace it are unread */
  #property(
    entries: TopLevelEntry[],
    source: SourceFile,
    key: string,
  ): {
    found?: { entry: TopLevelEntry; source: SourceFile };
    unread: string[];
  } {
    const unread: string[] = [];
    for (const entry of entries.toReversed()) {
      if (entry.form === "spread") {
        const spread = entry.expression ?? "";
        const found = this.#resolver.lookup(spread, source, key);
        if (found.kind === "found") return { found, unread };
        if (found.kind === "unread") {
          unread.unshift(sourceLabel(`...${spread}`));
        }
      } else if (entry.key === key) {
        return { found: { entry, source }, unread };
      }
    }
    return { unread };
  }
}

/** a key written in the entry point is never left out */
function withinLimit(
  methods: ListedMethod[],
): { entries: ListedMethod[]; overLimit: string[] } {
  let room = REGISTRY_LISTING_LIMITS.methodsPerModel -
    methods.filter((m) => m.own).length;
  const entries: ListedMethod[] = [];
  const overLimit: string[] = [];
  for (const entry of methods) {
    if (entry.own || room-- > 0) entries.push(entry);
    else overLimit.push(entry.method.name);
  }
  return { entries, overLimit };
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

function constDeclaration(name: string): RegExp {
  return new RegExp(
    `(?<![\\w$.])(?:const|let|var)\\s+${
      identifierPattern(name)
    }\\s*(?::[^=;]*)?=(?![=>])\\s*`,
  );
}

/**
 * declarations are found by name anywhere in a file's text, so a shadowed
 * nested local or a commented-out declaration can be read first
 */
class ObjectLiteralResolver {
  readonly #resolved = new Map<string, Scoped | null>();
  readonly #members = new Map<string, MemberLookup>();
  #depthLimited = false;

  resolve(expression: string, source: SourceFile, depth = 0): Scoped | null {
    const text = expression.trim();
    const key = scopedKey(text, source);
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
    const body = this.#resolveReference(text, source, depth);
    // a failure caused by the depth cap could succeed from a shallower start
    if (body === null && this.#depthLimited) this.#resolved.delete(key);
    else this.#resolved.set(key, body);
    this.#depthLimited ||= outer;
    return body;
  }

  /** the member of the object an expression leads to */
  lookup(
    expression: string,
    source: SourceFile,
    member: string,
  ): MemberLookup {
    return this.#lookupInSpread(expression, source, member, 0);
  }

  #resolveReference(
    expression: string,
    source: SourceFile,
    depth: number,
  ): Scoped | null {
    const ref = parseReference(expression, 0);
    if (
      !ref ||
      !REFERENCE_TAIL.test(withoutComments(expression.slice(ref.end)).trim())
    ) return null;
    const at = source.locate(ref.name) ?? { source, name: ref.name };
    let body = ref.call
      ? this.#functionResult(at.name, at.source, depth)
      : this.#constValue(at.name, at.source, depth);
    for (const member of ref.members) {
      if (body === null) return null;
      body = this.#member(body, member, depth);
    }
    return body;
  }

  #constValue(name: string, source: SourceFile, depth: number): Scoped | null {
    const { content } = source;
    const match = content.match(constDeclaration(name));
    if (!match || match.index === undefined) return null;
    const start = match.index + match[0].length;
    if (content[start] === "{") {
      return scoped(extractBalancedBraces(content, start + 1), source);
    }
    // a reference must end the statement: arithmetic or a ternary is unresolved
    const ref = parseReference(content, start);
    if (!ref || !STATEMENT_END.test(content.slice(ref.end))) return null;
    return this.resolve(content.slice(start, ref.end), source, depth + 1);
  }

  #functionResult(
    name: string,
    source: SourceFile,
    depth: number,
  ): Scoped | null {
    const { content } = source;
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
      return body === null ? null : this.#returnedObject(body, source, depth);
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
      return scoped(
        extractBalancedBraces(content, i + 1 + inner[0].length),
        source,
      );
    }
    if (content[i] === "{") {
      const body = extractBalancedBraces(content, i + 1);
      return body === null ? null : this.#returnedObject(body, source, depth);
    }
    return null;
  }

  /** only a function body with exactly one return at its own depth is read */
  #returnedObject(
    body: string,
    source: SourceFile,
    depth: number,
  ): Scoped | null {
    const returns = topLevelReturns(body);
    if (returns.length !== 1) return null;
    let i = returns[0];
    while (i < body.length && /\s/.test(body[i])) i++;
    if (body[i] === "(") {
      i++;
      while (i < body.length && /\s/.test(body[i])) i++;
      if (body[i] !== "{") return null;
    }
    if (body[i] === "{") {
      return scoped(extractBalancedBraces(body, i + 1), source);
    }
    const ref = parseReference(body, i);
    if (!ref || !/^\s*(?:;|$)/.test(body.slice(ref.end))) return null;
    return this.resolve(body.slice(i, ref.end), source, depth + 1);
  }

  #member(body: Scoped, member: string, depth: number): Scoped | null {
    const found = this.#lookupMember(body, member, depth);
    if (found.kind !== "found") return null;
    const { entry, source } = found;
    if (entry.body !== undefined) return { text: entry.body, source };
    return entry.expression === undefined
      ? null
      : this.resolve(entry.expression, source, depth + 1);
  }

  /** the last definition of the member wins, whether keyed or spread in */
  #lookupMember(
    { text, source }: Scoped,
    member: string,
    depth: number,
  ): MemberLookup {
    if (depth >= MAX_REFERENCE_DEPTH) {
      this.#depthLimited = true;
      return { kind: "unread" };
    }
    for (const entry of extractTopLevelEntries(text).toReversed()) {
      if (entry.form === "spread") {
        const found = this.#lookupInSpread(
          entry.expression ?? "",
          source,
          member,
          depth + 1,
        );
        if (found.kind === "absent") continue;
        return found;
      }
      if (entry.key === member) return { kind: "found", entry, source };
    }
    return { kind: "absent" };
  }

  #lookupInSpread(
    expression: string,
    source: SourceFile,
    member: string,
    depth: number,
  ): MemberLookup {
    const key = `${scopedKey(expression.trim(), source)}\0${member}`;
    const known = this.#members.get(key);
    if (known) return known;
    // memoised, and unread while in progress, so cycles end and a spread
    // repeated at every level is searched once
    this.#members.set(key, { kind: "unread" });
    const outer = this.#depthLimited;
    this.#depthLimited = false;
    const spread = this.resolve(expression, source, depth);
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

function scoped(text: string | null, source: SourceFile): Scoped | null {
  return text === null ? null : { text, source };
}

/** absent: the object certainly lacks the member; unread: something that might carry it could not be read */
type MemberLookup =
  | { kind: "found"; entry: TopLevelEntry; source: SourceFile }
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
  if (!/\/[/*]/.test(text)) return text;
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

/** a call's arguments, each also as code with its literals and comments blanked */
function splitArguments(text: string): { text: string; code: string }[] {
  const scan = newScanState();
  const parts: { text: string; code: string }[] = [];
  let depth = 0;
  let prev = "";
  let code = "";
  let start = 0;
  let i = 0;
  const push = (end: number) => {
    const part = text.slice(start, end).trim();
    if (part !== "") parts.push({ text: part, code });
    code = "";
  };
  while (i < text.length) {
    const next = skipNonCode(text, i, prev, scan);
    if (next !== i) {
      if (!isComment(text, i)) prev = '"';
      code += " ";
      i = next;
      continue;
    }
    const c = text[i];
    trackParen(text, i, scan);
    if (c === "," && depth === 0) {
      push(i);
      start = i + 1;
    } else code += c;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  push(text.length);
  return parts;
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
  /** spread and computed have an empty key; spread and shorthand carry an expression, computed its key in raw */
  form?: "spread" | "shorthand" | "computed";
}

const TOP_LEVEL_KEY =
  /\s*(?:([\w$]+)|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')\s*:/y;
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
      const start = i;
      skipValue();
      const computed = c === "["
        ? extractBalancedBrackets(valueFrom(start), 1)
        : null;
      if (computed !== null) {
        entries.push({ key: "", raw: `[${computed}]`, form: "computed" });
      }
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

function globalArgumentListing(
  source: SourceFile,
  model: ModelExport,
): SchemaListing {
  return listSchemaArguments(
    schemaExpression(model.entries, "globalArguments", source),
    extractGlobalArguments(source.content),
    new SchemaReader(),
    REGISTRY_LISTING_LIMITS.globalArgumentsPerModel,
  );
}

/** the last definition of a repeated key wins, as at runtime */
function schemaExpression(
  entries: TopLevelEntry[],
  key: string,
  source: SourceFile,
): Scoped | undefined {
  const text = entries.findLast((e) => e.key === key)?.expression;
  return text === undefined ? undefined : { text, source };
}

interface SchemaListing {
  arguments: ExtractedArgument[];
  gap?: Omit<ArgumentGap, "method">;
}

/**
 * inline is what the pattern reader finds. The secret-safe-docs score reads
 * types and sensitive marks from the listing, so an argument only the schema
 * reader finds never changes what that check treats as a secret.
 */
function listSchemaArguments(
  expression: Scoped | undefined,
  inline: ExtractedArgument[],
  reader: SchemaReader,
  limit: number,
  unreadSpreads: string[] = [],
): SchemaListing {
  const reading = expression && reader.readObject(expression);
  if (!reading) {
    const unread = expression
      ? [sourceLabel(expression.text), ...unreadSpreads]
      : unreadSpreads;
    if (unread.length === 0) return { arguments: inline };
    return {
      arguments: inline,
      gap: {
        untyped: [],
        undescribed: [],
        unread,
        approximate: [],
        overLimit: [],
      },
    };
  }

  const known = new Map<string, ExtractedArgument[]>();
  for (const argument of inline) {
    known.set(argument.name, [...known.get(argument.name) ?? [], argument]);
  }
  // found inside another field's schema, so not arguments; one the score reads stays
  const nested = [...known.entries()].filter(([name, found]) =>
    !reading.fields.has(name) &&
    (namesSecretValue(name) || found.some((a) => a.sensitive))
  ).map(([, found]) => scoredArgument(found));

  const names = [...reading.fields.keys()];
  let room = limit - nested.length - names.filter((n) => known.has(n)).length;
  const listed: ExtractedArgument[] = [];
  const untyped: string[] = [];
  const undescribed: string[] = [];
  const overLimit: string[] = [];
  for (const [name, field] of reading.fields) {
    const found = known.get(name);
    if (!found && room-- <= 0) {
      overLimit.push(name);
      continue;
    }
    const { type, description, required } = field;
    if (found) {
      listed.push({ ...scoredArgument(found, type), description, required });
    } else {
      if (type === "") untyped.push(name);
      listed.push({
        name,
        type: namesSecretValue(name) ? "" : type,
        description,
        required,
      });
    }
    if (field.undescribed && type !== "") undescribed.push(name);
  }

  const { approximate } = reading;
  const unread = [...reading.unread, ...unreadSpreads];
  const complete = [untyped, undescribed, unread, approximate, overLimit]
    .every((list) => list.length === 0);
  return {
    arguments: [...listed, ...nested],
    ...(complete
      ? {}
      : { gap: { untyped, undescribed, unread, approximate, overLimit } }),
  };
}

/** one argument for a name found several times, sensitive when any of them is */
function scoredArgument(
  found: ExtractedArgument[],
  type?: string,
): ExtractedArgument {
  const { sensitive: _, ...argument } = found.find((a) => a.type === type) ??
    found[0];
  return found.some((a) => a.sensitive)
    ? { ...argument, sensitive: true }
    : argument;
}

interface ArgumentReading {
  type: string;
  description: string;
  required: boolean;
  /** the schema sets a description the source text does not show */
  undescribed: boolean;
}

interface SchemaReading {
  fields: Map<string, ArgumentReading>;
  unread: string[];
  approximate: string[];
}

const OBJECT_FACTORIES = new Set(["object", "strictObject", "looseObject"]);

const FIELD_KEEPING_CALLS = new Set([
  "brand",
  "catch",
  "catchall",
  "check",
  "clone",
  "default",
  "describe",
  "loose",
  "meta",
  "nullable",
  "nullish",
  "optional",
  "passthrough",
  "pipe",
  "prefault",
  "readonly",
  "refine",
  "register",
  "strict",
  "strip",
  "superRefine",
  "transform",
]);

const UNWRAPPING_CALLS = new Set([
  "nonoptional",
  "removeCatch",
  "removeDefault",
  "unwrap",
]);

const OPTIONAL_CALLS = new Set([
  "catch",
  "default",
  "nullable",
  "nullish",
  "optional",
  "prefault",
]);

const SCHEMA_CALL = /(?<![\w$.])z\s*\.[\w$.\s]*\(/;

/** a chain link, whose arguments refer to names in the file it is written in */
interface ScopedLink extends ChainLink {
  text: string;
  source: SourceFile;
}

interface FollowedChain {
  links: ScopedLink[];
  /** the arguments of the function call the chain starts with, if it does */
  call?: Scoped;
}

/**
 * has the resolver's limits: a const is found by name anywhere in a file's
 * text, and references are followed to a capped depth
 */
class SchemaReader {
  readonly #resolver: ObjectLiteralResolver;
  readonly #consts = new Map<string, Scoped | null>();
  // null while in progress, so a cycle ends and a repeated spread is read once
  readonly #shapes = new Map<string, SchemaReading | null>();
  // from is the depth a reading holds from, above 0 when the cap cut it short
  readonly #callArguments = new Map<
    string,
    { reading: ArgumentReading | null; from: number }
  >();
  #depthLimited = false;

  constructor(resolver = new ObjectLiteralResolver()) {
    this.#resolver = resolver;
  }

  /** null when the expression does not lead to an object schema */
  readObject(expression: Scoped): SchemaReading | null {
    return this.#readObjectChain(this.#schemaLinks(expression), 0);
  }

  /** null too for a chain that starts with a call, which may return anything */
  #schemaLinks(expression: Scoped): ScopedLink[] | null {
    const chain = this.#followed(expression);
    return chain && !chain.call ? chain.links : null;
  }

  #readObjectChain(
    links: ScopedLink[] | null,
    depth: number,
  ): SchemaReading | null {
    const factory = links?.[0];
    if (
      !links || factory?.args === undefined ||
      !OBJECT_FACTORIES.has(factory.name)
    ) return null;
    const shape = this.#readShape(factory.args, factory.source, depth);
    if (shape === null) return null;

    const reading = copyReading(shape);
    for (const { name, args, source } of links.slice(1)) {
      if (args === undefined) return null;
      if (FIELD_KEEPING_CALLS.has(name)) continue;
      if (name !== "extend" && name !== "safeExtend") {
        reading.approximate.push(name);
        continue;
      }
      const more = this.#readShape(args, source, depth);
      if (more) addReading(reading, more);
      else reading.unread.push(sourceLabel(`.${name}(${args.trim()})`));
    }
    return reading;
  }

  #readShape(
    expression: string,
    source: SourceFile,
    depth: number,
  ): SchemaReading | null {
    const text = withoutComments(expression).trim().replace(/,$/, "");
    if (text.startsWith("{")) {
      const body = extractBalancedBraces(text, 1);
      return body === null
        ? null
        : this.#readEntries({ text: body, source }, depth);
    }
    const key = scopedKey(text, source);
    const known = this.#shapes.get(key);
    if (known !== undefined) return known;
    if (depth >= MAX_REFERENCE_DEPTH) return null;
    this.#shapes.set(key, null);
    const body = this.#resolver.resolve(text, source);
    const reading = body === null
      ? this.#readShapeOf({ text, source }, depth)
      : this.#readEntries(body, depth + 1);
    this.#shapes.set(key, reading);
    return reading;
  }

  #readShapeOf(expression: Scoped, depth: number): SchemaReading | null {
    const links = this.#schemaLinks(expression);
    const last = links?.at(-1);
    if (!links || last?.name !== "shape" || last.args !== undefined) {
      return null;
    }
    return this.#readObjectChain(links.slice(0, -1), depth + 1);
  }

  #readEntries({ text, source }: Scoped, depth: number): SchemaReading {
    const reading: SchemaReading = {
      fields: new Map(),
      unread: [],
      approximate: [],
    };
    for (const entry of extractTopLevelEntries(text)) {
      if (entry.form === "computed") {
        reading.unread.push(sourceLabel(entry.raw ?? ""));
      } else if (entry.form === "spread") {
        const spread = entry.expression ?? "";
        const inner = this.#readShape(spread, source, depth);
        if (inner) addReading(reading, inner);
        else reading.unread.push(sourceLabel(`...${spread}`));
      } else {
        reading.fields.set(
          entry.key,
          this.#readField({ text: entry.expression ?? "", source }),
        );
      }
    }
    return reading;
  }

  #readField(expression: Scoped, depth = 0): ArgumentReading {
    const chain = this.#followed(expression);
    if (chain?.call) return this.#readWrapped(chain.call, chain.links, depth);
    const links = chain?.links ?? [];
    const base = links.findIndex((l) => l.args !== undefined);
    const rest = links.slice(base + 1);
    const inline = parseSchemaChain(withoutComments(expression.text).trim());
    if (
      base === -1 ||
      rest.some((l) => l.args === undefined || UNWRAPPING_CALLS.has(l.name))
    ) {
      // calls written on a schema that cannot be read still show what they set
      return {
        type: "",
        ...chainedSettings(
          "",
          inline?.text.slice(inline.links[0]?.start ?? inline.text.length) ??
            "",
          inline?.links ?? [],
        ),
      };
    }
    const type = links.slice(0, base + 1).map((l) => l.name).join(".");
    const calls = rest.map((l) => l.text).join("");
    return {
      type,
      ...chainedSettings(type, calls, rest, inline?.root === "z"),
    };
  }

  /** a field whose schema is passed through a function, as in wrap(z.string()).optional() */
  #readWrapped(
    call: Scoped,
    links: ScopedLink[],
    depth: number,
  ): ArgumentReading {
    // a member that is not called, as in wrap(X).shape.a, leads to another schema
    const member = links.findLastIndex((l) => l.args === undefined);
    const calls = links.slice(member + 1);
    const inner = member === -1 ? this.#readCallArgument(call, depth) : null;
    let type = inner?.type ?? "";
    let required = inner?.required ?? true;
    for (const { name } of calls) {
      if (UNWRAPPING_CALLS.has(name)) {
        type = "";
        required = true;
      } else if (OPTIONAL_CALLS.has(name)) required = false;
    }
    const { description, undescribed } = inner && !calls.some(setsDescription)
      ? inner
      : chainedSettings("", "", calls);
    return { type, description, required, undescribed };
  }

  /** the schema passed to a call, or null when it is unclear which one that is */
  #readCallArgument(call: Scoped, depth: number): ArgumentReading | null {
    const key = scopedKey(call.text, call.source);
    const known = this.#callArguments.get(key);
    if (known && depth >= known.from) {
      this.#depthLimited ||= known.from > 0;
      return known.reading;
    }
    if (depth >= MAX_REFERENCE_DEPTH) {
      this.#depthLimited = true;
      return null;
    }
    this.#callArguments.set(key, { reading: null, from: 0 });
    const outer = this.#depthLimited;
    this.#depthLimited = false;
    const reading = this.#passedSchema(call, depth);
    // one cut short by the depth cap could succeed from a shallower start
    this.#callArguments.set(key, {
      reading,
      from: this.#depthLimited ? depth : 0,
    });
    this.#depthLimited ||= outer;
    return reading;
  }

  #passedSchema(
    { text, source }: Scoped,
    depth: number,
  ): ArgumentReading | null {
    const [first, ...others] = splitArguments(text);
    if (!first) return null;
    if (others.length > 0) {
      // a const passed with more, as in fieldOf(Base, "region"), may be picked from
      if (parseSchemaChain(first.text)?.root !== "z") return null;
      const second = others.some((other) =>
        SCHEMA_CALL.test(other.code) ||
        this.#readField({ text: other.text, source }, depth + 1).type !== ""
      );
      if (second || this.#depthLimited) return null;
    }
    const reading = this.#readField({ text: first.text, source }, depth + 1);
    return reading.type === "" ? null : reading;
  }

  /** the links after z or a call, with leading const references replaced by what they hold */
  #followed(expression: Scoped): FollowedChain | null {
    let { text, source } = expression;
    text = withoutComments(text).trim();
    let links: ScopedLink[] = [];
    for (let i = 0; i <= MAX_REFERENCE_DEPTH; i++) {
      const chain = parseSchemaChain(text);
      if (
        !chain || !REFERENCE_TAIL.test(text.slice(chain.text.length).trim())
      ) return null;
      links = [...scopedLinks(chain, source), ...links];
      if (chain.rootArgs !== undefined) {
        return { links, call: { text: chain.rootArgs, source } };
      }
      if (chain.root === "z") return { links };
      const value = this.#constSchema(chain.root, source);
      if (value === null) return null;
      ({ text, source } = value);
    }
    return null;
  }

  #constSchema(root: string, from: SourceFile): Scoped | null {
    const { source, name } = from.locate(root) ?? { source: from, name: root };
    const key = scopedKey(name, source);
    const known = this.#consts.get(key);
    if (known !== undefined) return known;
    const { content } = source;
    const match = content.match(constDeclaration(name));
    let value: Scoped | null = null;
    if (match && match.index !== undefined) {
      const start = match.index + match[0].length;
      const chain = parseSchemaChain(content, start);
      if (chain && SCHEMA_END.test(content.slice(start + chain.text.length))) {
        value = { text: withoutComments(chain.text).trim(), source };
      }
    }
    this.#consts.set(key, value);
    return value;
  }
}

function scopedLinks(chain: SchemaChain, source: SourceFile): ScopedLink[] {
  return chain.links.map((link, i) => ({
    ...link,
    text: chain.text.slice(link.start, chain.links[i + 1]?.start),
    source,
  }));
}

const SCHEMA_END = /^[ \t]*(?:(?:as|satisfies)\b[^;\n]*)?(?:;|\/[/*]|\r?\n|$)/;

function copyReading(reading: SchemaReading): SchemaReading {
  return {
    fields: new Map(reading.fields),
    unread: [...reading.unread],
    approximate: [...reading.approximate],
  };
}

function addReading(into: SchemaReading, from: SchemaReading): void {
  for (const [name, field] of from.fields) into.fields.set(name, field);
  into.unread = into.unread.concat(from.unread);
  into.approximate = into.approximate.concat(from.approximate);
}

/**
 * the last description wins, as in zod, so a field's own replaces its const's;
 * inline reads as the pattern reader does, where the first quoted one wins
 */
function chainedSettings(
  type: string,
  chain: string,
  links: ChainLink[],
  inline = false,
): Omit<ArgumentReading, "type"> {
  const calls = links.flatMap(({ name, args }) =>
    args === undefined ? [] : [{ method: name, args }]
  );
  const description = inline
    ? fieldDescription(calls, chain)
    : lastDescription(calls);
  return {
    description,
    required: isRequired(type, chain),
    undescribed: description === "" &&
      calls.some(({ method, args }) =>
        method === "describe"
          ? !/^\s*(?:""|''|``)?\s*$/.test(args)
          : method === "meta" &&
            (!args.trimStart().startsWith("{") || metaDescription(args) === "")
      ),
  };
}

function setsDescription({ name, args = "" }: ChainLink): boolean {
  return name === "describe" ||
    (name === "meta" &&
      (!args.trimStart().startsWith("{") ||
        metaDescription(args) !== undefined));
}

interface ChainLink {
  name: string;
  /** absent for a member that is not called */
  args?: string;
  /** where its dot is in the chain's text */
  start: number;
}

interface SchemaChain {
  root: string;
  /** set when the root is itself called, as in wrap(...).optional() */
  rootArgs?: string;
  links: ChainLink[];
  text: string;
}

/** reads name.member.call(...).call(...) or name(...).call(...), stopping at the first text that does not continue it */
function parseSchemaChain(source: string, start = 0): SchemaChain | null {
  let i = start;
  const skipSpace = () => {
    while (i < source.length) {
      if (/\s/.test(source[i])) i++;
      else if (isComment(source, i)) {
        const line = source[i + 1] === "/";
        const end = source.indexOf(line ? "\n" : "*/", i + 2);
        i = end === -1 ? source.length : end + (line ? 1 : 2);
      } else return;
    }
  };
  const identifier = (): string | null => {
    IDENTIFIER.lastIndex = i;
    const match = IDENTIFIER.exec(source);
    if (!match) return null;
    i = IDENTIFIER.lastIndex;
    return match[0];
  };

  const root = identifier();
  if (root === null) return null;
  let end = i;
  const links: ChainLink[] = [];
  let rootArgs: string | undefined;
  skipSpace();
  if (source[i] === "(") {
    const close = findClosingParen(source, i);
    if (close === -1) return null;
    rootArgs = source.slice(i + 1, close);
    i = close + 1;
    end = i;
  }
  while (true) {
    skipSpace();
    if (source[i] !== "." || source[i + 1] === ".") break;
    const dot = i++;
    skipSpace();
    const name = identifier();
    if (name === null) return null;
    end = i;
    const link: ChainLink = { name, start: dot - start };
    links.push(link);
    skipSpace();
    if (source[i] !== "(") continue;
    const close = findClosingParen(source, i);
    if (close === -1) return null;
    link.args = source.slice(i + 1, close);
    i = close + 1;
    end = i;
  }
  return { root, rootArgs, links, text: source.slice(start, end) };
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

    args.push({
      name,
      type: baseType,
      description,
      required: isRequired(baseType, chain),
      ...(MARKED_SENSITIVE.test(chain.replace(DESCRIBE_CALL, ""))
        ? { sensitive: true as const }
        : {}),
    });

    fieldStartPattern.lastIndex = pos;
  }

  return args;
}

/**
 * required unless the chain lets undefined through or replaces it (optional,
 * nullish, default, catch, prefault); nullable counts too, kept for
 * compatibility though Zod rejects undefined for it
 */
function isRequired(baseType: string, chain: string): boolean {
  return baseType !== "optional" && baseType !== "nullish" &&
    !chain.includes(".optional()") &&
    !chain.includes(".nullable()") &&
    !chain.includes(".nullish()") &&
    !chain.includes(".default(") &&
    !chain.includes(".catch(") &&
    !chain.includes(".prefault(");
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
  return lastDescription(calls);
}

function lastDescription(calls: ChainCall[]): string {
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
    configFields: listSchemaArguments(
      schemaExpression(
        extractTopLevelEntries(datastoreBody),
        "configSchema",
        loneSource(content),
      ),
      configFields,
      new SchemaReader(),
      REGISTRY_LISTING_LIMITS.configFieldsPerDatastore,
    ).arguments,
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

function extractEventSourceFromSource(
  content: string,
  filePath: string,
  eventSourcesDir: string,
): ExtractedEventSource | null {
  const eventSourceMatch = content.match(
    /export\s+const\s+eventSource\s*(?::[^=]*)?=\s*\{/,
  );
  if (!eventSourceMatch || eventSourceMatch.index === undefined) return null;

  const eventSourceStart = eventSourceMatch.index + eventSourceMatch[0].length;
  const eventSourceBody = extractBalancedBraces(content, eventSourceStart);
  if (!eventSourceBody) return null;
  // read inside the export: create is too common a word to look for in the file
  if (!/(?<![.\w])create\s*(?:[:(,}]|$)/.test(eventSourceBody)) return null;

  const typeMatch = eventSourceBody.match(/type:\s*["']([^"']+)["']/);
  if (!typeMatch) return null;

  const nameMatch = eventSourceBody.match(/(?<![.\w])name:\s*["']([^"']+)["']/);
  const descMatch = eventSourceBody.match(
    /(?<![.\w])description:\s*(?:"([^"]*?)"|'([^']*?)')/,
  );

  return {
    fileName: contentFileName(eventSourcesDir, filePath),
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
