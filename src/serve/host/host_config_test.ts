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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join, resolve } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { assertPathEquals } from "../../infrastructure/persistence/path_test_helpers.ts";
import { HostConfig, type HostConfigInput } from "./host_config.ts";
import { hostLayout } from "./host_layout.ts";

const CONFIG_DIR = resolve("config-dir");
const DATA_DIR = resolve("data-dir");

function parse(yaml: string): HostConfig {
  return HostConfig.parse(
    yaml,
    hostLayout({ configDir: CONFIG_DIR, dataDir: DATA_DIR }),
  );
}

function refusal(yaml: string): string {
  return assertThrows(() => parse(yaml), UserError).message;
}

Deno.test("HostConfig.parse: a minimal file listens on loopback over http", () => {
  const config = parse("address: http://127.0.0.1:8080\n");
  assertEquals(config.listen, {
    host: "127.0.0.1",
    port: 8080,
    certFile: null,
    keyFile: null,
  });
  assertEquals(config.protocol, "http");
  assertEquals(config.offLoopback, false);
  assertEquals(config.root, null);
  assertEquals(config.trustProxy, false);
  assertEquals(config.trustedProxyHops, 1);
  assertEquals(config.oauthClient, null);
  assertPathEquals(config.stateDir, join(DATA_DIR, "host"));
});

Deno.test("HostConfig.parse: TLS resolves both files against the config dir and defaults to 443", () => {
  const config = parse(
    [
      "listen:",
      "  host: 0.0.0.0",
      "  cert-file: tls/cert.pem",
      "  key-file: /etc/swamp/key.pem",
      "address: https://serve.acme.internal",
      "root: ../root-repo",
    ].join("\n"),
  );
  assertEquals(config.listen.port, 443);
  assertEquals(config.protocol, "https");
  assertEquals(config.offLoopback, true);
  assertPathEquals(
    config.listen.certFile!,
    join(CONFIG_DIR, "tls", "cert.pem"),
  );
  assertPathEquals(config.listen.keyFile!, resolve("/etc/swamp/key.pem"));
  assertPathEquals(config.root!, resolve(CONFIG_DIR, "..", "root-repo"));
});

Deno.test("HostConfig: derives each child's address and the trusted host from the public address", () => {
  const plain = parse("address: https://Serve.Acme.Internal/\n");
  assertEquals(plain.address, "https://serve.acme.internal");
  assertEquals(plain.trustedHost, "serve.acme.internal");
  assertEquals(
    plain.childAddress("edge-dns"),
    "https://serve.acme.internal/w/edge-dns",
  );

  const proxied = parse("address: https://acme.example:8443/swamp/\n");
  assertEquals(proxied.trustedHost, "acme.example:8443");
  assertEquals(
    proxied.childAddress("edge-dns"),
    "https://acme.example:8443/swamp/w/edge-dns",
  );
});

Deno.test("HostConfig.parse: names the field that is wrong", () => {
  const cases: Array<[string, string]> = [
    ["", "address"],
    ["address: 7\n", "address"],
    ["address: http://a\nlisten:\n  port: 70000\n", "listen.port"],
    ["address: http://a\nlisten:\n  port: 1.5\n", "listen.port"],
    ["address: http://a\nlisten:\n  bind: x\n", "listen"],
    ["address: http://a\nextra: true\n", "extra"],
    ["address: http://a\ntrust-proxy: yes please\n", "trust-proxy"],
    ["address: not a url\n", "address not a url is not a URL"],
    ["address: ftp://a\n", "must be an http or https URL"],
    ["address: https://u:p@a\n", "credentials"],
    ["address: https://a/?x=1\n", "query or fragment"],
    ["address: http://a\nlisten:\n  cert-file: c.pem\n", "given together"],
    ["address: [\n", "not valid YAML"],
    ["version: 0\naddress: http://a\n", "version"],
    ["version: 1.5\naddress: http://a\n", "version"],
    ["version: one\naddress: http://a\n", "version"],
    ["version:\naddress: http://a\n", "version"],
    ["address: http://a\noauth-client:\n  id: c\n", "oauth-client.secret-file"],
    [
      "address: http://a\noauth-client:\n  secret-file: s\n",
      "oauth-client.id",
    ],
    [
      "address: http://a\noauth-client:\n  id: c\n  secret-file: s\n  secret: x\n",
      "oauth-client",
    ],
  ];
  for (const [yaml, expected] of cases) {
    const message = refusal(yaml);
    assertStringIncludes(message, "Invalid host.yaml", yaml);
    assertStringIncludes(message, expected, yaml);
  }
});

