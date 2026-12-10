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

import { maxOf } from "../../domain/array_extrema.ts";
import { integrationRefusalReason } from "../../domain/access/grant_based_access_decision_service.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import type { OutputMode } from "../output/output.ts";
import { writeOutput } from "../../infrastructure/logging/logger.ts";
import {
  approvalPolicyNote,
  impliedApproveListingNote,
  impliedMarker,
  impliedSignalListingNote,
  impliedTagListingNote,
  runVaultAccessLines,
  type RunVaultAccessReport,
  signalPolicyNote,
  tagPolicyNote,
} from "./access_check.ts";

export interface CanIDecision {
  action: string;
  resource: string;
  effect: string;
  grantId: string;
  via: string;
  condition?: string;
  dependsOn?: readonly string[];
  /**
   * Set when the grant covers the action only through another it grants:
   * approve or signal through run, tag through write.
   */
  impliedBy?: "run" | "write";
  /** no grant decided the request; the principal's admin on access:* allows it */
  adminFallback?: true;
}

export interface AccessCanIResult {
  principal: string;
  method?: string;
  decisions: CanIDecision[];
  query?: { action: string; resource: string; method?: string };
  /** The server's approval policy; undefined for servers that predate it. */
  approveRequiresExplicitGrant?: boolean;
  signalRequiresExplicitGrant?: boolean;
  tagRequiresExplicitGrant?: boolean;
  runVaultAccess?: RunVaultAccessReport;
  /** a listing: the principal holds admin on access:*, so no grant is the limit */
  adminFallback?: true;
}

export interface AccessCanIRenderer {
  render(result: AccessCanIResult): void;
}

class LogAccessCanIRenderer implements AccessCanIRenderer {
  render(result: AccessCanIResult): void {
    if (result.query) {
      this.#renderSpecificCheck(result);
    } else {
      this.#renderEnumeration(result);
    }
  }

  #renderSpecificCheck(result: AccessCanIResult): void {
    const principal = escapeControlCharacters(result.principal);
    const action = escapeControlCharacters(result.query!.action);
    const resource = escapeControlCharacters(result.query!.resource);
    const note = approvalPolicyNote(
      result.query!.action,
      result.decisions,
      result.approveRequiresExplicitGrant,
    ) ?? signalPolicyNote(
      result.query!.action,
      result.decisions,
      result.signalRequiresExplicitGrant,
    ) ?? tagPolicyNote(
      result.query!.action,
      result.decisions,
      result.tagRequiresExplicitGrant,
    );

    if (result.decisions.length === 0) {
      writeOutput(
        `DENY (implicit) — no matching grants for ${principal} ${action} ${resource}`,
      );
      if (note) writeOutput(note);
      const runLines = runVaultAccessLines(result.runVaultAccess);
      if (runLines.length > 0) {
        writeOutput("");
        for (const line of runLines) writeOutput(line);
      }
      return;
    }

    const first = result.decisions[0];
    const reason = integrationRefusalReason(first.grantId);
    if (reason) {
      writeOutput(
        `DENY: ${reason} (${action} → ${resource})`,
      );
      return;
    }
    const effect = escapeControlCharacters(first.effect.toUpperCase());
    const via = `grant ${escapeControlCharacters(first.grantId).slice(0, 8)}…`;
    if (first.adminFallback) {
      writeOutput(
        `${effect} (admin fallback) — no grant decides ${action} → ${resource}; ${
          escapeControlCharacters(first.via)
        } holds admin on access:* via ${via}`,
      );
      const runLines = runVaultAccessLines(result.runVaultAccess);
      if (runLines.length > 0) {
        writeOutput("");
        for (const line of runLines) writeOutput(line);
      }
      return;
    }
    writeOutput(
      `${effect} via ${via} (${
        escapeControlCharacters(first.via)
      } → ${action} → ${resource})${impliedMarker(first)}${
        first.dependsOn
          ? " (depends on the run)"
          : result.decisions.some((d) => d.effect === "deny" && d.dependsOn)
          ? " (a deny depends on the run)"
          : ""
      }`,
    );

