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
import fc from "fast-check";
import {
  HostedRepoFacts,
  MAX_REPO_EXTENSIONS,
  MAX_REPO_FACT_CHARS,
  MAX_REPO_VAULT_KINDS,
} from "../domain/serve/hosted_repo_facts.ts";
import {
  formatRepoReportLine,
  MAX_CHILD_LINE_CHARS,
  parseRepoReportLine,
} from "./repo_report_line.ts";

// a quote and a backslash each take two characters of the line
const arbText = fc.string({
  unit: fc.constantFrom("a", '"', "\\", "é", " "),
  // the contract takes no empty mode or format
  minLength: 1,
  maxLength: MAX_REPO_FACT_CHARS,
});

Deno.test("formatRepoReportLine: any facts fit one line the host reads whole, naming as many extensions as fit", () => {
  fc.assert(
    fc.property(
      fc.record({
        deploymentMode: arbText,
        datastoreKind: arbText,
        datastoreFormat: arbText,
        vaultKinds: fc.array(arbText, { maxLength: MAX_REPO_VAULT_KINDS }),
        extensions: fc.array(fc.record({ name: arbText, version: arbText }), {
          maxLength: MAX_REPO_EXTENSIONS,
          size: "max",
        }),
      }),
      (props) => {
        const facts = HostedRepoFacts.parse({
          ...props,
          extensionsTotal: props.extensions.length,
        });
        assert(facts !== null);
        const line = formatRepoReportLine(facts);
        assert(line.length <= MAX_CHILD_LINE_CHARS, `${line.length}`);
        const read = parseRepoReportLine(line)?.toJSON();
        assert(read !== undefined);
        assertEquals(read.extensionsTotal, props.extensions.length);
        assertEquals(
          read.extensions,
          props.extensions.slice(0, read.extensions.length),
        );
        if (read.extensions.length < props.extensions.length) {
          const next = facts.withExtensionsUpTo(read.extensions.length + 1);
          assert(
            JSON.stringify({ status: "repo", repo: next }).length >
              MAX_CHILD_LINE_CHARS,
            "one more would have fit",
          );
        }
      },
    ),
    { numRuns: 30 },
  );
});

Deno.test("formatRepoReportLine: facts with every string at its limit and no extension still fit", () => {
  const widest = '"'.repeat(MAX_REPO_FACT_CHARS);
  const facts = HostedRepoFacts.parse({
    deploymentMode: widest,
    datastoreKind: widest,
    datastoreFormat: widest,
    vaultKinds: Array(MAX_REPO_VAULT_KINDS).fill(widest),
    extensions: [{ name: widest, version: widest }],
    extensionsTotal: Number.MAX_SAFE_INTEGER,
  });
  assert(facts !== null);
  const line = formatRepoReportLine(facts);
  assert(line.length <= MAX_CHILD_LINE_CHARS, `${line.length}`);
  assert(parseRepoReportLine(line) !== null);
});

Deno.test("parseRepoReportLine: null for any other line, a cut one included", () => {
  for (
    const line of [
      "",
      "repo",
      '{"status":"listening","port":7,"authMode":"none"}',
      '{"status":"log","level":"info","message":"{\\"status\\":\\"repo\\"}"}',
      '{"status":"repo","repo":{"datastoreKind":"file',
      '{"status":"repo","repo":null}',
      '{"status":"repo","repo":{"datastoreKind":"filesystem"}}',
    ]
  ) assertEquals(parseRepoReportLine(line), null, line);
});