Deno.test("HostConfig.parse: trusted-proxy-hops counts the proxies trust-proxy trusts", () => {
  const address = "address: https://serve.acme.internal\n";
  assertEquals(
    parse(`${address}trust-proxy: true\ntrusted-proxy-hops: 2\n`)
      .trustedProxyHops,
    2,
  );
  assertStringIncludes(
    refusal(`${address}trusted-proxy-hops: 2\n`),
    "set trust-proxy: true as well",
  );
  assertStringIncludes(
    refusal(`${address}trust-proxy: true\ntrusted-proxy-hops: 0\n`),
    "trusted-proxy-hops",
  );
});

Deno.test("HostConfig.parse: refuses an off-loopback listener without TLS, as serve does", () => {
  assertStringIncludes(
    refusal("address: http://a\nlisten:\n  host: 0.0.0.0\n"),
    "requires TLS",
  );
});

Deno.test("HostConfig.parse: allow-unauthenticated-behind-proxy needs a loopback host behind a proxy", () => {
  for (
    const address of [
      "http://127.0.0.1:8080",
      "http://localhost",
      "http://[::1]",
    ]
  ) {
    assertStringIncludes(
      refusal(
        `address: ${address}\nallow-unauthenticated-behind-proxy: true\n`,
      ),
      "allow-unauthenticated-behind-proxy applies only",
      address,
    );
  }
  assertEquals(
    parse(
      "address: https://serve.acme.internal\nallow-unauthenticated-behind-proxy: true\n",
    ).allowUnauthenticatedBehindProxy,
    true,
  );
  assertStringIncludes(
    refusal(
      [
        "address: https://a",
        "listen: {host: 0.0.0.0, cert-file: c, key-file: k}",
        "trust-proxy: true",
        "allow-unauthenticated-behind-proxy: true",
      ].join("\n"),
    ),
    "allow-unauthenticated-behind-proxy applies only",
  );
});

Deno.test("HostConfig.noAuthRefusal: refuses auth mode none off loopback and behind a proxy unless overridden", () => {
  for (
    const address of [
      "http://127.0.0.1:8080",
      "http://localhost",
      "http://127.0.0.2",
      "http://[::1]:8080",
    ]
  ) {
    assertEquals(parse(`address: ${address}\n`).noAuthRefusal(), null, address);
  }
  assertStringIncludes(
    parse(
      "address: https://a\nlisten: {host: 0.0.0.0, cert-file: c, key-file: k}\n",
    ).noAuthRefusal()!,
    "off loopback",
  );
  const proxied = parse("address: https://a\ntrust-proxy: true\n");
  assertStringIncludes(proxied.noAuthRefusal()!, "trust-proxy: true");
  assertStringIncludes(
    proxied.noAuthRefusal()!,
    "allow-unauthenticated-behind-proxy",
  );
  assertEquals(
    parse(
      "address: https://a\ntrust-proxy: true\nallow-unauthenticated-behind-proxy: true\n",
    ).noAuthRefusal(),
    null,
  );
});

Deno.test("HostConfig.noAuthRefusal: a loopback host whose address is a public name is behind an undeclared proxy", () => {
  const undeclared = parse("address: https://serve.acme.internal\n");
  assertStringIncludes(undeclared.noAuthRefusal()!, "serve.acme.internal");
  assertStringIncludes(undeclared.noAuthRefusal()!, "not loopback");
  assertStringIncludes(
    undeclared.noAuthRefusal()!,
    "allow-unauthenticated-behind-proxy",
  );
  assertEquals(
    parse(
      "address: https://serve.acme.internal\nallow-unauthenticated-behind-proxy: true\n",
    ).noAuthRefusal(),
    null,
  );
});

