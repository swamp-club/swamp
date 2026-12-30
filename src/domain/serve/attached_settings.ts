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

/** where a setting given to an attached swamp serve belongs instead, or that it passes */
export type AttachedSettingKind =
  | "allowed"
  /** the host sets it for every workspace, from host.yaml */
  | "host-yaml"
  /** host.yaml has no such setting */
  | "unsupported"
  /** only a host gives it to the serves it starts */
  | "host-only"
  | "serve-yaml"
  | "config"
  /** read from the shell, which the workspace is given */
  | "shell-env";

export interface ServeOptionSpec {
  readonly name: string;
  /** every spelling, with its dashes */
  readonly flags: readonly string[];
  readonly hidden: boolean;
}

const ALLOWED: ReadonlySet<string> = new Set(["repo-dir", "via-host"]);

const HOST_YAML: ReadonlySet<string> = new Set([
  "port",
  "host",
  "address",
  "cert-file",
  "key-file",
  "trust-proxy",
  "trusted-proxy-hops",
  "oauth-client-secret-file",
]);

const UNSUPPORTED: ReadonlySet<string> = new Set([
  "trusted-hosts",
  "reuse-port",
]);

/** flags whose value the shell's environment carries instead */
const SHELL_ENV: ReadonlySet<string> = new Set(["club-api-key-file"]);

/** keys of .swamp/serve.yaml the host overrides for every child; tls holds the nested ones */
const LISTENER_KEYS = [
  "port",
  "host",
  "address",
  "trust-proxy",
  "trusted-proxy-hops",
] as const;
const UNSUPPORTED_KEYS = ["trusted-hosts", "reuse-port"] as const;
const LISTENER_TLS_KEYS = ["cert-file", "key-file"] as const;

/** a hidden option is one a host passes its children; every other unknown one is a repo setting */
export function classifyServeOption(
  option: ServeOptionSpec,
): AttachedSettingKind {
  const name = option.name.replace(/^no-/, "");
  if (ALLOWED.has(name)) return "allowed";
  if (option.hidden) return "host-only";
  if (name === "config") return "config";
  if (HOST_YAML.has(name)) return "host-yaml";
  if (UNSUPPORTED.has(name)) return "unsupported";
  if (SHELL_ENV.has(name)) return "shell-env";
  return "serve-yaml";
}

export interface AttachedSettingsInput {
  readonly options: readonly ServeOptionSpec[];
  /** flag names given on the command line, without dashes, as parseExplicitFlags gives them */
  readonly explicitFlags: ReadonlySet<string>;
  /** the shell's environment */
  readonly env: Readonly<Record<string, string>>;
  /** the serve variables, keyed by the camelCase option each sets */
  readonly serveVariables: Readonly<Record<string, string>>;
  /** variables the host gives every child itself, so a shell may set them */
  readonly sharedVariables: ReadonlySet<string>;
  /** .swamp/serve.yaml parsed; null when absent or unparseable */
  readonly serveYaml: unknown;
  readonly serveYamlPath: string;
  readonly hostYamlPath: string;
  /** the variable that names the collective key's file */
  readonly apiKeyFileVariable: string;
  /** the variable that overrides a repo's datastore, which a host never gives a workspace */
  readonly datastoreVariable: string;
  /** the repo's marker file, where its datastore is set */
  readonly repoMarkerPath: string;
  /** Windows reads variable names in any case; Linux and macOS only as written */
  readonly envNamesIgnoreCase: boolean;
}