    if (result.decisions.length > 1) {
      writeOutput("");
      writeOutput("All matching grants:");
      for (const d of result.decisions) {
        const e = escapeControlCharacters(d.effect.toUpperCase()).padEnd(5);
        const g = escapeControlCharacters(d.grantId).slice(0, 8);
        const cond = d.condition
          ? ` [when: ${escapeControlCharacters(d.condition)}]${
            d.dependsOn ? " (depends on the run)" : ""
          }`
          : "";
        writeOutput(
          `  ${e}  ${g}…  via ${escapeControlCharacters(d.via)}${cond}${
            impliedMarker(d)
          }`,
        );
      }
    }

    if (note) {
      writeOutput("");
      writeOutput(note);
    }
    const runLines = runVaultAccessLines(result.runVaultAccess);
    if (runLines.length > 0) {
      writeOutput("");
      for (const line of runLines) writeOutput(line);
    }
  }

  #renderEnumeration(result: AccessCanIResult): void {
    const principal = escapeControlCharacters(result.principal);
    if (result.decisions.length === 0) {
      writeOutput(`No matching grants for ${principal}`);
      return;
    }

    const resources = result.decisions.map((d) =>
      escapeControlCharacters(d.resource)
    );
    const resourceWidth = maxOf(resources.map((r) => r.length)) ?? 0;

    writeOutput(`Permissions for ${principal}:`);
    result.decisions.forEach((decision, i) => {
      const marker = decision.effect === "allow" ? "✓" : "✗";
      const via = `(via ${escapeControlCharacters(decision.via)})`;
      const cond = decision.condition
        ? ` [when: ${escapeControlCharacters(decision.condition)}]`
        : "";
      writeOutput(
        `${resources[i].padEnd(resourceWidth + 2)} ${
          escapeControlCharacters(decision.action).padEnd(7)
        } ${marker} ${via}${cond}${impliedMarker(decision)}`,
      );
    });

    const notes = [
      impliedApproveListingNote(
        result.decisions,
        result.approveRequiresExplicitGrant,
      ),
      impliedSignalListingNote(
        result.decisions,
        result.signalRequiresExplicitGrant,
      ),
      impliedTagListingNote(
        result.decisions,
        result.tagRequiresExplicitGrant,
      ),
    ].filter((note) => note !== null);
    if (result.adminFallback) {
      notes.push(
        "Admin on access:* allows every action that no grant above allows or denies.",
      );
    }
    if (notes.length > 0) writeOutput("");
    for (const note of notes) writeOutput(note);
  }
}

function policyField(
  result: AccessCanIResult,
): {
  approveRequiresExplicitGrant?: boolean;
  signalRequiresExplicitGrant?: boolean;
  tagRequiresExplicitGrant?: boolean;
} {
  return {
    ...(result.approveRequiresExplicitGrant !== undefined
      ? { approveRequiresExplicitGrant: result.approveRequiresExplicitGrant }
      : {}),
    ...(result.signalRequiresExplicitGrant !== undefined
      ? { signalRequiresExplicitGrant: result.signalRequiresExplicitGrant }
      : {}),
    ...(result.tagRequiresExplicitGrant !== undefined
      ? { tagRequiresExplicitGrant: result.tagRequiresExplicitGrant }
      : {}),
  };
}

class JsonAccessCanIRenderer implements AccessCanIRenderer {
  render(result: AccessCanIResult): void {
    if (result.query) {
      const effect = result.decisions.length > 0
        ? result.decisions[0].effect
        : "deny";
      writeOutput(
        JSON.stringify(
          {
            principal: result.principal,
            action: result.query.action,
            resource: result.query.resource,
            ...(result.query.method ? { method: result.query.method } : {}),
            effect,
            decisions: result.decisions,
            ...policyField(result),
            ...(result.runVaultAccess
              ? { runVaultAccess: result.runVaultAccess }
              : {}),
          },
          null,
          2,
        ),
      );
    } else {
      writeOutput(
        JSON.stringify(
          {
            principal: result.principal,
            decisions: result.decisions,
            ...policyField(result),
            ...(result.adminFallback ? { adminFallback: true } : {}),
          },
          null,
          2,
        ),
      );
    }
  }
}

export function createAccessCanIRenderer(
  mode: OutputMode,
): AccessCanIRenderer {
  switch (mode) {
    case "json":
      return new JsonAccessCanIRenderer();
    case "log":
      return new LogAccessCanIRenderer();
  }
}