Deno.test("HostConfig.parse: an OAuth client keeps its id and resolves the secret file against the config dir", () => {
  const config = parse(
    "address: http://a\noauth-client:\n  id: client-123\n  secret-file: secrets/oauth\n",
  );
  assertEquals(config.oauthClient?.id, "client-123");
  assertPathEquals(
    config.oauthClient!.secretFile,
    join(CONFIG_DIR, "secrets", "oauth"),
  );
  const absolute = parse(
    "address: http://a\noauth-client:\n  id: c\n  secret-file: /run/secrets/oauth\n",
  );
  assertPathEquals(
    absolute.oauthClient!.secretFile,
    resolve("/run/secrets/oauth"),
  );
});

Deno.test("HostConfig.parse: refuses an OAuth client secret file inside the root repo", () => {
  const cases: Array<[string, string]> = [
    ["root-repo/secret", "inside the root repo"],
    ["root-repo/.swamp/secret", "inside the root repo"],
  ];
  for (const [secretFile, expected] of cases) {
    const message = refusal(
      `address: http://a\nroot: root-repo\noauth-client:\n  id: c\n  secret-file: ${secretFile}\n`,
    );
    assertStringIncludes(message, "oauth-client.secret-file", secretFile);
    assertStringIncludes(message, expected, secretFile);
  }
  assertEquals(
    parse(
      "address: http://a\nroot: root-repo\noauth-client:\n  id: c\n  secret-file: root-repo-secret\n",
    ).oauthClient !== null,
    true,
  );
});

Deno.test("HostConfig.parse: relative paths are taken from the config dir and the state folder is under the data dir", () => {
  const config = parse(
    [
      "listen:",
      "  cert-file: tls/cert.pem",
      "  key-file: tls/key.pem",
      "address: https://serve.acme.internal",
      "root: root-repo",
      "oauth-client:",
      "  id: c",
      "  secret-file: secrets/oauth",
    ].join("\n"),
  );
  assertPathEquals(config.stateDir, join(DATA_DIR, "host"));
  assertPathEquals(
    config.listen.certFile!,
    join(CONFIG_DIR, "tls", "cert.pem"),
  );
  assertPathEquals(config.listen.keyFile!, join(CONFIG_DIR, "tls", "key.pem"));
  assertPathEquals(config.root!, join(CONFIG_DIR, "root-repo"));
  assertPathEquals(
    config.oauthClient!.secretFile,
    join(CONFIG_DIR, "secrets", "oauth"),
  );
});

Deno.test("HostConfig.parse: version 1 reads as a file without a version", () => {
  const without = parse("address: http://127.0.0.1:8080\n");
  const withVersion = parse("version: 1\naddress: http://127.0.0.1:8080\n");
  assertEquals(withVersion.listen, without.listen);
  assertEquals(withVersion.address, without.address);
  assertEquals(withVersion.root, without.root);
  assertEquals(withVersion.oauthClient, without.oauthClient);
});

Deno.test("HostConfig.parse: a later version is refused, naming it and saying to upgrade swamp", () => {
  for (
    const yaml of [
      "version: 2\naddress: http://a\n",
      "version: 2\naddress: http://a\nworkspaces: here\n",
      "version: 2\n",
    ]
  ) {
    const message = refusal(yaml);
    assertStringIncludes(message, "Invalid host.yaml", yaml);
    assertStringIncludes(message, "version 2 needs a newer swamp", yaml);
    assertStringIncludes(message, "upgrade swamp", yaml);
  }
});

Deno.test("HostConfig.parse: host.yaml still refuses unknown keys", () => {
  assertStringIncludes(
    assertThrows(
      () => parse("address: http://a\nworkspaces: here\n"),
      UserError,
    ).message,
    "Invalid host.yaml",
  );
});