/** every refusal at once, each naming where the setting belongs */
export function attachedSettingsRefusals(
  input: AttachedSettingsInput,
): string[] {
  const refusals: string[] = [];
  for (const option of input.options) {
    const given = option.flags.map((flag) => flag.replace(/^-+/, "")).find(
      (flag) => input.explicitFlags.has(flag),
    );
    if (given === undefined) continue;
    const message = flagRefusal(
      `--${given}`,
      classifyServeOption(option),
      input,
    );
    if (message !== null) refusals.push(message);
  }
  const byName = new Map(
    input.options.map((option) => [option.name.replace(/^no-/, ""), option]),
  );
  const fold = (name: string) =>
    input.envNamesIgnoreCase ? name.toUpperCase() : name;
  const shared = new Set([...input.sharedVariables].map(fold));
  const variables = new Map(
    Object.entries(input.serveVariables).map(([key, name]) => [
      fold(name),
      kebabOf(key),
    ]),
  );
  const setNames = Object.keys(input.env)
    .filter((name) => variables.has(fold(name)))
    .filter((name) => !shared.has(fold(name)))
    .sort();
  for (const name of setNames) {
    const option = variables.get(fold(name))!;
    const spec = byName.get(option);
    const kind = spec === undefined ? "serve-yaml" : classifyServeOption(spec);
    refusals.push(variableRefusal(name, kind, input));
  }
  // an empty value is unset, as the CLI reads it
  const datastore = Object.keys(input.env).find((name) =>
    fold(name) === fold(input.datastoreVariable) &&
    input.env[name] !== ""
  );
  if (datastore !== undefined) {
    refusals.push(
      `${datastore} is set in this shell, but a workspace under a serve host always uses the datastore set in ${input.repoMarkerPath}, so the serve and this shell's commands would use different datastores: unset it, and set the repo's datastore with swamp datastore setup.`,
    );
  }
  for (const refusal of serveYamlRefusals(input)) refusals.push(refusal);
  return refusals;
}

function flagRefusal(
  flag: string,
  kind: AttachedSettingKind,
  input: AttachedSettingsInput,
): string | null {
  switch (kind) {
    case "allowed":
      return null;
    case "host-yaml":
      return `${flag} is a listener setting, which the serve host sets for every workspace: set it in ${input.hostYamlPath}.`;
    case "unsupported":
      return `${flag} is not supported under a serve host, since ${input.hostYamlPath} has no such setting.`;
    case "host-only":
      return `${flag} is given only by a serve host to the serves it starts.`;
    case "config":
      return `${flag} is refused: under a serve host a workspace reads only its own ${input.serveYamlPath}.`;
    case "shell-env":
      return `${flag} is refused: set ${input.apiKeyFileVariable} in the shell instead, which the workspace is given.`;
    case "serve-yaml":
      return `${flag} is refused: under a serve host a repo's settings come from files only. Set it in ${input.serveYamlPath}.`;
  }
}

function variableRefusal(
  name: string,
  kind: AttachedSettingKind,
  input: AttachedSettingsInput,
): string {
  switch (kind) {
    case "host-yaml":
      return `${name} is set in this shell, but it is a listener setting the serve host sets for every workspace: unset it, and set it in ${input.hostYamlPath}.`;
    case "unsupported":
      return `${name} is set in this shell, but it is not supported under a serve host: unset it.`;
    default:
      return `${name} is set in this shell, but under a serve host a repo's settings come from files only: unset it, and set it in ${input.serveYamlPath}.`;
  }
}

function serveYamlRefusals(input: AttachedSettingsInput): string[] {
  const yaml = input.serveYaml;
  if (!isMapping(yaml)) return [];
  const refusals: string[] = [];
  const listener = (key: string) =>
    `${key} in ${input.serveYamlPath} is a listener setting, which the serve host sets for every workspace and would override: move it to ${input.hostYamlPath}.`;
  for (const key of LISTENER_KEYS) {
    if (key in yaml) refusals.push(listener(key));
  }
  const tls = yaml["tls"];
  if (isMapping(tls)) {
    for (const key of LISTENER_TLS_KEYS) {
      if (key in tls) refusals.push(listener(`tls.${key}`));
    }
  }
  for (const key of UNSUPPORTED_KEYS) {
    if (key in yaml) {
      refusals.push(
        `${key} in ${input.serveYamlPath} is not supported under a serve host: remove it.`,
      );
    }
  }
  return refusals;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function kebabOf(camel: string): string {
  return camel.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}
