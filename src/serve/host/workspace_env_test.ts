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

import { assert, assertEquals } from "@std/assert";
import { WorkspaceEnv, type WorkspaceEnvParse } from "./workspace_env.ts";

function parsed(result: WorkspaceEnvParse): Readonly<Record<string, string>> {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.env.entries();
}

function refusal(result: WorkspaceEnvParse): string {
  if (result.ok) throw new Error("expected a refusal");
  return result.reason;
}

Deno.test("WorkspaceEnv.parse: reads NAME=value lines, skipping blank lines and comments", () => {
  const text = [
    "# the team's cloud",
    "",
    "AWS_PROFILE=team-a",
    "  TZ=Asia/Tokyo  ",
    "export KUBECONFIG=/srv/team-a/kube",
    "EMPTY=",
    "URL=https://example.com/?a=b#frag",
  ].join("\n");
  assertEquals(parsed(WorkspaceEnv.parse(text, "linux")), {
    AWS_PROFILE: "team-a",
    TZ: "Asia/Tokyo",
    KUBECONFIG: "/srv/team-a/kube",
    EMPTY: "",
    URL: "https://example.com/?a=b#frag",
  });
});

Deno.test("WorkspaceEnv.parse: strips quotes around a whole value and expands nothing", () => {
  const text = [
    `GREETING="  hello world  "`,
    `RAW='$HOME and \\n stay as written'`,
    `INNER="it's"`,
    `PLAIN=$HOME`,
  ].join("\r\n");
  assertEquals(parsed(WorkspaceEnv.parse(text, "linux")), {
    GREETING: "  hello world  ",
    RAW: "$HOME and \\n stay as written",
    INNER: "it's",
    PLAIN: "$HOME",
  });
});

Deno.test("WorkspaceEnv.parse: an empty file is the empty environment", () => {
  const result = WorkspaceEnv.parse("\n# nothing\n", "linux");
  assert(result.ok);
  assert(result.env.isEmpty());
  assert(result.env.equals(WorkspaceEnv.EMPTY));
});

Deno.test("WorkspaceEnv.parse: refuses a line that is not NAME=value, naming only its number", () => {
  for (
    const line of [
      "JUST_A_NAME",
      "NAME = spaced",
      "1ST=digit first",
      "has-dash=x",
      "=no name",
      "export",
    ]
  ) {
    assertEquals(
      refusal(WorkspaceEnv.parse(`OK=1\n${line}`, "linux")),
      "line 2 is not NAME=value",
      line,
    );
  }
});

Deno.test("WorkspaceEnv.parse: refuses a quote that is not closed", () => {
  assertEquals(
    refusal(WorkspaceEnv.parse(`TOKEN="secret`, "linux")),
    "line 1 sets TOKEN with a quote that is not closed",
  );
  assertEquals(
    refusal(WorkspaceEnv.parse(`TOKEN='`, "linux")),
    "line 1 sets TOKEN with a quote that is not closed",
  );
});

Deno.test("WorkspaceEnv.parse: refuses a NUL in a value", () => {
  assertEquals(
    refusal(WorkspaceEnv.parse("TOKEN=a\0b", "linux")).startsWith(
      "line 1 sets TOKEN with a NUL character",
    ),
    true,
  );
});

Deno.test("WorkspaceEnv.parse: refuses a name the host sets for every workspace, in any case", () => {
  for (
    const name of [
      "SWAMP_HOME",
      "swamp_config_dir",
      "SWAMP_REPO_DIR",
      "SWAMP_DATASTORE",
      "SWAMP_SERVE_CERT_FILE",
      "SWAMP_DISPATCH_ENV_ALLOW",
      "SWAMP_OAUTH_CLIENT_SECRET",
    ]
  ) {
    assertEquals(
      refusal(WorkspaceEnv.parse(`${name}=x`, "linux")),
      `line 1 sets ${name}, which the host sets for every workspace; a serve setting belongs in the workspace's serve.yaml`,
    );
  }
  assert(WorkspaceEnv.parse("SWAMP_CA_CERT=/team/ca.pem", "linux").ok);
});

Deno.test("WorkspaceEnv.parse: refuses a name set twice, case-folded on Windows only", () => {
  assertEquals(
    refusal(WorkspaceEnv.parse("A=1\nB=2\nA=3", "linux")),
    "line 3 sets A a second time",
  );
  assertEquals(
    refusal(WorkspaceEnv.parse("Foo=1\nFOO=2", "windows")),
    "line 2 sets FOO a second time",
  );
  assertEquals(parsed(WorkspaceEnv.parse("Foo=1\nFOO=2", "linux")), {
    Foo: "1",
    FOO: "2",
  });
});

Deno.test("WorkspaceEnv.equals: equal by names and values", () => {
  const a = parsed(WorkspaceEnv.parse("A=1\nB=2", "linux"));
  const result = (text: string) => {
    const r = WorkspaceEnv.parse(text, "linux");
    assert(r.ok);
    return r.env;
  };
  assertEquals(a, { A: "1", B: "2" });
  assert(result("A=1\nB=2").equals(result("B=2\nA=1")));
  assert(!result("A=1\nB=2").equals(result("A=1\nB=3")));
  assert(!result("A=1").equals(result("A=1\nB=2")));
  assert(!result("A=1\nB=2").equals(result("A=1")));
});

Deno.test("WorkspaceEnv.entries: a copy, so a caller cannot change the value object", () => {
  const r = WorkspaceEnv.parse("A=1", "linux");
  assert(r.ok);
  const entries = r.env.entries() as Record<string, string>;
  entries.A = "changed";
  assertEquals(r.env.entries(), { A: "1" });
});

Deno.test("WorkspaceEnv.parse: keeps a variable named __proto__ as its own entry", () => {
  const entries = parsed(WorkspaceEnv.parse("__proto__=x\nA=1", "linux"));
  assert(Object.hasOwn(entries, "__proto__"));
  assertEquals(Object.keys(entries), ["__proto__", "A"]);
  assertEquals(entries["__proto__"], "x");
  assertEquals(Object.getPrototypeOf(entries), Object.prototype);
});

Deno.test("WorkspaceEnv.parse: a lone carriage return ends a line, as LF and CRLF do", () => {
  assertEquals(parsed(WorkspaceEnv.parse("A=1\rB=2\r\nC=3\nD=4", "linux")), {
    A: "1",
    B: "2",
    C: "3",
    D: "4",
  });
});

Deno.test("WorkspaceEnv.parse: text after a closing quote is refused for what it is", () => {
  assertEquals(
    refusal(WorkspaceEnv.parse(`TOKEN="abc" # note`, "linux")),
    "line 1 sets TOKEN with text after its closing quote; a comment needs a line of its own",
  );
  assertEquals(
    refusal(WorkspaceEnv.parse(`TOKEN='a'b`, "linux")),
    "line 1 sets TOKEN with text after its closing quote; a comment needs a line of its own",
  );
});

Deno.test("WorkspaceEnv.parse: an unquoted value may be any word, including ones the parser uses itself", () => {
  assertEquals(
    parsed(WorkspaceEnv.parse("A=unclosed\nB=trailing\nC=value", "linux")),
    { A: "unclosed", B: "trailing", C: "value" },
  );
});