Deno.test("HostConfig.parse: a root inside or containing the state folder is refused", () => {
  const inside = assertThrows(
    () =>
      parse(
        `address: http://a\nroot: ${join(DATA_DIR, "host", "r")}\n`,
      ),
    UserError,
  ).message;
  assertStringIncludes(inside, "inside the host's state folder");
  const containing = assertThrows(
    () => parse(`address: http://a\nroot: ${DATA_DIR}\n`),
    UserError,
  ).message;
  assertStringIncludes(containing, "contains the host's state folder");
  assertEquals(
    parse(`address: http://a\nroot: ${join(DATA_DIR, "root")}\n`)
      .root !==
      null,
    true,
  );
});

Deno.test("HostConfig.parse: a secret file inside the state folder or the root is refused", () => {
  const state = assertThrows(
    () =>
      parse(
        `address: http://a\noauth-client:\n  id: c\n  secret-file: ${
          join(DATA_DIR, "host", "secret")
        }\n`,
      ),
    UserError,
  ).message;
  assertStringIncludes(state, "inside the host's state folder");
  const root = assertThrows(
    () =>
      parse(
        "address: http://a\nroot: root-repo\noauth-client:\n  id: c\n  secret-file: root-repo/secret\n",
      ),
    UserError,
  ).message;
  assertStringIncludes(root, "inside the root repo");
});

Deno.test("HostConfig.rootRefusal: a root workspace inside or containing the state folder is refused, as an explicit root is", () => {
  const config = parse("address: http://127.0.0.1:8080\n");
  const stateDir = join(DATA_DIR, "host");
  const inside = join(stateDir, "workspaces", "host-root");
  assertStringIncludes(
    config.rootRefusal(inside) ?? "",
    `${inside} is inside the host's state folder`,
  );
  assertStringIncludes(
    config.rootRefusal(DATA_DIR) ?? "",
    `${DATA_DIR} contains the host's state folder`,
  );
  assertEquals(
    config.rootRefusal(join(DATA_DIR, "workspaces", "host-root")),
    null,
  );
});

Deno.test("HostConfig.rootRefusal: a root workspace holding the OAuth client's secret file is refused", () => {
  const folder = join(DATA_DIR, "workspaces", "host-root");
  const config = parse(
    [
      "address: http://127.0.0.1:8080",
      "oauth-client:",
      "  id: client-1",
      `  secret-file: ${join(folder, "secret")}`,
    ].join("\n"),
  );
  assertStringIncludes(
    config.rootRefusal(folder) ?? "",
    "holds oauth-client.secret-file",
  );
  assertEquals(config.rootRefusal(join(DATA_DIR, "elsewhere")), null);
});

const STATE_DIR = resolve("state-dir");
const SOURCE = "the test settings";

function fromValue(
  value: HostConfigInput,
  baseDir?: string,
): HostConfig {
  return HostConfig.fromValue(value, {
    source: SOURCE,
    stateDir: STATE_DIR,
    ...(baseDir === undefined ? {} : { baseDir }),
  });
}

Deno.test("HostConfig.fromValue: a minimal value listens on loopback over http and keeps its state dir and source", () => {
  const config = fromValue({ address: "http://127.0.0.1:8080" });
  assertEquals(config.listen, {
    host: "127.0.0.1",
    port: 8080,
    certFile: null,
    keyFile: null,
  });
  assertEquals(config.source, SOURCE);
  assertPathEquals(config.stateDir, STATE_DIR);
});

Deno.test("HostConfig.fromValue: without a base dir, absolute paths are kept and each relative path is refused naming its field", () => {
  const root = resolve("repos", "root");
  const secret = resolve("secrets", "client");
  const cert = resolve("tls", "cert.pem");
  const key = resolve("tls", "key.pem");
  const config = fromValue({
    address: "https://serve.example",
    listen: { "cert-file": cert, "key-file": key },
    root,
    "oauth-client": { id: "c", "secret-file": secret },
  });
  assertPathEquals(config.root!, root);
  assertPathEquals(config.listen.certFile!, cert);
  assertPathEquals(config.listen.keyFile!, key);
  assertPathEquals(config.oauthClient!.secretFile, secret);

  const cases: Array<[HostConfigInput, string]> = [
    [{ address: "http://a", root: "repo" }, "root repo"],
    [
      {
        address: "http://a",
        listen: { "cert-file": "c.pem", "key-file": key },
      },
      "listen.cert-file c.pem",
    ],
    [
      {
        address: "http://a",
        listen: { "cert-file": cert, "key-file": "k.pem" },
      },
      "listen.key-file k.pem",
    ],
    [
      { address: "http://a", "oauth-client": { id: "c", "secret-file": "s" } },
      "oauth-client.secret-file s",
    ],
  ];
  for (const [value, field] of cases) {
    const message = assertThrows(() => fromValue(value), UserError).message;
    assertStringIncludes(message, `Invalid ${SOURCE}: ${field} is relative`);
  }
});

Deno.test("HostConfig.fromValue: with a base dir, relative paths are taken from it", () => {
  const base = resolve("base-dir");
  const config = fromValue({
    address: "http://a",
    root: "../root-repo",
    "oauth-client": { id: "c", "secret-file": "secret" },
  }, base);
  assertPathEquals(config.root!, resolve(base, "..", "root-repo"));
  assertPathEquals(config.oauthClient!.secretFile, join(base, "secret"));
});

Deno.test("HostConfig.fromValue: a refusal names the given source, never host.yaml", () => {
  const values: unknown[] = [
    {},
    { address: "ftp://a" },
    { address: "http://a", listen: { host: "0.0.0.0" } },
    { address: "http://a", extra: true },
    { address: "http://a", root: join(STATE_DIR, "repo") },
  ];
  for (const value of values) {
    const message = assertThrows(
      () => fromValue(value as HostConfigInput),
      UserError,
    ).message;
    assertStringIncludes(message, `Invalid ${SOURCE}:`);
    assertEquals(message.includes("host.yaml"), false, message);
  }
});

Deno.test("HostConfig.noAuthRefusal: the override hint names the config's source", () => {
  const refusal = fromValue({ address: "http://a", "trust-proxy": true })
    .noAuthRefusal();
  assertStringIncludes(
    refusal!,
    `set allow-unauthenticated-behind-proxy: true in ${SOURCE}`,
  );
});

function parseHostRootOnly(yaml: string): HostConfig {
  return HostConfig.parse(
    yaml,
    hostLayout({ configDir: CONFIG_DIR, dataDir: DATA_DIR }),
    { hostRootOnly: true },
  );
}

Deno.test("HostConfig: a named root is allowed unless the reading says host-root is the only root", () => {
  assertEquals(parse("address: http://a\n").hostRootOnly, false);
  assertEquals(
    fromValue({ address: "http://127.0.0.1:8080" }).hostRootOnly,
    false,
  );
  assertEquals(parseHostRootOnly("address: http://a\n").hostRootOnly, true);
  assertEquals(
    HostConfig.fromValue({ address: "http://127.0.0.1:8080" }, {
      source: SOURCE,
      stateDir: STATE_DIR,
      hostRootOnly: true,
    }).hostRootOnly,
    true,
  );
});

Deno.test("HostConfig.parse: with host-root the only root, root: is kept for its refusal and skips the placement and secret-file checks", () => {
  const inside = join(DATA_DIR, "host", "r");
  assertPathEquals(
    parseHostRootOnly(`address: http://a\nroot: ${inside}\n`).root!,
    inside,
  );
  assertPathEquals(
    parseHostRootOnly(`address: http://a\nroot: ${DATA_DIR}\n`).root!,
    DATA_DIR,
  );
  const config = parseHostRootOnly(
    "address: http://a\nroot: root-repo\noauth-client:\n  id: c\n  secret-file: root-repo/secret\n",
  );
  assertEquals(config.oauthClient !== null, true);
});
